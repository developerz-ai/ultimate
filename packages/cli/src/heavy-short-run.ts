// Runs one command of the short line and keeps its limit: at the end of it the command and everything
// it started are stopped, and only then does the caller give the place back. So is what a command
// leaves running when it ends in time: the place would be somebody else's while that still uses the
// memory. A wrapper that is killed leaves both to its watcher (`heavy-short-watch.ts`).

import { SHORT_LIMIT_MS } from './heavy-short';
import { endHolders, holdersOf, watchHold } from './heavy-short-watch';
import type { HandOffChild } from './local-cli-handoff';
import { handOff } from './local-cli-handoff';

/** From the SIGTERM at the limit to the SIGKILL. */
const STOP_GRACE_MS = 2_000;
const STOP_POLL_MS = 25;
/** What a command left running gets to end by itself: a pipe's reader has its last lines to write. */
const SETTLE_MS = 1_000;
/** What the two backstops below give the stop itself to finish. */
const BACKSTOP_MS = 10_000;

export interface ShortRunInput {
  readonly command: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  /** Its three streams, and the reservation's locked descriptor after them. */
  readonly stdio: ['inherit', 'inherit' | number, 'inherit', ...number[]];
  /** The reservation's file. */
  readonly hold: string;
  readonly limitMs?: number;
}

export interface ShortRunResult {
  readonly code: number;
  /** It reached the limit and was stopped; `code` is then what the stop left it with. */
  readonly stopped: boolean;
}

/** To the whole process group `pid` leads. False once no process is left in it. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function stopRun(pid: number, hold: string): Promise<void> {
  const asked = performance.now();
  let alive = signalGroup(pid, 'SIGTERM');
  while (alive && performance.now() - asked < STOP_GRACE_MS) {
    await Bun.sleep(STOP_POLL_MS);
    alive = signalGroup(pid, 0);
  }
  signalGroup(pid, 'SIGKILL');
  // What moved to a group of its own, until a look finds nobody.
  const until = performance.now() + BACKSTOP_MS;
  while ((await endHolders(hold)) > 0 && performance.now() < until) await Bun.sleep(STOP_POLL_MS);
}

/** Stops what the command that led `pid`'s group left running, once it had the time to end by itself. */
async function stopRest(pid: number, hold: string): Promise<void> {
  const until = performance.now() + SETTLE_MS;
  while (signalGroup(pid, 0) || (await holdersOf(hold)).length > 0) {
    if (performance.now() >= until) return stopRun(pid, hold);
    await Bun.sleep(STOP_POLL_MS);
  }
}

export async function runShort(input: ShortRunInput): Promise<ShortRunResult> {
  // A timer and `performance.now`, never the wall clock: setting that must not end or extend a run.
  const { cwd, hold, limitMs = SHORT_LIMIT_MS, stdio } = input;
  const lifeMs = limitMs + SETTLE_MS + STOP_GRACE_MS + BACKSTOP_MS;
  const over = new AbortController();
  let stopping: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const spawn = (
    argv: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
  ): HandOffChild => {
    const child = Bun.spawn([...argv], {
      cwd,
      env,
      stdio,
      // A process group of its own: the limit ends all of it, and nothing of whoever called us.
      detached: true,
      timeout: lifeMs,
      killSignal: 'SIGKILL',
    });
    timer = setTimeout(() => {
      stopping = stopRun(child.pid, hold);
    }, limitMs);
    return {
      exited: child.exited.then(async (code) => {
        clearTimeout(timer);
        // Watched until the last of them is gone: the place is given back right after.
        await (stopping ?? stopRest(child.pid, hold));
        return code;
      }),
      kill: (signal) => void signalGroup(child.pid, signal),
    };
  };
  watchHold(hold, over.signal, lifeMs);
  try {
    const code = await handOff(input.command, input.env, {
      spawn,
      // Ctrl-C reaches the terminal's process group, which the command is not in: pass it on at once.
      schedule: (fire) => {
        const soon = setTimeout(fire, 0);
        return () => clearTimeout(soon);
      },
    });
    return { code, stopped: stopping !== undefined };
  } finally {
    clearTimeout(timer);
    over.abort();
  }
}

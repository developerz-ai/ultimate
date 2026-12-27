// Runs one command of the short line and keeps its limit: at the end of it the command and everything
// it started are stopped, and only then does the caller give the place back. So is what a command
// leaves running when it ends in time: the place would be somebody else's while that still uses the
// memory. A wrapper that is killed leaves both to its watcher (`heavy-short-watch.ts`).
//
// The command leads a process group of its own, in a session of its own: one signal reaches all of it.
// But a session has no terminal, and `/dev/tty` is where a password is asked for. So started from a
// terminal it stays in the wrapper's group, which may hold a pipeline of the caller's too: there each
// of its processes is found and signalled alone.

// why: only opening it says whether a session has a terminal; Bun reads no file synchronously.
import { closeSync, openSync } from 'node:fs';
import { SHORT_LIMIT_MS } from './heavy-short';
import type { SeenHolders } from './heavy-short-watch';
import { endHolders, signalGroup, signalHolders, watchHold } from './heavy-short-watch';
import type { HandOffChild, Schedule } from './local-cli-handoff';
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
  /** When a wrapper that is suspended is ended. Absent: once all of the stop had its time. */
  readonly suspendedMs?: number;
  /** Keep the terminal of this session. Absent asks whether there is one. */
  readonly terminal?: boolean;
}

export interface ShortRunResult {
  readonly code: number;
  /** It reached the limit and was stopped; `code` is then what the stop left it with. */
  readonly stopped: boolean;
}

/** Whether this session has a controlling terminal. */
export function hasTerminal(): boolean {
  try {
    closeSync(openSync('/dev/tty', 'r+'));
    return true;
  } catch {
    return false;
  }
}

/** A signal to all of a run, wherever it moved, or with 0 the question whether any of it is left. */
type SignalRun = (signal: NodeJS.Signals | 0) => Promise<boolean>;

async function stopRun(signalRun: SignalRun, hold: string, seen: SeenHolders): Promise<void> {
  // Its first look is before the first of them ends: a child is told by its parent, while that is there.
  let alive = await signalRun('SIGTERM');
  const asked = performance.now();
  while (alive && performance.now() - asked < STOP_GRACE_MS) {
    await Bun.sleep(STOP_POLL_MS);
    alive = await signalRun(0);
  }
  await signalRun('SIGKILL');
  // And what was started since, until a look finds nobody.
  const until = performance.now() + BACKSTOP_MS;
  while ((await endHolders(hold, seen)) > 0 && performance.now() < until) {
    await Bun.sleep(STOP_POLL_MS);
  }
}

/** Stops what a command left running, once it had the time to end by itself. */
async function stopRest(signalRun: SignalRun, hold: string, seen: SeenHolders): Promise<void> {
  const until = performance.now() + SETTLE_MS;
  while (await signalRun(0)) {
    if (performance.now() >= until) return stopRun(signalRun, hold, seen);
    await Bun.sleep(STOP_POLL_MS);
  }
}

const atOnce: Schedule = (fire) => {
  const soon = setTimeout(fire, 0);
  return () => clearTimeout(soon);
};

export async function runShort(input: ShortRunInput): Promise<ShortRunResult> {
  // A timer and `performance.now`, never the wall clock: setting that must not end or extend a run.
  const { cwd, hold, limitMs = SHORT_LIMIT_MS, stdio, terminal = hasTerminal() } = input;
  const lifeMs = limitMs + SETTLE_MS + STOP_GRACE_MS + BACKSTOP_MS;
  const over = new AbortController();
  // Before the command: a wrapper killed in between leaves nothing unwatched.
  // Its two times come after all of the stop below, for a wrapper that is there keeps the limit itself.
  const { suspendedMs = lifeMs + BACKSTOP_MS } = input;
  const tellGroup = watchHold(hold, over.signal, lifeMs + 2 * BACKSTOP_MS, suspendedMs);
  const seen: SeenHolders = new Map();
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
      detached: !terminal,
      timeout: lifeMs,
      killSignal: 'SIGKILL',
    });
    if (!terminal) tellGroup(child.pid);
    const signalRun: SignalRun = (signal) =>
      signalHolders(hold, signal, seen, terminal ? undefined : child.pid);
    timer = setTimeout(() => {
      stopping = stopRun(signalRun, hold, seen);
    }, limitMs);
    return {
      exited: child.exited.then(async (code) => {
        clearTimeout(timer);
        // Watched until the last of them is gone: the place is given back right after.
        await (stopping ?? stopRest(signalRun, hold, seen));
        return code;
      }),
      kill: (signal) => void (terminal ? child.kill(signal) : signalGroup(child.pid, signal)),
    };
  };
  try {
    const code = await handOff(input.command, input.env, {
      spawn,
      // Ctrl-C reaches the terminal's process group. A command that is not in it gets it at once.
      ...(terminal ? {} : { schedule: atOnce }),
    });
    return { code, stopped: stopping !== undefined };
  } finally {
    clearTimeout(timer);
    over.abort();
  }
}

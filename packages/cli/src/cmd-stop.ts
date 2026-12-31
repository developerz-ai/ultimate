// `x stop` — ends this checkout's `x dev`, and returns only once the next `x dev` can boot. The
// lock is the whole authority: the pid `.x/dev.lock` names is the only process signalled, never
// one found by port or by name, so agents sharing a box cannot end each other's servers.

import { drainDeadlineMs, renderThrowable, stringField, UltimateError } from '@ultimat3/core';
import { parseDuration } from '@ultimat3/time';
import { requireAppRoot } from './app-root';
import { stopSpec } from './cmd-stop-spec';
import type { CliCommand, CommandContext } from './command';
import { clearStaleLock } from './dev-lock';
import { type DevLock, isProcessAlive, runsHere, writtenLock } from './dev-lock-file';
import { heldElsewhere, pidsAreHere, stopThereFix, whoElsewhere } from './dev-lock-presence';
import { elapsedClockMs } from './elapsed-clock';
import { BadFlagError } from './errors';
import { MIN_RELEASE_MS } from './hold';
import { msg } from './messages';
import type { CommandResult } from './output';
import { flagString } from './parse';
import { resolveServices } from './runtime-bindings';
import { quoteArg } from './shell-quote';

/** How often the wait asks whether the pid has left. */
const POLL_MS = 50;

/** The child's own hard exit (`devHardExitMs`) plus margin, so its self-kill lands inside the wait. */
export const defaultStopTimeoutMs = (): number => drainDeadlineMs() + MIN_RELEASE_MS + 5_000;

/** The pid belongs to another user: SIGTERM is refused with EPERM, so nothing was stopped. */
export class DevStopDeniedError extends UltimateError {
  constructor(input: { readonly pid: number }) {
    super({
      code: 'X_DEV_STOP_DENIED',
      cause: `x stop may not signal pid ${String(input.pid)}, the x dev this checkout's lock names: another user owns it (EPERM)`,
      fix: `ps -o user= -p ${String(input.pid)}   # then, as that user: x stop --json`,
      meta: { pid: input.pid },
    });
  }
}

/** The `x dev` runs in a container over this folder: no signal from here reaches it. */
export class DevStopElsewhereError extends UltimateError {
  constructor(lock: DevLock) {
    super({
      code: 'X_DEV_STOP_DENIED',
      cause: `x stop may not signal ${whoElsewhere(lock)}, the x dev this checkout's lock names: a pid means nothing outside its own host`,
      fix: stopThereFix(lock),
      meta: { pid: lock.pid, host: lock.host },
    });
  }
}

/** A pid and nothing else (33.4 and before, on Windows): that number may be anybody's by now. */
export class DevStopUnsureError extends UltimateError {
  constructor(lock: DevLock) {
    super({
      code: 'X_DEV_STOP_DENIED',
      cause: `x stop may not signal pid ${String(lock.pid)}: the lock an older x dev wrote says neither which machine that is on nor when it started, so it may be another process by now`,
      fix: `curl -sI ${quoteArg(lock.url)}   # it answers: end that x dev where it runs, with Ctrl-C; nothing answers: delete dev.lock in the state directory (.x)`,
      meta: { pid: lock.pid },
    });
  }
}

/** The pid outlived the wait. Its lock stays: the process still holds the directory. */
export class DevStopTimeoutError extends UltimateError {
  constructor(input: { readonly pid: number; readonly waitedMs: number }) {
    super({
      code: 'X_DEV_STOP_TIMEOUT',
      cause: `x stop sent SIGTERM to pid ${String(input.pid)}, the x dev this checkout's lock names, and it was still running ${String(input.waitedMs)}ms later — a drain past its deadline, or a process that ignores SIGTERM`,
      // A hard kill leaves the lock behind, and `preflight` clears a lock whose pid is dead.
      fix: `kill -9 ${String(input.pid)}   # then: x dev --json`,
      meta: { pid: input.pid, waitedMs: input.waitedMs },
    });
  }
}

export type StopResult =
  /** `stale`: the lock names a live pid that is not the process that wrote it (a reused pid). */
  | { readonly stopped: false; readonly stale?: true }
  | {
      readonly stopped: true;
      readonly pid: number;
      readonly port: number;
      readonly waitedMs: number;
      /** False on Windows, where `kill` is TerminateProcess and no drain runs. */
      readonly drained: boolean;
    };

export interface StopInput {
  readonly stateDir: string;
  readonly timeoutMs: number;
  /** Test seams: the defaults are this process's platform, `process.kill` and signal 0. */
  readonly platform?: NodeJS.Platform;
  readonly kill?: (pid: number) => void;
  readonly alive?: (pid: number) => boolean;
}

/** SIGTERM, with the one refusal a reader can act on coded; a pid already gone is no refusal. */
function signal(pid: number, kill: (pid: number) => void): void {
  try {
    kill(pid);
  } catch (error) {
    // `stringField`, never a cast: the rule `dev-lock.ts`'s `isProcessAlive` states.
    const code = stringField(error, 'code');
    if (code === 'EPERM') throw new DevStopDeniedError({ pid });
    if (code !== 'ESRCH') {
      throw new UltimateError({
        code: 'X_CLI_UNEXPECTED',
        cause: `x stop could not signal pid ${String(pid)}: ${renderThrowable(error)}`,
        fix: 'x doctor --json',
      });
    }
  }
}

/**
 * The supervisor the lock names, while it runs. Only on a start time that matches: a pid with none
 * recorded (Windows) may be anybody's by now, and nothing here signals a guess.
 */
async function supervisorOf(
  lock: DevLock,
  alive: (pid: number) => boolean,
): Promise<number | undefined> {
  const { supervisor } = lock;
  if (supervisor?.started === undefined) return undefined;
  return (await runsHere(lock, supervisor, alive)) ? supervisor.pid : undefined;
}

/**
 * Signal the `x dev` the lock names and wait until it is gone. That is its supervisor where it has
 * one: the child alone may be on its way out for a restart, and a signal it hears then stopped
 * nothing, because the supervisor started the next (2026-12-24). A dead pid whose lock survived was
 * terminated without a drain (Windows, or a crash mid-drain), and its lock is cleared here so
 * `x stop` returning means `x dev` boots. No live holder is not a failure: a lock naming a dead pid
 * is left for `preflight`'s clear, and one naming a pid the kernel reused is cleared here, with
 * nothing signalled.
 */
export async function stopDev(input: StopInput): Promise<StopResult> {
  const alive = input.alive ?? isProcessAlive;
  const lock = writtenLock(input.stateDir);
  if (lock === undefined) return { stopped: false };
  const supervisor = await supervisorOf(lock, alive);
  const held = await runsHere(lock, lock, alive);
  if (!held && supervisor === undefined) {
    if (await heldElsewhere(input.stateDir, lock)) throw new DevStopElsewhereError(lock);
    // It was killed, or its container was, or this machine started again: the next `x dev` clears it.
    if (!pidsAreHere(lock) || !alive(lock.pid)) return { stopped: false };
    // Nothing is signalled. The lock is cleared, under `preflight`'s own guard and only while it
    // still holds the bytes judged here (`stealStale`): `x stop` returning means nothing holds the
    // directory, and a lock left behind kept answering "stale" until the next `x dev`.
    clearStaleLock(input.stateDir, lock);
    return { stopped: false, stale: true };
  }
  // Of a supervisor the start time matched.
  if (supervisor === undefined && lock.machine === undefined && lock.started === undefined) {
    throw new DevStopUnsureError(lock);
  }
  const windows = (input.platform ?? process.platform) === 'win32';
  const started = elapsedClockMs();
  const target = supervisor ?? lock.pid;
  signal(target, input.kill ?? ((pid: number) => process.kill(pid, 'SIGTERM')));
  const waited = (): number => Math.round(elapsedClockMs() - started);
  // The drain gives the lock up AFTER it stopped the server (`cmd-dev.ts`), so the pids are waited
  // for and never the lock: one whose drain never ran left it behind, which the clear below finishes.
  while (alive(target) || (held && alive(lock.pid))) {
    if (waited() >= input.timeoutMs) {
      throw new DevStopTimeoutError({
        pid: held && alive(lock.pid) ? lock.pid : target,
        waitedMs: waited(),
      });
    }
    await Bun.sleep(POLL_MS);
  }
  // Whichever of them it names by now, under the same guard: a claim made since is another's.
  const left = writtenLock(input.stateDir);
  if (left !== undefined && pidsAreHere(left) && !alive(left.pid)) {
    clearStaleLock(input.stateDir, left);
  }
  return { stopped: true, pid: lock.pid, port: lock.port, waitedMs: waited(), drained: !windows };
}

/** `--timeout` through `@ultimat3/time`'s grammar, the one a job's `timeout:` is read with. */
function readTimeout(raw: string | undefined): number {
  if (raw === undefined) return defaultStopTimeoutMs();
  let ms = Number.NaN;
  try {
    ms = parseDuration(raw);
  } catch {
    // Refused below with the flag named.
  }
  if (ms > 0) return ms;
  throw new BadFlagError({
    flag: 'timeout',
    command: 'stop',
    reason: 'it is not a positive duration such as 30s, 2m or PT1M',
    fix: 'x stop --timeout 30s --json',
  });
}

export const stopCommand: CliCommand = {
  spec: stopSpec,
  async run(ctx: CommandContext): Promise<CommandResult> {
    const root = requireAppRoot('stop', ctx.cwd).dir;
    const timeoutMs = readTimeout(flagString(ctx.args, 'timeout'));
    const { stateDir } = resolveServices(root, ctx.env);
    const result = await stopDev({ stateDir, timeoutMs });
    if (!result.stopped) {
      const stale = result.stale === true;
      return {
        ok: true,
        command: 'stop',
        summary: msg(stale ? 'cli.stop.stale' : 'cli.stop.none'),
        data: { stopped: false, ...(stale ? { stale: true } : {}) },
      };
    }
    const params = { pid: result.pid, port: result.port, ms: result.waitedMs };
    return {
      ok: true,
      command: 'stop',
      summary: msg(result.drained ? 'cli.stop.stopped' : 'cli.stop.terminated', params),
      data: { ...result },
    };
  },
};

// `x retire` — what a container's `preStop` runs to retire its serving process: send the pid
// (PID 1 by default, the ENTRYPOINT) the framework's retire signal (`serve-retire.ts`) and, with
// `--wait`, return only once it has drained and exited, or exit 1 at the bound with a coded verdict.

import {
  assert,
  renderFixShellArg,
  renderThrowable,
  stringField,
  UltimateError,
  WORKER_RETIRE_DEFAULT_MS,
} from '@ultimat3/core';
import { realPerformanceNow } from '@ultimat3/testing';
import { parseDuration } from '@ultimat3/time';
import type { ProcFacts } from './cmd-retire-proc';
import { readProcFacts } from './cmd-retire-proc';
import { retireSpec } from './cmd-retire-spec';
import type { CliCommand, CommandContext } from './command';
import { isProcessAlive } from './dev-lock';
import { BadFlagError } from './errors';
import { parseIntFlag } from './flag-number';
import { msg } from './messages';
import type { CommandResult } from './output';
import { flagBool, flagString } from './parse';
import { RETIRE_SIGNAL } from './serve-retire';

/** A container's ENTRYPOINT: the one pid whose default action for an unhandled signal is none. */
const INIT_PID = 1;

/** How often the wait asks whether the pid has left — the chart's own one-second poll. */
const POLL_MS = 1_000;

/**
 * How often the wait re-sends the signal. PID 1 has no default signal action, so the kernel DROPS
 * a SIGUSR2 that lands before the boot arms its listener; a repeat joins the retire in flight.
 */
const RESEND_MS = 5_000;

/**
 * The signal was not sent: the OS refused it (another user's pid, EPERM; a platform with no
 * SIGUSR2), or the pid has not armed its retire, where the signal would kill it — `fix` says which.
 */
export class RetireSignalRefusedError extends UltimateError {
  constructor(input: { readonly pid: number; readonly reason: string; readonly fix?: string }) {
    super({
      code: 'X_RETIRE_SIGNAL_REFUSED',
      cause: `x retire could not send ${RETIRE_SIGNAL} to pid ${String(input.pid)}: ${input.reason}, so nothing was retired and the SIGTERM that follows cuts held jobs off at the drain budget`,
      fix:
        input.fix ??
        `ps -o user= -p ${String(input.pid)}   # then run the preStop as that user: x retire --wait --pid ${String(input.pid)} --json`,
      meta: { pid: input.pid },
    });
  }
}

/** The pid outlived the bound: the SIGTERM after this preStop lands on a retire still running. */
export class RetireTimeoutError extends UltimateError {
  constructor(input: { readonly pid: number; readonly waitedMs: number; readonly sent: number }) {
    super({
      code: 'X_RETIRE_TIMEOUT',
      cause: `x retire sent ${RETIRE_SIGNAL} to pid ${String(input.pid)} ${String(input.sent)} time(s) and it was still running ${String(input.waitedMs)}ms later, so the SIGTERM that follows cuts its held jobs off at the drain budget — a job longer than the retire bound, or a process that never armed the retire`,
      fix: 'x jobs list --json   # the job still running names the bound it needs: raise drain.workerRetireMs in app.config.ts, then x deploy --method helm --json; a hand-written preStop raises its own x retire --wait --timeout to the same bound',
      meta: { pid: input.pid, waitedMs: input.waitedMs, sent: input.sent },
    });
  }
}

export interface RetireInput {
  readonly pid: number;
  readonly wait: boolean;
  readonly timeoutMs: number;
  /** Test seams: the defaults are this process's platform, the two intervals above and the kernel. */
  readonly platform?: NodeJS.Platform;
  readonly pollMs?: number;
  readonly resendMs?: number;
  readonly kill?: (pid: number) => void;
  readonly alive?: (pid: number) => boolean;
  /** Who the pid is and whether it has armed the retire; `undefined` (no procfs) trusts the pid. */
  readonly identity?: (pid: number) => Promise<ProcFacts | undefined>;
}

export interface RetireResult {
  readonly pid: number;
  /** False when the pid was already gone at the first signal: nothing to retire. */
  readonly signalled: boolean;
  /** True once the pid is observed gone; false without `--wait`, which never looks. */
  readonly retired: boolean;
  readonly waitedMs: number;
  readonly sent: number;
}

/** One send. A pid already gone is no refusal — it answers `false`; every other failure is coded. */
function send(pid: number, kill: (pid: number) => void): boolean {
  try {
    kill(pid);
    return true;
  } catch (error) {
    // `stringField`, never a cast: the rule `dev-lock.ts`'s `isProcessAlive` states.
    const code = stringField(error, 'code');
    if (code === 'ESRCH') return false;
    if (code === 'EPERM')
      throw new RetireSignalRefusedError({ pid, reason: 'another user owns it (EPERM)' });
    throw new RetireSignalRefusedError({ pid, reason: renderThrowable(error) });
  }
}

/**
 * Send the retire, then — with `wait` — poll until the pid is gone, re-sending every `resendMs`.
 * "Retired" is observable only as "the pid is gone": the serving process exits once its retire
 * drains (`serve-retire.ts`), and a preStop has no other channel back.
 *
 * Where procfs answers (`cmd-retire-proc.ts`), two facts bind every signal. The process must have
 * ARMED the retire: unarmed, a non-init pid's default action for SIGUSR2 is to die, which a wait
 * would report as a retire — so the signal waits for the listener, and without `--wait` is refused.
 * And it must be the SAME process: a pid whose start time changed was recycled, so the original is
 * gone (retired) and the newcomer is never signalled. With no procfs neither can be checked, so
 * only init is signalled (it drops an unhandled SIGUSR2 rather than dying of it); any other live pid
 * is refused. The last read and the send share one turn of the loop, with no await between them.
 */
export async function retireProcess(input: RetireInput): Promise<RetireResult> {
  if ((input.platform ?? process.platform) === 'win32') {
    throw new RetireSignalRefusedError({
      pid: input.pid,
      reason: `Windows has no ${RETIRE_SIGNAL}`,
    });
  }
  const kill = input.kill ?? ((pid: number) => process.kill(pid, RETIRE_SIGNAL));
  const alive = input.alive ?? isProcessAlive;
  const identity = input.identity ?? readProcFacts;
  const pollMs = input.pollMs ?? POLL_MS;
  const resendMs = input.resendMs ?? RESEND_MS;
  // A NaN interval is a timer that fires at once, forever: a busy loop, not a wait.
  assert(
    Number.isFinite(pollMs) && Number.isFinite(resendMs),
    `x retire polls every ${String(pollMs)} ms and re-sends every ${String(resendMs)} ms, which bounds no wait`,
    'pass finite pollMs and resendMs to retireProcess(...), or omit them for the defaults',
  );
  const { pid } = input;
  const started = realPerformanceNow();
  const waited = (): number => Math.round(realPerformanceNow() - started);
  const origin = await identity(pid);
  const nothing: RetireResult = { pid, signalled: false, retired: true, waitedMs: 0, sent: 0 };
  if (origin === undefined && !alive(pid)) return nothing;
  if (origin === undefined && pid !== INIT_PID) {
    throw new RetireSignalRefusedError({
      pid,
      reason: `this host exposes no /proc/${String(pid)} to confirm its ${RETIRE_SIGNAL} listener is armed, and a process other than init with none is killed by it`,
      fix: 'x retire --wait --json   # inside the worker’s container, where it is PID 1: the kernel drops a signal init has no listener for, and the wait re-sends it',
    });
  }
  /**
   * The original process: `gone` only when observed so — the pid ended, or another process holds
   * it. Facts unreadable while the pid is alive are `unknown`: neither signalled nor a retire.
   */
  const state = async (): Promise<'gone' | 'unknown' | 'unarmed' | 'armed'> => {
    if (!alive(pid)) return 'gone';
    // Init with no procfs: the kernel drops a signal it has no listener for, so it is safe to send.
    if (origin === undefined) return 'armed';
    const now = await identity(pid);
    if (now === undefined) return 'unknown';
    if (now.start !== origin.start) return 'gone';
    return now.armed ? 'armed' : 'unarmed';
  };
  let sent = 0;
  let lastSend = 0;
  if (origin === undefined || origin.armed) {
    if (!send(pid, kill)) return nothing;
    sent = 1;
  } else if (!input.wait) {
    throw new RetireSignalRefusedError({
      pid,
      reason: `it has not armed its ${RETIRE_SIGNAL} listener (still booting, or no Ultimate serving process), and the signal would kill it`,
      fix: `x retire --wait --pid ${renderFixShellArg(String(pid), '<pid>')} --json   # signals once the listener is armed`,
    });
  }
  if (!input.wait) return { pid, signalled: true, retired: false, waitedMs: 0, sent };
  let current = await state();
  while (current !== 'gone') {
    if (waited() >= input.timeoutMs)
      throw new RetireTimeoutError({ pid, waitedMs: waited(), sent });
    await Bun.sleep(Math.min(pollMs, Math.max(1, input.timeoutMs - waited())));
    current = await state();
    // Past the bound the loop's head reports it: a send now would land after the verdict.
    if (current !== 'armed' || waited() >= input.timeoutMs) continue;
    if (sent === 0 || waited() - lastSend >= resendMs) {
      lastSend = waited();
      if (send(pid, kill)) sent += 1;
    }
  }
  return { pid, signalled: sent > 0, retired: true, waitedMs: waited(), sent };
}

const readPid = (raw: string | undefined): number =>
  raw === undefined
    ? 1
    : parseIntFlag(raw, {
        name: 'pid',
        command: 'retire',
        min: 1,
        example: 'x retire --wait --pid 1 --json',
      });

/** `--timeout` through `@ultimat3/time`'s grammar, as `x stop` reads its own. */
function readTimeout(raw: string | undefined): number {
  if (raw === undefined) return WORKER_RETIRE_DEFAULT_MS;
  let ms = Number.NaN;
  try {
    ms = parseDuration(raw);
  } catch {
    // Refused below with the flag named.
  }
  if (ms > 0) return ms;
  throw new BadFlagError({
    flag: 'timeout',
    command: 'retire',
    reason: 'it is not a positive duration such as 3600s, 2h or PT1H',
    fix: 'x retire --wait --timeout 3600s --json',
  });
}

export const retireCommand: CliCommand = {
  spec: retireSpec,
  async run(ctx: CommandContext): Promise<CommandResult> {
    const pid = readPid(flagString(ctx.args, 'pid'));
    const timeoutMs = readTimeout(flagString(ctx.args, 'timeout'));
    const result = await retireProcess({ pid, wait: flagBool(ctx.args, 'wait'), timeoutMs });
    const params = { pid, signal: RETIRE_SIGNAL, ms: result.waitedMs, sent: result.sent };
    const key = !result.signalled
      ? 'cli.retire.gone'
      : result.retired
        ? 'cli.retire.retired'
        : 'cli.retire.signalled';
    return {
      ok: true,
      command: 'retire',
      summary: msg(key, params),
      data: { ...result, signal: RETIRE_SIGNAL, timeoutMs },
    };
  },
};

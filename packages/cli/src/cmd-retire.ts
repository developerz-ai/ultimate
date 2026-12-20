// `x retire` — what a container's `preStop` runs to retire its serving process: send the pid
// (PID 1 by default, the ENTRYPOINT) the framework's retire signal (`serve-retire.ts`) and, with
// `--wait`, return only once it has drained and exited, or exit 1 at the bound with a coded verdict.

import {
  assert,
  renderThrowable,
  stringField,
  UltimateError,
  WORKER_RETIRE_DEFAULT_MS,
} from '@ultimat3/core';
import { realPerformanceNow } from '@ultimat3/testing';
import { parseDuration } from '@ultimat3/time';
import { retireSpec } from './cmd-retire-spec';
import type { CliCommand, CommandContext } from './command';
import { isProcessAlive } from './dev-lock';
import { BadFlagError } from './errors';
import { parseIntFlag } from './flag-number';
import { msg } from './messages';
import type { CommandResult } from './output';
import { flagBool, flagString } from './parse';
import { RETIRE_SIGNAL } from './serve-retire';

/** How often the wait asks whether the pid has left — the chart's own one-second poll. */
const POLL_MS = 1_000;

/**
 * How often the wait re-sends the signal. PID 1 has no default signal action, so the kernel DROPS
 * a SIGUSR2 that lands before the boot arms its listener; a repeat joins the retire in flight.
 */
const RESEND_MS = 5_000;

/** The OS refused the signal: another user's pid (EPERM), or a platform with no SIGUSR2. */
export class RetireSignalRefusedError extends UltimateError {
  constructor(input: { readonly pid: number; readonly reason: string }) {
    super({
      code: 'X_RETIRE_SIGNAL_REFUSED',
      cause: `x retire could not send ${RETIRE_SIGNAL} to pid ${String(input.pid)}: ${input.reason}, so nothing was retired and the SIGTERM that follows cuts held jobs off at the drain budget`,
      fix: `ps -o user= -p ${String(input.pid)}   # then run the preStop as that user: x retire --wait --pid ${String(input.pid)} --json`,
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
      fix: 'x jobs list --json   # the job still running names the bound it needs: raise drain.workerRetireMs in app.config.ts, then x deploy --method helm --json',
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
  const pollMs = input.pollMs ?? POLL_MS;
  const resendMs = input.resendMs ?? RESEND_MS;
  // A NaN interval is a timer that fires at once, forever: a busy loop, not a wait.
  assert(
    Number.isFinite(pollMs) && Number.isFinite(resendMs),
    `x retire polls every ${String(pollMs)} ms and re-sends every ${String(resendMs)} ms, which bounds no wait`,
    'pass finite pollMs and resendMs to retireProcess(...), or omit them for the defaults',
  );
  const started = realPerformanceNow();
  const waited = (): number => Math.round(realPerformanceNow() - started);
  if (!send(input.pid, kill)) {
    return { pid: input.pid, signalled: false, retired: true, waitedMs: 0, sent: 0 };
  }
  let sent = 1;
  if (!input.wait) return { pid: input.pid, signalled: true, retired: false, waitedMs: 0, sent };
  let lastSend = 0;
  while (alive(input.pid)) {
    if (waited() >= input.timeoutMs) {
      throw new RetireTimeoutError({ pid: input.pid, waitedMs: waited(), sent });
    }
    await Bun.sleep(Math.min(pollMs, Math.max(1, input.timeoutMs - waited())));
    if (waited() - lastSend >= resendMs && alive(input.pid)) {
      lastSend = waited();
      if (send(input.pid, kill)) sent += 1;
    }
  }
  return { pid: input.pid, signalled: true, retired: true, waitedMs: waited(), sent };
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

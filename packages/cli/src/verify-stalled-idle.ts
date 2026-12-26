// A step's idle limit: its children printed nothing and barely used a CPU for that long while its
// deadline had not passed, so it is stopped by the deadline's own kill (`guard.expire()`) and
// reported `X_VERIFY_STEP_STALLED` with its last line. A hung suite never holds the whole deadline.

import { errorDocsUrl, renderCauseValue } from '@ultimat3/core';
import { realPerformanceNow } from '@ultimat3/testing';
import { heavyWaitClock } from './heavy';
import type { Finding } from './output';
import type { StepActivity, StepGuard } from './verify-deadline';
import type { StalledRun, StoppedExpiry } from './verify-stalled';
import { failedBeforeDeadline, stalledOutput, stalledRun } from './verify-stalled';
import type { CpuEntry, CpuReader } from './verify-stalled-cpu';
import { cpuSince, readCpuTable, treeCpu } from './verify-stalled-cpu';
import type { StoppedFacts, StoppedReport } from './verify-stalled-progress';
import { stoppedClause, stoppedFacts, stoppedFix } from './verify-stalled-progress';
import { redactedArgv, redactedOutput, redactedText } from './verify-stalled-redact';
import type { StoppedStep } from './verify-stalled-stop';
import type { StepOutcome, VerifyStepName } from './verify-step';
import { IDLE_TIMEOUT_FIELD } from './verify-step-deadline';

/** The quiet stretch that stopped a step: how long, and the last line any child printed. */
export interface IdleStall {
  readonly idleMs: number;
  readonly quietMs: number;
  readonly lastLine?: string;
}

/**
 * The share of the wall time a child tree must spend on a CPU to count as working: a `bun` parked
 * on a socket uses well under 1%, `tsc` or a failures-only `bun test` (which prints nothing until
 * its summary) close to 100%.
 */
export const IDLE_CPU_SHARE = 0.02;

/** How often the limit is checked: a quarter of it, so a stall is stopped within 1.25× the limit. */
/** The last non-blank line of what the children printed, trimmed. */
export const lastLineOf = (tail: string): string | undefined =>
  tail
    .split('\n')
    .map((line) => line.trim())
    .findLast((line) => line !== '');

const tickFor = (idleMs: number): number => Math.min(30_000, Math.max(25, Math.floor(idleMs / 4)));

export interface IdleOptions {
  readonly readCpu?: CpuReader;
  /** Time queued for the machine (`heavy.ts`): a step waiting its turn is not a quiet one. */
  readonly waited?: () => number;
  /** Ends the watch: the deadline won the race, so nothing awaits this one any more. */
  readonly signal?: AbortSignal;
}

/**
 * `work`, or the stall that ended it: no child started, printed or settled for `idleMs`, and the
 * children's trees used under `IDLE_CPU_SHARE` of it. Judged only while a child is in flight — a
 * step's own code between children is the deadline's to bound. Where the platform reads no CPU
 * (Windows) silence alone is not proof of a stall, and only the deadline stops the step.
 */
export async function raceIdle<T>(
  work: Promise<T>,
  guard: Pick<StepGuard, 'activity'>,
  idleMs: number,
  options: IdleOptions = {},
): Promise<
  | { readonly stalled: false; readonly value: T }
  | { readonly stalled: true; readonly stall: IdleStall }
> {
  const readCpu = options.readCpu ?? readCpuTable;
  const waited = options.waited ?? heavyWaitClock;
  const tick = tickFor(idleMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = options.signal?.aborted === true;
  const stalled = new Promise<IdleStall>((resolve) => {
    // real-clock: silence is measured on the clock a test that pins performance.now cannot freeze.
    let busyAt = realPerformanceNow();
    let sampledAt = busyAt;
    let lastWaited = waited();
    let before: ReadonlyMap<number, CpuEntry> = new Map();
    /** Anything a child did, or a turn the step waited, up to now moves the quiet stretch's start. */
    const observe = (now: number, activity: StepActivity): void => {
      const queued = waited();
      if (activity.inFlight === 0 || queued !== lastWaited) busyAt = now;
      lastWaited = queued;
      busyAt = Math.max(busyAt, activity.lastAt);
    };
    const check = async (): Promise<void> => {
      const now = realPerformanceNow();
      const activity = guard.activity();
      observe(now, activity);
      const table = await readCpu().catch(() => undefined);
      const cpu = table === undefined ? undefined : treeCpu(activity.pids, table);
      if (cpu !== undefined && cpuSince(before, cpu) >= (now - sampledAt) * IDLE_CPU_SHARE) {
        busyAt = now;
      }
      before = cpu ?? new Map();
      sampledAt = now;
      if (done) return;
      // The read is awaited: a line printed, a child started or settled, or a turn queued while it
      // ran is newer than the snapshot above, and a stall is judged on what is true now.
      observe(realPerformanceNow(), guard.activity());
      if (cpu !== undefined && now - busyAt >= idleMs) {
        const line = lastLineOf(guard.activity().tail);
        resolve({
          idleMs,
          quietMs: Math.round(now - busyAt),
          ...(line === undefined ? {} : { lastLine: line }),
        });
        return;
      }
      arm();
    };
    const arm = (): void => {
      if (done) return;
      timer = setTimeout(() => void check(), tick);
      // Never what keeps the gate's process alive: the step's own promise is.
      timer.unref?.();
    };
    options.signal?.addEventListener('abort', () => {
      done = true;
      clearTimeout(timer);
    });
    arm();
  });
  try {
    return await Promise.race([
      work.then((value) => ({ stalled: false as const, value })),
      stalled.then((stall) => ({ stalled: true as const, stall })),
    ]);
  } finally {
    done = true;
    clearTimeout(timer);
  }
}

/** `X_VERIFY_STEP_STALLED`'s `meta`. A `type`: an interface is not assignable to `Finding.meta`. */
export type StepStalledMeta = {
  readonly step: string;
  readonly idleMs: number;
  readonly quietMs: number;
  readonly lastLine?: string;
  readonly killed: readonly { readonly pid: number; readonly command: string }[];
  readonly inFlight: readonly StalledRun[];
} & StoppedFacts;

/**
 * The last line as a finding may repeat it. It comes from the end of what the children printed, so it
 * can start inside a credential, or be one line of one: where the whole output, cut of credentials,
 * no longer has it, that output's own last line is said.
 */
function shownLastLine(line: string | undefined, runs: StoppedExpiry['inFlight']) {
  if (line === undefined) return undefined;
  const cut = redactedOutput(runs.map((run) => run.output ?? '').join('\n'));
  const last = lastLineOf(cut);
  return last === undefined || cut.includes(line) ? redactedText(line) : last;
}

/** The step that went quiet, on its own line: what it last printed, and what it waited on. */
export function stepStalledFinding(
  step: VerifyStepName,
  stall: IdleStall,
  expiry: StoppedExpiry,
  command: string,
  report: StoppedReport = {},
): Finding {
  const runs = expiry.inFlight.flatMap((run) => stalledRun(run) ?? []);
  const stuck = runs.flatMap((run) => run.stuck);
  const waiting = expiry.inFlight[0];
  const lastLine = shownLastLine(stall.lastLine, expiry.inFlight);
  const said =
    lastLine === undefined
      ? '; its children had printed nothing at all'
      : `; the last line printed was ${renderCauseValue(lastLine)}`;
  const on =
    stuck.length > 0
      ? `; still running: ${stuck.slice(0, 5).join(', ')}`
      : waiting === undefined
        ? ''
        : `; it was waiting on: ${redactedArgv(waiting.command.slice(0, 4))}`;
  const rerun = `${command} --only ${step} --json`;
  const longer = `if a quiet stretch that long is real work, edit x.verify.json — add "${IDLE_TIMEOUT_FIELD}": { "${step}": <milliseconds> }`;
  const meta: StepStalledMeta = {
    step,
    idleMs: stall.idleMs,
    quietMs: stall.quietMs,
    ...(lastLine === undefined ? {} : { lastLine }),
    killed: expiry.killed.map((one) => ({ pid: one.pid, command: redactedText(one.command) })),
    inFlight: runs,
    ...stoppedFacts(report),
  };
  return {
    code: 'X_VERIFY_STEP_STALLED',
    cause: `step "${step}" printed nothing and used under ${String(IDLE_CPU_SHARE * 100)}% of a CPU for ${String(Math.round(stall.quietMs / 1000))} s (its idle limit is ${String(stall.idleMs)} ms) while its deadline had not passed, so it was stopped and ${String(expiry.killed.length)} process(es) it had started were killed${said}${on}${stoppedClause(report)}`,
    fix: stoppedFix({
      ...(report.files === undefined ? {} : { files: report.files }),
      running: stuck,
      rerun,
      longer,
    }),
    docs: errorDocsUrl('X_VERIFY_STEP_STALLED'),
    meta,
  };
}

/** The stalled step's outcome: stopped by the deadline's kill, its own red tests kept beside it. */
export function stalledOutcome(
  step: VerifyStepName,
  stall: IdleStall,
  { expiry, report }: StoppedStep,
  command: string,
): StepOutcome {
  const output = stalledOutput(expiry);
  const failed = failedBeforeDeadline(step, expiry, command, 'its idle limit');
  return {
    ok: false,
    findings: [
      stepStalledFinding(step, stall, expiry, command, report),
      ...(failed === undefined ? [] : [failed]),
    ],
    ...(output === undefined ? {} : { output }),
  };
}

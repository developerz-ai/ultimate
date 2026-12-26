// The end of an attempt whose row goes back, for another one or for good: a step the body left running
// is given its time to land first, and only then is the row anybody's. Split from `execute.ts`.

import type { Clock } from '@ultimat3/core';
import { ambientClock, failureStack, logger, renderThrowable } from '@ultimat3/core';
import { nowMs } from './clock';
import type { ClaimedJob, JobDriver, SettleBy } from './driver';
import { JobAbortedError, JobDrainedError, JobTimeoutError } from './errors';
import { drainedBy } from './execute-ctx';
import type { JobExecution } from './execute-result';
import type { AnyJobHandle } from './job';
import type { ProgressReporter } from './progress';
import { failureForRow } from './retry-classification';
import type { StepRunner } from './steps';
import type { LeftBehind } from './steps-in-flight';
import type { StepSuspension } from './steps-suspension';
import { within } from './watched-wait';

export interface LeaveAttemptOptions {
  readonly driver: JobDriver;
  readonly claimed: ClaimedJob;
  readonly handle: AnyJobHandle;
  readonly runner: StepRunner;
  readonly progress: ProgressReporter;
  /** The attempt's own cancellation: what a step past the bound is told to stop by. */
  readonly cancel: AbortController;
  /** The run's signal, `cancel` and the worker's in one: what the drain's cut-off is read off. */
  readonly signal: AbortSignal;
  readonly clock?: Clock;
  /** When the attempt began, on `clock`. */
  readonly startedAt: number;
  readonly by: () => SettleBy;
  readonly landed: (did: boolean, settling: string) => boolean;
  readonly settle: (execution: JobExecution) => Promise<JobExecution>;
}

export interface LeaveAttempt {
  /**
   * Wait for the steps still running, then close the attempt. The lease is renewed meanwhile: its
   * heartbeat stops at the settle, never before.
   * `failed`: the body threw `error`, and that is the attempt's outcome. It goes back one lease
   * on at the latest, and before a drain takes the row: handed back by the drain it was forgotten, and
   * a job of one attempt logged in with the wrong password once per deploy.
   */
  leave(how?: 'failed', error?: unknown): Promise<LeftBehind>;
  /** The run parked itself: `leave`, then the row back, uncounted, until it is due. */
  suspend(suspension: StepSuspension): Promise<JobExecution>;
}

/** When a verdict must be on its way: only a drain takes the row from an attempt that still has it. */
const verdictBy = (signal: AbortSignal): number =>
  signal.reason instanceof JobDrainedError ? signal.reason.verdictBy : Number.POSITIVE_INFINITY;

/**
 * The length of the lease this claim bought. Both instants are written by the claim's one statement,
 * so they are one clock's on every driver; `claimedAt` is this process's own on Postgres.
 */
export const leaseMs = (claimed: ClaimedJob): number => {
  const ms = claimed.visibleAt - claimed.updatedAt;
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
};

/** The steps each job has been told of. Bounded: a name may carry the id of a row. */
const NOT_STARTED_MAX = 100;
const notStarted = new WeakMap<AnyJobHandle, Set<string>>();

/** Once per job and step in this process: a run comes back to the same one at every wake. */
function warnNotStarted(handle: AnyJobHandle, claimed: ClaimedJob, step: string): void {
  const told = notStarted.get(handle) ?? new Set<string>();
  if (told.has(step) || told.size >= NOT_STARTED_MAX) return;
  notStarted.set(handle, told.add(step));
  logger.warn('jobs.step.not-started', {
    job: handle.name,
    jobId: claimed.id,
    attempt: claimed.attempt,
    step,
    cause: `the run had already parked for the sleep or the wait beside step '${step}': what the branch awaited before it is no step, so nothing waited for that, and every attempt parks before '${step}' until the sleep or the wait is over`,
    fix: `await step.run('<a name for that call>', () => theCall())   // around what comes before step '${step}': a step is waited for, and '${step}' starts behind it in the same attempt`,
  });
}

/** What to change so that a step this long is not cut again, by what cut it. */
const CUT_FIX = {
  drain:
    "drain: { workerDeadlineMs: 600_000 }   // in app.config.ts: a budget past the slowest step, here 10 minutes — and give the platform's kill timer at least as many seconds",
  failure:
    'jobs: { visibilityTimeoutMs: 600_000 }   // in app.config.ts: a step beside one that FAILED gets one lease, here 10 minutes, which is also how long a crashed worker keeps its jobs; or start the long step in a job of its own',
  lease:
    "timeout: '15m'   // on this job, past its slowest BRANCH: with none declared, the steps beside a sleep get one lease between them, and what it cuts runs again",
  timeout:
    "timeout: '1h'   // on this job, a longer one, past its slowest BRANCH: the steps beside a sleep get what is left of it between them, and what it cuts runs again",
} as const;

/** Built as the attempt begins: `timeout` counts from here. */
export function leaveAttempt(options: LeaveAttemptOptions): LeaveAttempt {
  const { claimed, handle, runner, cancel, signal } = options;
  const timeoutMs = handle.timeoutMs;
  const recordMs = leaseMs(claimed);
  // Real or simulated, the clock the wait itself is on: `options.clock` may be frozen.
  const beganAt = ambientClock().monotonic();

  const leave = async (how?: 'failed' | 'parked', error?: unknown): Promise<LeftBehind> => {
    // What bounds a body bounds what it leaves: the job's `timeout`, counted from the attempt's
    // start. With none, one lease: a step that ends only on its signal would hold the slot for good.
    // No more than that for a job that failed: its retry, its dead letter and its slot wait for this,
    // and may have waited for a part of it before the body heard of the failure.
    const now = ambientClock().monotonic();
    const timeLeft = timeoutMs === undefined ? Number.POSITIVE_INFINITY : beganAt + timeoutMs - now;
    const lease = how === 'failed' ? Math.max(0, recordMs - runner.heldMs(error)) : recordMs;
    const byLease = timeoutMs === undefined || (how === 'failed' && lease < timeLeft);
    const limitMs = byLease ? lease : timeLeft;
    const left = await runner.leave({
      endsAt: now + limitMs,
      recordMs,
      ...(how === 'failed' ? { cutAt: () => verdictBy(signal) } : {}),
      ...(how === 'parked' ? { late: (step) => warnNotStarted(handle, claimed, step) } : {}),
    });
    if (left.running.length > 0) {
      const spent = !byLease ? 'timeout' : how === 'failed' ? 'failure' : 'lease';
      const cutBy = drainedBy(signal) ? 'drain' : spent;
      // BEFORE the nack, as at the deadline: past it another worker may run the same step.
      cancel.abort(
        byLease
          ? new JobAbortedError({ job: handle.name })
          : new JobTimeoutError({ job: handle.name, timeoutMs }),
      );
      logger.warn('jobs.step.abandoned', {
        job: handle.name,
        jobId: claimed.id,
        attempt: claimed.attempt,
        steps: left.running,
        cutBy,
        limitMs: Math.max(0, Math.round(limitMs)),
        fix: CUT_FIX[cutBy],
      });
    }
    // What a step reported while it was waited for: the row is still this worker's.
    await options.progress.flush();
    return left;
  };

  return {
    leave,
    async suspend(suspension) {
      const left = await leave('parked');
      const resumeAt = left.resumeAt ?? suspension.resumeAt;
      const { driver, startedAt } = options;
      const at = nowMs(options.clock);
      const failed = left.unheard;
      if (failed !== undefined) {
        logger.warn('jobs.step.failed-unheard', {
          job: handle.name,
          jobId: claimed.id,
          attempt: claimed.attempt,
          step: failed.step,
          error: renderThrowable(failed.error),
          resumeAt: new Date(resumeAt).toISOString(),
          fix: `await step.run('${failed.step}', fn)   // on a line of its own, before the sleep or the wait: beside one, a failure comes when the body is over, is not counted, and the step runs again when the run wakes`,
        });
      }
      const stack = failed === undefined ? undefined : failureStack(failed.error);
      // `park: true` is the suspension itself — the row leaves the ready bucket — and
      // `countsAsAttempt: false` only says not to burn an attempt on it. A limiter shed passes the
      // second and not the first: it is a job still waiting, and it belongs in `queue_depth`.
      const parked = options.landed(
        await driver.nack(claimed.id, {
          ...options.by(),
          delayMs: Math.max(0, resumeAt - at),
          countsAsAttempt: false,
          park: true,
          // On the row for `x jobs show`: nothing else would say so until the wake, 30 days on.
          ...(failed === undefined ? {} : { error: failureForRow(failed.error) }),
          ...(stack === undefined ? {} : { stack }),
        }),
        'suspended',
      );
      if (parked && resumeAt > at) {
        const asked = left.parked().catch((error: unknown) =>
          logger.warn('jobs.event.park-wake-failed', {
            job: handle.name,
            jobId: claimed.id,
            error: renderThrowable(error),
          }),
        );
        // The backstop poll is the guarantee: a bus that does not answer keeps no slot past a lease.
        await within(asked, recordMs);
      }
      return options.settle({
        outcome: 'suspended',
        jobId: claimed.id,
        job: handle.name,
        attempt: claimed.attempt,
        durationMs: nowMs(options.clock) - startedAt,
        resumeAt,
        ...(failed === undefined ? {} : { error: renderThrowable(failed.error) }),
        steps: [],
        replayed: [],
      });
    },
  };
}

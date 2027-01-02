// An attempt that failed, settled: retried, dead-lettered or dropped, and said once — in the log, in
// the retry counter or the error tracker, and to `onSettled` when the run ended here. Split from
// `execute.ts`, which decides which of the three it is.

import type { Clock, Ctx } from '@ultimat3/core';
import { failureStack, logger } from '@ultimat3/core';
import { nowMs } from './clock';
import type { ClaimedJob, JobDriver, JobState, SettleBy } from './driver';
import { reportAttemptFailure, settledOrTold } from './execute-report';
import type { JobExecution } from './execute-result';
import type { AnyJobHandle } from './job';
import type { JobRetryDecision } from './retry-classification';
import type { AnnounceOptions } from './settled';
import { announceSettled, settledCode } from './settled';

export interface FailSettleOptions {
  readonly driver: JobDriver;
  readonly claimed: ClaimedJob;
  readonly handle: AnyJobHandle;
  readonly ctx: Ctx;
  readonly clock?: Clock;
  /** When the attempt began, on `clock`. */
  readonly startedAt: number;
  readonly by: () => SettleBy;
  readonly landed: (did: boolean, settling: string) => boolean;
  /** Asked once a settle missed: what a cancel under this very claim left the row as (`settle-miss.ts`). */
  readonly cancelled: () => Promise<JobState | undefined>;
  /** `executeJob`'s: the run's steps and replay trace onto the execution it answers. */
  readonly settle: (execution: JobExecution) => Promise<JobExecution>;
  readonly run: AnnounceOptions['run'];
  readonly owed: AnnounceOptions['owed'];
}

export interface AttemptFailed {
  readonly thrown: unknown;
  readonly message: string;
  /** As the row records it (`recordedFailure`). */
  readonly recorded: string;
  readonly decision: JobRetryDecision;
}

export async function failAndSettle(
  options: FailSettleOptions,
  { thrown, message, recorded, decision }: AttemptFailed,
): Promise<JobExecution> {
  const { driver, claimed, handle } = options;
  const stop = decision.stoppedBy;
  // Failed for good with `deadLetter: false`: the row is DROPPED — settled `failed`. It was
  // nacked with neither flag, which both drivers file `ready`, so a job its author declared
  // "do not keep" was re-claimed and re-run forever with its attempt counter climbing.
  const dropped = !decision.retry && !decision.deadLetter;
  const outcome = decision.retry ? 'retried' : dropped ? 'dropped' : 'dead-lettered';
  const stack = failureStack(thrown);
  const code = settledCode(thrown);
  // A retry is counted and a dead letter is reported (`execute-report.ts`); a job driven by
  // `@ultimat3/testing`'s fixture takes this path too — one place a failed job becomes visible.
  const report = (): void =>
    reportAttemptFailure({ handle, claimed, error: thrown, retry: decision.retry, stop });
  const nacked = driver.nack(claimed.id, {
    ...options.by(),
    delayMs: decision.delayMs,
    error: recorded,
    ...(stack === undefined ? {} : { stack }),
    countsAsAttempt: true,
    deadLetter: !decision.retry && decision.deadLetter,
    fail: dropped,
  });
  const settled = options.landed(
    await (decision.retry ? nacked : settledOrTold(nacked, report)),
    outcome,
  );
  const execution = {
    jobId: claimed.id,
    job: handle.name,
    attempt: claimed.attempt,
    durationMs: nowMs(options.clock) - options.startedAt,
    error: message,
    ...(code === undefined ? {} : { code }),
    steps: [],
    replayed: [],
  };
  // Somebody stopped the run, and the body ended on that: nothing failed. Told as a failure, every
  // cancel of a job on its last attempt was a dead letter in the error tracker, with no such row.
  const cancelled = settled ? undefined : await options.cancelled();
  if (cancelled !== undefined) {
    // `outcome` is what the throw would have come to: an app's test may read it, so the word for it
    // waits for the next major, and why it stopped goes with it. `settle` says beside them what the cancel did.
    return options.settle({
      ...execution,
      outcome,
      ...(stop === undefined ? {} : { stopReason: stop }),
    });
  }
  logger.warn('jobs.attempt.failed', {
    job: handle.name,
    jobId: claimed.id,
    attempt: claimed.attempt,
    retry: decision.retry,
    // "stopped because terminal" and "stopped because the attempts ran out" are different
    // incidents with the same `retry: false`, and only one of them is fixed by raising attempts.
    ...(stop === undefined ? {} : { stop }),
    error: message,
  });
  // Only by the worker whose settle landed. A run this one no longer owns goes on elsewhere: its
  // retry is not this worker's to count, nor its ending this worker's to report or announce.
  if (settled) {
    report();
    // Under the body's own scope, so the hook's tenant-scoped writes — "mark this connection
    // broken" — are the job's tenant's.
    if (!decision.retry) {
      await announceSettled({
        handle,
        claimed,
        ctx: options.ctx,
        ...(options.run === undefined ? {} : { run: options.run }),
        ...(options.owed === undefined ? {} : { owed: options.owed }),
        settlement: { outcome: dropped ? 'dropped' : 'dead-lettered', error: recorded, code },
      });
    }
  }
  return options.settle({
    ...execution,
    outcome,
    // When the retry falls due, on this process's clock — what lets the worker that failed it
    // pass again at that moment instead of finding out on a backed-off poll.
    ...(decision.retry ? { resumeAt: nowMs(options.clock) + decision.delayMs } : {}),
    ...(stop === undefined ? {} : { stopReason: stop }),
  });
}

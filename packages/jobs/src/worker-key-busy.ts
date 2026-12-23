// One claimed run its concurrency key refused under `whenBusy: 'fail'`: settled `failed` with
// `X_JOB_KEY_BUSY`, its body never run. Apart from `execute.ts` because nothing is executed here —
// no attempt, no retry decision, no dead letter — and a refusal that travelled the failure path
// would be counted, reported and parked as a fault the author declared was an answer.

import type { Clock, Ctx } from '@ultimat3/core';
import { logger, renderThrowable } from '@ultimat3/core';
import { nowMs } from './clock';
import type { ClaimedJob, JobDriver } from './driver';
import { claimOf } from './driver';
import { JobKeyBusyError } from './errors-concurrency';
import { UNWINDING_STEP } from './errors-saga';
import type { JobExecution } from './execute-result';
import { getJob } from './job';
import { failureForRow } from './retry-classification';
import { reportSettleMiss } from './settle-miss';
import { announceSettled } from './settled';
import { owedUndos, unwindingRecord } from './steps-owed';

export interface RefuseKeyBusyOptions {
  readonly driver: JobDriver;
  readonly claimed: ClaimedJob;
  readonly key: string;
  readonly limit: number;
  readonly workerId: string;
  readonly clock?: Clock;
  /** The worker's own context: what the job's `onSettled` is scoped from, as a body would be. */
  readonly context: () => Ctx;
}

/**
 * A run that already completed a step with a compensator is not failed by its key: it is turned
 * round, and waits for the key like any other — settled here it ended with the charge of its first
 * attempt standing, and no body left to undo it. Answers whether it was.
 */
export async function unwindsInstead(
  options: Pick<RefuseKeyBusyOptions, 'driver' | 'claimed' | 'key' | 'limit' | 'clock'>,
): Promise<boolean> {
  const { driver, claimed, key, limit } = options;
  if (getJob(claimed.name)?.compensates !== true) return false;
  const steps = claimed.steps ?? (await driver.steps.list(claimed.runId));
  if (owedUndos(steps).length === 0) return false;
  if (!steps.some((step) => step.name === UNWINDING_STEP)) {
    const error = failureForRow(new JobKeyBusyError({ job: claimed.name, key, limit }));
    await driver.steps.put(unwindingRecord(claimed.runId, nowMs(options.clock), { error }), {
      job: claimed.name,
      jobId: claimed.id,
      ...claimOf(claimed),
    });
  }
  return true;
}

/**
 * `fail: true`, so the row is terminal and out of the dead-letter queue, and
 * `countsAsAttempt: false`, because no attempt ran: `x jobs show` then reads the attempts the body
 * actually had, beside a `lastError` that says why there is not one more.
 *
 * Not `reportError`ed: the error tracker is for failures somebody has to look at, and this one
 * was asked for by the declaration. The row and this log line carry it.
 */
export async function refuseKeyBusy(
  options: RefuseKeyBusyOptions,
): Promise<JobExecution | undefined> {
  const { driver, claimed, key, limit } = options;
  const startedAt = nowMs(options.clock);
  const refusal = new JobKeyBusyError({ job: claimed.name, key, limit });
  const error = failureForRow(refusal);
  // Fenced on the claimer like every settle: a refusal from a worker whose claim lapsed must not
  // fail a run another worker has since been granted the key for.
  const settled = await driver.nack(claimed.id, {
    ...claimOf(claimed),
    delayMs: 0,
    error,
    countsAsAttempt: false,
    fail: true,
    owesSettle: getJob(claimed.name)?.declaresOnSettled === true,
  });
  if (!settled) {
    // The claim lapsed and the row is another worker's now, or it was cancelled: nothing was
    // refused HERE, so there is no execution to count — `executeJob`'s own line for the same miss.
    await reportSettleMiss({ driver, claimed, settling: 'refused' });
    return undefined;
  }
  // info: a rare outcome — the declaration refused a second run of a busy key and the job failed by design.
  logger.info('jobs.attempt.refused', {
    workerId: options.workerId,
    job: claimed.name,
    jobId: claimed.id,
    key,
    limit,
  });
  // The one ending no body is there to record: "a second run was refused" exists for the app only
  // if the job is told. After the settle, like every other announcement.
  const handle = getJob(claimed.name);
  if (handle !== undefined) {
    let ctx: Ctx | undefined;
    try {
      ctx = options.context();
    } catch (raised) {
      // `context()` is the app's own function. The row is already settled `failed`: a throw from
      // here failed the whole claim ROUND over a refusal that had landed.
      logger.error('jobs.attempt.refused-unannounced', {
        workerId: options.workerId,
        job: claimed.name,
        jobId: claimed.id,
        error: renderThrowable(raised),
      });
    }
    if (ctx !== undefined) {
      await announceSettled({
        handle,
        claimed,
        ctx,
        owed: { debt: driver.settleDebt, claim: claimed.claim },
        settlement: { outcome: 'refused', error, code: refusal.code },
      });
    }
  }
  return {
    outcome: 'refused',
    jobId: claimed.id,
    job: claimed.name,
    attempt: claimed.attempt,
    durationMs: nowMs(options.clock) - startedAt,
    error,
    stopReason: 'terminal',
    steps: [],
    replayed: [],
  };
}

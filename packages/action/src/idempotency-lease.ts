/**
 * How long a keyed run holds its record, and how that ends. ONE rule, for a client's key and a
 * form's: the lease is written into the record when it is reserved, a run ends its record whatever
 * became of its request, and one that has not by the end of its lease is LOST. The store says so, on
 * its own clock: a process whose clock or whose ceiling differs judges nobody else's run.
 */

import { logger, MAX_TIMER_MS, runToCompletion, tryUseContext } from '@ultimat3/core';
import { IdempotencyRunCeilingError } from './errors-idempotency';
import type { IdempotencyFailure, IdempotencyRecord, IdempotencyStore } from './idempotency';

/**
 * Past the ceiling, how long a run may still be writing its end: what the web pool allows a statement
 * (5 s for a slot, 10 s to run). A run that takes longer loses the record, never its answer: every
 * write to a record is fenced on the id its own reservation was given.
 */
export const LEASE_MARGIN_MS = 15_000;

/** What `reserve` is given: the most a run under this ceiling can still have to say for itself. */
export const leaseFor = (ceilingMs: number): number => Math.ceil(ceilingMs) + LEASE_MARGIN_MS;

const LOST: IdempotencyFailure = Object.freeze({
  code: 'X_IDEMPOTENCY_REPLAYED_FAILURE',
  cause:
    'the process running the first attempt stopped before it recorded an outcome, so nobody knows whether its write landed',
  fix: 'x logs tail --json   # in dev; elsewhere your log index: find action.idempotency.run-lost and the first attempt, read whether its write landed, then send a fresh Idempotency-Key',
});

/**
 * `run` in `runToCompletion`'s scope, under a signal this ceiling aborts. ABORTS before it rejects,
 * as a job's step timeout does: the failure about to be settled is what a retry replays, so a handler
 * still going must be told. One that ignores it is let go of: the in-flight count and the drain stop
 * waiting, and a transaction around the gate rolls back on this throw, so its statements then refuse.
 */
export function runWithinCeiling<T>(
  key: string,
  ceilingMs: number,
  run: () => Promise<T>,
): Promise<T> {
  const ceiling = new AbortController();
  const startedAt = tryUseContext()?.now().getTime();
  const bound = {
    signal: ceiling.signal,
    ...(startedAt === undefined ? {} : { deadlineAt: startedAt + ceilingMs }),
  };
  // Past what a timer holds `setTimeout` arms ~1 ms, and the longest ceiling killed every handler.
  const delayMs = Math.min(ceilingMs, MAX_TIMER_MS);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const failure = new IdempotencyRunCeilingError(key, ceilingMs);
      ceiling.abort(failure);
      reject(failure);
    }, delayMs);
    // `async`: a `run` that throws synchronously takes the same path, and clears the timer.
    (async () => runToCompletion(run, bound))().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (cause: unknown) => {
        clearTimeout(timer);
        reject(cause);
      },
    );
  });
}

/**
 * What stands under the key now that somebody asks: `record`, unless its run is lost. Then the store
 * closes it, in the one statement that checks the lease, and it answers as a failure that MAY have
 * committed. A run that ends in this very moment wins, and its own outcome is the answer.
 */
export async function endLostRun(
  store: IdempotencyStore,
  record: IdempotencyRecord,
): Promise<IdempotencyRecord> {
  if (record.lapsed !== true || store.endLost === undefined) return record;
  const { key, id } = record;
  if (await store.endLost(key, LOST, id)) {
    logger.error('action.idempotency.run-lost', { key, reservationId: id });
    return { ...record, status: 'failed', failure: LOST };
  }
  const now = await store.get(key);
  // Gone, or somebody else's reservation by now: in flight for this caller, who asks again.
  return now?.id === id ? now : record;
}

/**
 * One statement that ends a run's record, sent to its end. In the request's own scope it waited for
 * a pool slot, the deadline fired, and a charge that had committed was refused its record for a day.
 * The pool's own limits bound it: `acquireTimeoutMs` for the slot, the statement timeout for the rest.
 */
export const recordEnd = (write: () => Promise<void>): Promise<void> => runToCompletion(write);

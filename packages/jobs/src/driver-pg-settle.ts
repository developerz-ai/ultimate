// The Postgres driver's two settles. Which statement each sends, and what it counts, is all that is
// here: the fences and the hook's debt are the statements' own (`driver-pg-settle-sql.ts`). Split off
// `driver-pg.ts` at its size ceiling.

import type { Clock, PgExecutor } from '@ultimat3/core';
import { nowMs } from './clock';
import type { CounterBatch } from './counter-batch';
import { nackOutcome, talliedMs } from './counters';
import type { JobDriver } from './driver';
import { nackState, nackUnstarted } from './driver';
import { SQL_ACK, SQL_ACK_NEXT, SQL_NACK, SQL_NACK_NEXT } from './driver-pg-settle-sql';
import { MAX_ERROR_STACK_LENGTH } from './introspection';

/**
 * Both answer whether they LANDED: no row back is a settle from a worker that no longer owns the job
 * (`SQL_ACK` says why both fences exist), and the caller logs it.
 *
 * An ending is asked twice at most. The plain statement matches nothing for a claim that is gone and
 * for a run an edit waits on, and the second statement tells the two apart: it ends only the latter,
 * under the same fences. Nothing was written in between, so a crash there leaves the run to be
 * claimed again and its edit still recorded.
 */
export function pgSettles(
  exec: () => PgExecutor,
  clock: Clock,
  tally: Pick<CounterBatch, 'add'>,
): Pick<JobDriver, 'ack' | 'nack'> {
  const ended = async (
    sql: string,
    params: readonly unknown[],
  ): Promise<{ readonly name: string } | undefined> =>
    (await exec().query<{ name: string }>(sql, params))[0];

  return {
    async ack(jobId, by) {
      const owes = by.owesSettle === true;
      const params = [jobId, by.workerId, by.claim, owes, owes ? (by.settleResult ?? null) : null];
      const settled = (await ended(SQL_ACK, params)) ?? (await ended(SQL_ACK_NEXT, params));
      if (settled === undefined) return false;
      tally.add(settled.name, 'done', talliedMs(by.durationMs), nowMs(clock));
      return true;
    },

    async nack(jobId, options) {
      const counts = options.countsAsAttempt !== false;
      const outcome = nackOutcome(options);
      // The reading the memory driver takes — `nackState` is the one definition — and it reads
      // `park` rather than `counts`: the attempt counter and the ready bucket are two facts, and a
      // shed only ever meant the first.
      const state = nackState(options);
      const params = [
        jobId,
        state,
        nackUnstarted(options) ? null : counts,
        options.delayMs,
        options.error ?? null,
        options.workerId,
        options.stack?.slice(0, MAX_ERROR_STACK_LENGTH) ?? null,
        options.claim,
        options.owesSettle === true,
      ];
      const ending = state === 'dead' || state === 'failed';
      const settled =
        (await ended(SQL_NACK, params)) ??
        (ending ? await ended(SQL_NACK_NEXT, params) : undefined);
      if (settled === undefined) return false;
      // A shed, a suspension and a drained attempt are handed back uncounted: not history.
      if (outcome !== undefined) {
        tally.add(settled.name, outcome, talliedMs(options.durationMs), nowMs(clock));
      }
      return true;
    },
  };
}

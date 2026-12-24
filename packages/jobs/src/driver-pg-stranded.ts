// The runs a worker of an older release ended without starting what waited behind them. `NEXT_RUN_STEP`
// is this release's record and 33.1's ack, nack and burial know nothing of it: in a roll, or after one
// was rolled back, an accepted enqueue sat on a finished run for good. A worker of this release looks
// for them on its own time (`worker-chores.ts`) and starts each once.

import type { PgExecutor } from '@ultimat3/core';
import { owes } from './cancel-pg';
import { NEXT_RUN_STEP } from './driver-enqueue';
import { startNextRun, stopping } from './driver-pg-next-run-sql';
import { UNWINDING_STEP } from './errors-saga';

/**
 * A cancelled run an older worker undid: it has no other end for one than `dead`. Nothing is owed any
 * more, so it reads what it is, leaves the dead letters, and owes no hook that has not been told yet.
 * One whose compensator gave up is owed money, and stays where a person looks.
 *
 * Bounded, and past a row another worker holds: a claim pass waits on this, on every worker of the
 * fleet at once. In no order: to sort them it read every ended run's steps for each batch.
 *
 * $1 the names of the jobs that compensate, $2 the most to write.
 */
export const SQL_STRANDED_CANCELLED = `
with stranded as (
  select j.id
    from x_jobs j
   where j.name = any($1::text[]) and j.debounced_id is not null and j.state in ('dead', 'failed')
     and exists (
       select 1 from x_job_steps m
        where m.run_id = j.run_id and m.name = '${UNWINDING_STEP}'
          and m.output->>'cancelled' = 'true')
     and not ${owes('j')}
   limit $2::int
     for update of j skip locked
), ended as (
  update x_jobs x
     set state = 'cancelled', settle_owed = false, settle_result = null
    from stranded s
   where x.id = s.id
  returning 1
)
select count(*)::int as ended from ended
`.trim();

/**
 * `startNextRun` for a run that has ended already, oldest first. Its candidates are the rows of
 * `x_jobs_debounced_idx` under the names asked for: recording a next run always sets `debounced_id`.
 *
 * Its key may be held again by now. A live row is waited for, and the next pass asks again. Two
 * passes at once start it once: `skip locked` keeps them off one row, and the taking itself counts.
 *
 * $1 the names, $2 the most to start.
 */
export const SQL_START_STRANDED = `
with stranded as (
  select j.*
    from x_jobs j
   where j.name = any($1::text[]) and j.debounced_id is not null and j.debounced_id <> j.id
     and (j.state in ('done', 'dead', 'failed') or (j.state = 'cancelled' and ${stopping('j')}))
     and exists (
       select 1 from x_job_steps w
        where w.run_id = j.run_id and w.name = '${NEXT_RUN_STEP}' and w.attempts <= 0)
     and not exists (
       select 1 from x_jobs l
        where l.name = j.name and coalesce(l.tenant_id, '') = coalesce(j.tenant_id, '')
          and l.idempotency_key = j.idempotency_key
          and l.state in ('ready', 'delayed', 'running', 'suspended'))
   order by j.updated_at
   limit $2::int
     for update of j skip locked
), ${startNextRun('stranded')}
select count(*)::int as started, count(woke)::int as woken from started_next
`.trim();

/** One look's share of a backlog: what is left reads `dead` until the next, and nothing waits on it. */
const CANCELLED_BATCH = 1_000;
const CANCELLED_BATCHES = 5;

export async function startStrandedPg(
  exec: PgExecutor,
  names: readonly string[],
  limit: number,
): Promise<number> {
  for (let batch = 0; batch < CANCELLED_BATCHES; batch += 1) {
    const [done] = await exec.query<{ ended: number }>(SQL_STRANDED_CANCELLED, [
      names,
      CANCELLED_BATCH,
    ]);
    if (Number(done?.ended ?? 0) < CANCELLED_BATCH) break;
  }
  const [row] = await exec.query<{ started: number }>(SQL_START_STRANDED, [names, limit]);
  return Number(row?.started ?? 0);
}

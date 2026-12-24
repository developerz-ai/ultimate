// The next run of a job that compensates, as SQL (`EnqueueRequest.compensates`): how an ending
// statement tells that one is recorded, and the CTEs that start it in the same write. Spliced into the
// ending settles (`driver-pg-settle-sql.ts`) and into the burial a claim asks for (`SQL_BURY_NEXT`).

import { JOB_EXPIRED, LEASE_LAPSED_FINAL_ATTEMPT } from './driver';
import { NEXT_RUN_STEP } from './driver-enqueue';
import { JOB_ROW_COLUMNS } from './driver-pg-jobs-sql';
import { notifyJobReady } from './driver-pg-wake-sql';
import { UNWINDING_STEP } from './errors-saga';
import { COUNTER_BUCKET_MS } from './introspection';

/**
 * No next run CAN be recorded on this row, so its ending may be written bare. Columns only, never the
 * record: an ending that waited on the row lock re-reads the row as it now is, but a subquery in it
 * still reads the snapshot it began on, and an enqueue that recorded itself in between would be ended
 * over. Recording one moves `debounced_id` off the row's own id; so does a debounce applied in place,
 * and that row's ending costs the second statement for nothing.
 */
export const NO_NEXT_RUN = '(x_jobs.debounced_id is null or x_jobs.debounced_id = x_jobs.id)';

/** The next run recorded on `row`'s run and not started yet, as this statement's snapshot has it. */
const recordedOn = (row: string): string => `
         select 1 from x_job_steps s
          where s.run_id = ${row}.run_id and s.name = '${NEXT_RUN_STEP}' and s.attempts <= 0`;

/** Whether one is: asked of ONE row, so a scalar, which is always a seek of that run's steps. */
export const nextRunWaits = (row: string): string => `(${recordedOn(row)}) is not null`;

/**
 * The same question asked of EVERY ended run at once (`SQL_START_STRANDED`). As `exists` the planner
 * may answer it with one join; the scalar above is a seek per row whatever their number: 576 ms
 * against 88 over 100,000 runs, on a statement a claim pass waits for.
 */
export const nextRunWaitsOnAny = (row: string): string => `exists (${recordedOn(row)})`;

/** A cancel turned `row`'s run round, or met it undoing itself (`cancel-pg.ts`): it is on its way out. */
export const stopping = (row: string): string => `coalesce((
         select coalesce(u.output->>'cancelled', u.output->>'stopped') from x_job_steps u
          where u.run_id = ${row}.run_id and u.name = '${UNWINDING_STEP}'), 'false') = 'true'`;

/**
 * The request an enqueue binds as `$1`–`$12`, as the record `startNextRun` inserts a row from. Its run
 * id is its OWN id and never the one it names in `$6` (`EnqueueRequest.runId`).
 */
export const NEXT_REQUEST = `jsonb_build_object('id', $1::uuid, 'queue', $3::text, 'input', $4::jsonb,
           'runId', $1::uuid, 'maxAttempts', $7::int, 'runAt', $8::numeric::bigint,
           'traceparent', $10::text, 'enqueuedBy', $11::text,
           'expiresAt', $12::numeric::bigint)`;

/**
 * Two CTEs behind `ended`, a CTE of the rows this statement just ended (`returning *`): the recorded
 * request is TAKEN, and started as a row of its own under the ids it was sent with. One statement, so
 * no crash falls between the ending and the start.
 *
 * Taken by an upsert and not a `delete`, because `on conflict` meets the row as last committed and a
 * `delete` only what the snapshot holds: a request recorded while this statement waited on the row
 * lock is started all the same. `attempts` counts the taking — 0 or less recorded, 1 started — so a run
 * brought back by `x jobs retry` and ended again starts nothing twice. A run nothing waited on is
 * left an empty record, which no reader lists.
 *
 * A cancelled run starts one only when the cancel TURNED IT ROUND: what waited then was dropped with
 * it (`cancelUndo`), so what waits now was sent since. One cancelled outright keeps the edit that
 * waited on it, and `x jobs retry` revives both; if newer input of the key ran in between, that old
 * edit is dropped here (`fenced`), as a stale publish is.
 *
 * Nor is one started whose row exists: published again after an older worker ended the holder, it met
 * a free key and was inserted then (`driver-pg-stranded.ts`).
 *
 * No `on conflict` on the row: the one that held the key left the live index in this very statement.
 * Were it ever to meet another, the statement fails whole, the lease lapses, the ending is tried again.
 */
export const startNextRun = (ended: string): string => `next_run as (
  insert into x_job_steps (run_id, name, status, attempts)
  select e.run_id, '${NEXT_RUN_STEP}', 'cleared', 1 from ${ended} e
   where e.debounced_id is not null and e.debounced_id <> e.id
     and (e.state in ('done', 'dead', 'failed') or (e.state = 'cancelled' and ${stopping('e')}))
  on conflict (run_id, name) do update set attempts = greatest(x_job_steps.attempts, 0) + 1
  returning run_id, output as o, attempts
), started_next as (
  insert into x_jobs
    (id, name, queue, input, idempotency_key, run_id, max_attempts, state, run_at, tenant_id,
     traceparent, enqueued_by, expires_at, debounced_id)
  select (n.o->>'id')::uuid, e.name, n.o->>'queue', n.o->'input', e.idempotency_key,
         (n.o->>'runId')::uuid, (n.o->>'maxAttempts')::int,
         case when to_timestamp((n.o->>'runAt')::bigint / 1000.0) > now() then 'delayed'
              else 'ready' end,
         to_timestamp((n.o->>'runAt')::bigint / 1000.0), e.tenant_id, n.o->>'traceparent',
         n.o->>'enqueuedBy', to_timestamp((n.o->>'expiresAt')::bigint / 1000.0),
         coalesce(n.o->>'stamp', n.o->>'id')::uuid
    from next_run n join ${ended} e on e.run_id = n.run_id
   where n.attempts = 1 and n.o is not null
     and not exists (select 1 from x_jobs p where p.id = (n.o->>'id')::uuid)
     and (n.o->>'fenced' is null or not exists (
       select 1 from x_jobs l
        where l.name = e.name and coalesce(l.tenant_id, '') = coalesce(e.tenant_id, '')
          and l.idempotency_key = e.idempotency_key and l.id <> e.id
          and l.debounced_id > coalesce(n.o->>'stamp', n.o->>'id')::uuid))
  returning ${notifyJobReady('x_jobs')}::text as woke
)`;

/**
 * The claim's burial of a row an edit waits on, in a statement of its own (`SQL_CLAIM` names the row
 * and says why). The claim's two reasons are the fence, asked again of the row as it now stands: a
 * lease lapsed on the final attempt, or a start-by time passed with no body started. It writes what
 * the claim would have, counters included.
 *
 * $1 id, $2 the names dropped rather than dead-lettered, $3 the names whose hook is owed.
 */
export const SQL_BURY_NEXT = `
with ended as (
  update x_jobs
     set state = case when state <> 'running' or name = any($2::text[]) then 'failed'
                      else 'dead' end,
         last_error = case when state = 'running' then '${LEASE_LAPSED_FINAL_ATTEMPT}'
                           else '${JOB_EXPIRED}' end,
         last_error_stack = null, claimed_by = null, visible_at = null, updated_at = now(),
         settle_owed = name = any($3::text[])
   where id = $1::uuid
     and ((state = 'running' and visible_at <= now() and attempt >= max_attempts)
       or (state in ('ready', 'delayed') and attempt = 0 and expires_at <= now()))
  returning *
), ${startNextRun('ended')}, counted as (
  insert into x_job_counters (job, bucket_ms, bucket_start, dead, failed, duration_ms)
  select name, ${COUNTER_BUCKET_MS}, date_trunc('minute', now()),
         (state = 'dead')::int, (state = 'failed')::int, 0
    from ended
  on conflict (job, bucket_ms, bucket_start) do update
     set dead   = x_job_counters.dead + excluded.dead,
         failed = x_job_counters.failed + excluded.failed
)
select ${JOB_ROW_COLUMNS}, (select count(woke) from started_next)::int as woken from ended
`.trim();

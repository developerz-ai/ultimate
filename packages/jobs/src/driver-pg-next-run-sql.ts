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

type NextColumn =
  'id' | 'queue' | 'input' | 'maxAttempts' | 'runAt' | 'traceparent' | 'enqueuedBy' | 'expiresAt';

/**
 * A request, each column as SQL, as the record `startNextRun` inserts a row from. Its run id is its OWN
 * id and never the one it names (`EnqueueRequest.runId`).
 */
const nextRequest = (of: Readonly<Record<NextColumn, string>>): string =>
  `jsonb_build_object('id', ${of.id}, 'queue', ${of.queue}, 'input', ${of.input},
           'runId', ${of.id}, 'maxAttempts', ${of.maxAttempts}, 'runAt', ${of.runAt},
           'traceparent', ${of.traceparent}, 'enqueuedBy', ${of.enqueuedBy},
           'expiresAt', ${of.expiresAt})`;

/** The one an enqueue binds as `$1`–`$12`. */
export const NEXT_REQUEST = nextRequest({
  ...{ id: '$1::uuid', queue: '$3::text', input: '$4::jsonb', maxAttempts: '$7::int' },
  ...{ runAt: '$8::numeric::bigint', traceparent: '$10::text', enqueuedBy: '$11::text' },
  expiresAt: '$12::numeric::bigint',
});

/** One of a batch's `req`, as `undoing` has it: a batch carries no expiry (`assertEnqueueMany`). */
const BATCH_REQUEST = nextRequest({
  ...{ id: 'u.id', queue: 'u.queue', input: 'u.input', maxAttempts: 'u.max_attempts' },
  ...{ runAt: 'u.run_ms', traceparent: 'u.traceparent', enqueuedBy: 'u.enqueued_by' },
  expiresAt: 'null::bigint',
});

const LIVE = `('ready', 'delayed', 'running', 'suspended')`;

/**
 * `SQL_ENQUEUE_AFTER_CANCEL` for a batch under its sender's claim, as CTEs behind its `held` and its
 * `inserted`: each of `req` that met a run a cancel is undoing is recorded as that run's next one. By the
 * statement that inserts the rest, so the step that says all of them are sent can go with it. `behind`
 * answers one line a run: `attempts` 0 where the request of that `id` is recorded, below 0 where another
 * waited there first and the `id` is that one's.
 *
 * `met` looks a holder up by a scalar, always a seek of the key, and asks nothing where all were inserted.
 * It does not leave out those that were: joined to what was inserted, 1,000 new keys took 300 ms and not
 * 100. None of them has a holder by the time `undoing` has the lock, for one key has one live row.
 *
 * The runs are locked in one order whatever the batch's own is, or two batches behind the same runs wait
 * for each other, and Postgres ends one of them. A run that has ended by then is no holder either: its
 * request is in neither answer, and the driver sends it by itself, the key now free.
 */
export const RECORD_BEHIND = `met as (
  select q.*, (
      select j.id from x_jobs j
       where j.name = q.name and j.idempotency_key = q.idempotency_key
         and coalesce(j.tenant_id, '') = coalesce(q.tenant_id, '') and j.state in ${LIVE}
    ) as holder
    from req q
   where exists (select 1 from held)
     and (select count(*) from inserted) < (select count(*) from req)
     and not exists (select 1 from x_jobs published where published.id = q.id)
), undoing as (
  select m.*, j.run_id as holder_run, j.debounced_id
    from met m join x_jobs j on j.id = m.holder
   where j.state in ${LIVE} and ${stopping('j')}
   order by j.id
     for update of j
), behind as (
  insert into x_job_steps (run_id, name, status, output, attempts)
  select distinct on (u.holder_run) u.holder_run, '${NEXT_RUN_STEP}', 'cleared',
         ${BATCH_REQUEST}, 0
    from undoing u
   where u.debounced_id is distinct from u.id or exists (
     select 1 from x_job_steps w where w.run_id = u.holder_run and w.name = '${NEXT_RUN_STEP}')
   order by u.holder_run, u.ord
  on conflict (run_id, name) do update
     set output = case when x_job_steps.attempts > 0 then excluded.output
                       else x_job_steps.output end,
         attempts = case when x_job_steps.attempts > 0 then 0 else x_job_steps.attempts - 1 end
  returning run_id, (output->>'id')::uuid as id, attempts
), stamped as (
  update x_jobs j
     set debounced_id = case when greatest(u.debounced_id, u.id) = j.id then u.id
                             else greatest(u.debounced_id, u.id) end
    from undoing u join behind b on b.run_id = u.holder_run and b.id = u.id
   where j.id = u.holder
)`;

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

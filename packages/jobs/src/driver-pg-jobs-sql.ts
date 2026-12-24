// Every statement returning a WHOLE `x_jobs` row, and the one column list they share. They ask
// Postgres for epoch ms because `select *` left the decoding to the client's type map: one with
// none decodes `timestamptz` as TEXT, so `toJobRecord` read `Number('2026-01-01 00:00:00+00')`
// and `x jobs list` / `show` / `cancel` printed `NaN` for every timestamp.

import { NEXT_RUN_STEP } from './driver-enqueue';
import { JOBS_WAKE_CHANNEL } from './driver-pg-wake-sql';

/**
 * The `JobRow` shape as a projection. Asking Postgres for epoch ms is what makes the decoding
 * independent of the client's type map — never `select *`, whose correctness is the driver's
 * opinion about `timestamptz` rather than this statement's.
 */
export const JOB_ROW_COLUMNS = `id, name, queue, input, idempotency_key, run_id, attempt,
       max_attempts, state, tenant_id, last_error, last_error_stack, claimed_by, claims,
       traceparent, enqueued_by, progress,
       (extract(epoch from run_at)     * 1000)::bigint as run_at,
       (extract(epoch from visible_at) * 1000)::bigint as visible_at,
       (extract(epoch from created_at) * 1000)::bigint as created_at,
       (extract(epoch from updated_at) * 1000)::bigint as updated_at`;

/** `JOB_ROW_COLUMNS` by their output names — what a statement reading a derived table selects. */
const JOB_ROW_NAMES = `id, name, queue, input, idempotency_key, run_id, attempt, max_attempts,
       state, tenant_id, last_error, last_error_stack, claimed_by, claims, traceparent,
       enqueued_by, progress, run_at, visible_at, created_at, updated_at`;

export const SQL_JOB_GET = `
select ${JOB_ROW_COLUMNS}
  from x_jobs where id = $1
`.trim();

/**
 * The predicates a page shares, whichever way it reads. $1 queue, $2 name, $3 state, $5 id prefix,
 * $6 created from (ms), $7 created to (ms), $10 tenant. The prefix is compared, never `like`d: a
 * `_` or `%` in it is a character, as `startsWith` reads it in the memory driver.
 */
const LIST_MATCH = `($1::text is null or queue = $1)
   and ($2::text is null or name  = $2)
   and ($3::text is null or state = $3)
   and ($5::text is null or left(id::text, length($5::text)) = $5::text)
   and ($6::bigint is null or created_at >= to_timestamp($6::bigint / 1000.0))
   and ($7::bigint is null or created_at <  to_timestamp($7::bigint / 1000.0))
   and ($10::text is null or tenant_id = $10)`;

/**
 * One page, newest first, sought by KEYSET. `(created_at, id) < (cursor)` is a row comparison the
 * `x_jobs_created_idx` range answers directly; an offset would re-read every row before it and
 * shift under an insert.
 *
 * The cursor carries the last row's `createdAt` in epoch MS, and the column holds microseconds —
 * so the seek reads the cursor row's own `created_at` by id rather than trusting a rounded value,
 * which would skip or repeat its millisecond-mates. A cursor row deleted mid-walk falls back to
 * the millisecond after it: rows of that one millisecond may then repeat, and none is skipped.
 *
 * The order is QUALIFIED, `x_jobs.created_at`: a bare `created_at` names the epoch-ms OUTPUT column
 * `JOB_ROW_COLUMNS` projects, which no index serves — every page was a sequential scan and a sort of
 * the whole queue — and which rounds away the microseconds the keyset compares, so of two rows in
 * one millisecond the page could answer the later and the cursor then excluded the earlier for good
 * (`driver-pg-list-order.live.test.ts`, `statement-plans.live.test.ts`).
 *
 * `LIST_MATCH`'s parameters, plus $4 limit, $8 cursor createdAt (ms), $9 cursor id.
 */
export const SQL_JOB_LIST = `
select ${JOB_ROW_COLUMNS}
  from x_jobs
 where ${LIST_MATCH}
   and ($9::uuid is null or (created_at, id) < (
         coalesce(
           (select c.created_at from x_jobs c where c.id = $9::uuid),
           to_timestamp(($8::bigint + 1) / 1000.0)
         ),
         $9::uuid
       ))
 order by x_jobs.created_at desc, x_jobs.id desc
 limit $4
`.trim();

/**
 * The page BEFORE a cursor: the `limit` rows nearest it on the newer side — read oldest first so
 * `limit` keeps the nearest, then turned newest first like every page. The same parameters as
 * `SQL_JOB_LIST`, $8/$9 being the first row of the page the reader is leaving. A cursor row
 * deleted meanwhile falls back to its millisecond: a row of it may repeat, none is skipped. Both
 * orders read the column, never the epoch-ms output of its name (`SQL_JOB_LIST`): the inner one off
 * `x_jobs.created_at`, the outer off `seek_at`, the same instant carried out of the page unprojected.
 */
export const SQL_JOB_LIST_BEFORE = `
select ${JOB_ROW_NAMES} from (
  select ${JOB_ROW_COLUMNS}, x_jobs.created_at as seek_at
    from x_jobs
   where ${LIST_MATCH}
     and (created_at, id) > (
           coalesce(
             (select c.created_at from x_jobs c where c.id = $9::uuid),
             to_timestamp($8::bigint / 1000.0)
           ),
           $9::uuid
         )
   order by x_jobs.created_at asc, x_jobs.id asc
   limit $4
) page
 order by page.seek_at desc, page.id desc
`.trim();

/** Newest first off `x_jobs_ended_idx`: the column, qualified, for the reason `SQL_JOB_LIST` gives. */
export const SQL_JOB_DEAD_LETTERS = `
select ${JOB_ROW_COLUMNS}
  from x_jobs where state = 'dead' order by x_jobs.updated_at desc limit $1
`.trim();

/**
 * `run_at = now()` makes the requeued job due immediately; the attempt counter starts over, and
 * the old run's `onSettled` debt and `expires_at` go with it: a retry is new work an operator
 * asked for, never one the leader re-tells an old ending of or the claim buries as expired. Fenced
 * to FINISHED states and releasing the claim: requeueing a running row left `claimed_by` set with
 * state `ready`, and a second worker claimed it — the job ran twice. `REQUEUEABLE_STATES`
 * (`driver.ts`) is the same set; a row this matches nothing for was refused before it was sent,
 * or raced to live in between. `woke` announces the row in the statement that made it claimable
 * (`driver-pg-wake-sql.ts`): `x jobs retry` is a job starting now, not at an idle worker's poll.
 *
 * $2 is `fromStep`, or null — and the steps are dropped HERE, off the row this statement moved.
 * They were a statement of their own, sent first: a requeue that then matched nothing (the row
 * raced to live) had already deleted a running job's steps, and a crash between the two left a
 * dead letter with its steps gone and no retry queued.
 *
 * "From that step onward": the step `fromStep` names and every step that started AFTER it.
 * Deleting the named step alone left later steps replaying results computed from the old run.
 * Strictly after, plus the step itself: a step sharing the target's millisecond is not provably
 * later, and re-running an EARLIER step — the charge before the receipt — is the worse mistake.
 * Never the edit that waits on the run (`NEXT_RUN_STEP`): it is no step of it.
 */
export const SQL_JOB_REQUEUE = `
with requeued as (
  update x_jobs
     set state = 'ready', attempt = 0, run_at = now(), updated_at = now(),
         claimed_by = null, visible_at = null, settle_owed = false, settle_result = null, expires_at = null
   where id = $1 and state in ('dead', 'cancelled', 'done', 'failed')
     and not exists (
       select 1 from x_jobs l
        where l.name = x_jobs.name and coalesce(l.tenant_id, '') = coalesce(x_jobs.tenant_id, '')
          and l.idempotency_key = x_jobs.idempotency_key
          and l.state in ('ready', 'delayed', 'running', 'suspended'))
  returning ${JOB_ROW_COLUMNS},
            pg_notify('${JOBS_WAKE_CHANNEL}', queue)::text as woke
), dropped as (
  delete from x_job_steps s
   using requeued r
   where $2::text is not null
     and s.run_id = r.run_id and s.name <> '${NEXT_RUN_STEP}'
     and (s.name = $2::text
          or s.started_at > (select t.started_at from x_job_steps t
                              where t.run_id = r.run_id and t.name = $2::text))
)
select ${JOB_ROW_NAMES}, woke from requeued
`.trim();

/**
 * The LIVE row holding a requeued row's key, if any — `x_jobs_name_tenant_idempotency_live_idx`'s
 * predicate, read before the update so the answer is `X_JOB_DUPLICATE` rather than a raw 23505.
 */
export const SQL_JOB_LIVE_HOLDER = `
select id from x_jobs
 where name = $1 and coalesce(tenant_id, '') = coalesce($2, '') and idempotency_key = $3
   and id <> $4 and state in ('ready', 'delayed', 'running', 'suspended')
 limit 1
`.trim();

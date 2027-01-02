// The single enqueue's statements: the insert (`SQL_ENQUEUE`), its debounce twin
// (`SQL_ENQUEUE_REPLACE`, `onConflict: 'replace'`) and the backlog count a job declaring
// `maxPending` asks before either (`SQL_BACKLOG`). Split from `driver-pg-sql.ts`, which re-exports
// them, at that file's size ceiling.

import { NEXT_RUN_STEP } from './driver-enqueue';
import { NEXT_REQUEST, nextRunWaits, stopping } from './driver-pg-next-run-sql';
import { notifyJobReady } from './driver-pg-wake-sql';
import { UNWINDING_STEP } from './errors-saga';

/**
 * A sender's claim on its own row, and its lock: `SQL_STEP_PUT`'s fence, for what a batch adds
 * (`StepAlong`). `$at` is the sender's id, then its worker and its claim.
 */
export const senderHolds = (at: number): string => `
  select 1 from x_jobs
   where id = $${at}::uuid and state = 'running' and claimed_by = $${at + 1} and claims = $${at + 2}::int
     for share`;

const SENDER = `sender as (${senderHolds(13)}
), `;
const IF_HELD = `
     and exists (select 1 from sender)`;
/** One row with no id, where the claim is gone: nothing was written, and nothing else is answered. */
const goneArm = (columns: string): string => `
union all
select ${columns} where not exists (select 1 from sender)`;

/**
 * What a LIVE holder of the key does to the insert: nothing, or — debounce — take this request's
 * input, run time and expiry while it still waits. A running or suspended holder fails the `where`,
 * the statement returns no row, and the driver answers it as the dedupe it is. Two statements and
 * not one `do update ... where $flag`: a `do update` locks the holder even when its `where` is
 * false, and the plain dedupe is the hot path.
 *
 * FENCED by staged order: `debounced_id` is the id of the request whose input the row holds (its
 * own id until a replace lands), and only a NEWER request — a greater uuidV7, minted at stage or at
 * the direct enqueue — moves it. The outbox relay publishes a row again after a crash before its
 * mark, possibly after a newer row went out; unfenced, that repeat put the older input back.
 *
 * THE LAST INPUT WINS, WHOLE. A failed attempt's row waits out its backoff in these same two
 * states, and a run's memoised steps hang off its `run_id`: given only the new input, attempt 2
 * replayed what the OLD input's steps returned, wrote that, and was acked `done` — the edit lost,
 * no error anywhere. So a holder that was ever claimed goes on under a new run, whose id is this
 * request's own `id` and not the `run_id` it names (`EnqueueRequest.runId`), and counts its attempts
 * from 0: a new run on the same row, every step run for the input it now has.
 * What the old input completed is not undone and not repeated: its records stay under the old run
 * id until retention's orphan pass. `claims` decides and not `attempt`, which a drain or
 * `x jobs retry` leaves at 0 with steps on record; it is not reset, being the settles' fence.
 *
 * A holder UNWINDING its compensations is past replacing, as a running one is: a new run would
 * leave the refunds it owes unmade. The probe is a scalar subquery for `SQL_CLAIM`'s reason.
 */
const REPLACE = `do update
       set input = excluded.input, run_at = excluded.run_at, state = excluded.state,
           expires_at = excluded.expires_at, debounced_id = excluded.debounced_id,
           run_id = case when x_jobs.claims > 0 then excluded.id else x_jobs.run_id end,
           attempt = 0, last_error = null, last_error_stack = null, progress = null,
           updated_at = now()
     where x_jobs.state in ('ready', 'delayed')
       and coalesce(x_jobs.debounced_id, x_jobs.id) < excluded.debounced_id
       and (select 1 from x_job_steps s
             where s.run_id = x_jobs.run_id and s.name = '${UNWINDING_STEP}') is null`;

/**
 * The debounce of a job that compensates (`EnqueueRequest.compensates`). Only a holder never claimed
 * takes the input: one ever claimed is owed its ending, so its own columns stay and `RECORD_NEXT`
 * puts this request on its run. Recorded FIRST only while the holder waits, which is what lets every
 * ending see it (`startNextRun`); once there, a newer edit rewrites it while the run runs too.
 * `debounced_id` moves either way, so it is the one fence for both: the newest input this row holds
 * or is to be followed by.
 */
const kept = (column: string): string =>
  `${column} = case when x_jobs.claims > 0 then x_jobs.${column} else excluded.${column} end`;

const REPLACE_AFTER = `do update
       set ${kept('input')},
           ${kept('run_at')},
           ${kept('state')},
           ${kept('expires_at')},
           ${kept('updated_at')},
           debounced_id = excluded.debounced_id
     where (x_jobs.state in ('ready', 'delayed') or ${nextRunWaits('x_jobs')})
       and not ${stopping('x_jobs')}
       and coalesce(x_jobs.debounced_id, x_jobs.id) < excluded.debounced_id`;

/** This request, on the run it waits for: everything `startNextRun` needs to insert its row. */
const RECORD_NEXT = `, recorded as (
  insert into x_job_steps (run_id, name, status, output, attempts)
  select i.run_id, '${NEXT_RUN_STEP}', 'cleared',
         ${NEXT_REQUEST} || '{"fenced": true}', 0
    from inserted i
   where i.claims > 0
  on conflict (run_id, name) do update set output = excluded.output, attempts = 0
)`;

/**
 * An enqueue of a key whose holder a cancel turned round: the run is undoing its steps and ends
 * `cancelled`, so it no longer stands for the key and this request is no duplicate of it. Recorded as
 * its next run whatever the policy and the holder's state, and answered under its OWN ids — the row
 * they name exists once the undo has ended (`startNextRun`).
 *
 * One already waiting there is met as a waiting row is: a plain enqueue leaves it and answers its
 * ids, a debounce (`$6`) gives it this input and keeps the ids its sender holds. The policy
 * `'error'` is the driver's to raise, from an answer that is not this request's own.
 *
 * `held` locks the row first, so this and an ending take turns: before it, the ending re-reads the
 * moved `debounced_id` and takes the record; after it, no live row is held here and the driver
 * enqueues again, the key now free. `debounced_id` never lands on the row's OWN id, which reads as
 * nothing recorded (`NO_NEXT_RUN`), and never moves back but for that. A publish repeated after its
 * record was dropped (`held` still carries its id) records nothing: the cancel that dropped it stands.
 *
 * `published`: the job this request already made, answered as `SQL_ENQUEUE` would have. The driver
 * looked before it came here and found none, but a second relay publishing the same row can make it in
 * between, and a cancel turn that very run round. Recorded all the same, the request could never start
 * (its row exists), and an edit met behind it was answered and lost. A debounce that a newer one
 * overtook in that same gap records nothing either, as `newer` answers it when nothing raced.
 *
 * `met`: whether one was waiting already, this very request included — a publish whose answer was
 * lost. Kept in `attempts`, below 0 for each request that met it: the upsert alone sees it.
 *
 * $1–$12 as `SQL_ENQUEUE_REPLACE`, but $6: whether this is a debounce, in the place of the run id the
 * request names, which nothing here may run under. Answers no row when no such holder lives.
 */
const afterCancelSql = (fenced: boolean): string =>
  `
with ${fenced ? SENDER : ''}held as (
  select j.id, j.run_id, j.debounced_id
    from x_jobs j
   where j.name = $2::text and coalesce(j.tenant_id, '') = coalesce($9::text, '')
     and j.idempotency_key = $5::text
     and j.state in ('ready', 'delayed', 'running', 'suspended') and ${stopping('j')}
     for update of j
), published as (
  select p.id, p.run_id from x_jobs p where p.id = $1::uuid
), recorded as (
  insert into x_job_steps (run_id, name, status, output, attempts)
  select h.run_id, '${NEXT_RUN_STEP}', 'cleared',
         ${NEXT_REQUEST}
           || case when $6::boolean then '{"fenced": true}'::jsonb else '{}'::jsonb end, 0
    from held h
   where not exists (select 1 from published)${fenced ? IF_HELD : ''}
     and not ($6::boolean and coalesce(h.debounced_id > $1::uuid, false))
     and (h.debounced_id is distinct from $1::uuid or exists (
       select 1 from x_job_steps w where w.run_id = h.run_id and w.name = '${NEXT_RUN_STEP}'))
  on conflict (run_id, name) do update
     set output = case
           when x_job_steps.attempts > 0 then excluded.output
           when $6::boolean then excluded.output || jsonb_build_object(
             'id', x_job_steps.output->'id', 'runId', x_job_steps.output->'runId',
             'stamp', excluded.output->'id')
           else x_job_steps.output end,
         attempts = case when x_job_steps.attempts > 0 then 0 else x_job_steps.attempts - 1 end
  returning run_id, output, attempts
), stamped as (
  update x_jobs j
     set debounced_id = case
           when greatest(h.debounced_id, $1::uuid) = j.id then $1::uuid
           else greatest(h.debounced_id, $1::uuid) end
    from held h join recorded r on r.run_id = h.run_id
   where j.id = h.id and $1::text in (r.output->>'id', r.output->>'stamp')
)
select coalesce(r.output->>'id', p.id::text, h.id::text) as id,
       coalesce(r.output->>'runId', p.run_id::text, h.run_id::text) as run_id,
       coalesce(r.attempts < 0, true) as met
  from held h left join recorded r on r.run_id = h.run_id left join published p on true${
    fenced ? ` where exists (select 1 from sender)${goneArm('null, null, null')}` : ''
  }
`.trim();

export const SQL_ENQUEUE_AFTER_CANCEL = afterCancelSql(false);
/** The same for a batch's sender, its claim `$13`–`$15`. */
export const SQL_ENQUEUE_AFTER_CANCEL_HELD = afterCancelSql(true);

/** `plain`: a live holder wins. `replace`: a debounce. `after`: a debounce of a job that compensates. */
type Arm = 'plain' | 'replace' | 'after';

const ON_CONFLICT: Readonly<Record<Arm, string>> = {
  plain: 'do nothing',
  replace: REPLACE,
  after: REPLACE_AFTER,
};

/**
 * The replace's second fence: a row under the key — live OR finished — already holding this
 * request's input or a newer one. A replace that landed on a holder which has since run leaves no
 * row of its own id, so the `not exists` on `$1` cannot see it; this does, off
 * `x_jobs_debounced_idx`, which holds only the rows a debounce wrote. Such a request inserts
 * nothing and is answered with that row, deduped — a stale run is never made. Two rows share a
 * `debounced_id` where one was recorded as the other's next run: the later id is the one that runs it.
 */
const NEWER = `
newer as (
  select n.id, n.run_id
    from x_jobs n
   where n.name = $2::text and coalesce(n.tenant_id, '') = coalesce($9::text, '')
     and n.idempotency_key = $5::text and n.debounced_id >= $1::uuid
   order by n.debounced_id desc, n.id desc
   limit 1
), `;

/** The insert's half of the fence: nothing is written while `newer` holds a row. */
const NOT_NEWER = `
     and not exists (select 1 from newer)`;

/** The answer when `newer` held a row: that row, deduped, and no wake — nothing became due. */
const NEWER_ARM = `
union all
select n.id, n.run_id, true as replaced, null::text as woke
  from newer n`;

/**
 * The insert, and its wake: `woke` is the notification's own column, evaluated once per returned
 * row and absent when the conflict fired. `driver-pg-wake-sql.ts` says when it stays silent.
 *
 * `where not exists` is the outbox's half. A staged row is published under ITS OWN id
 * (`EnqueueRequest.id`), so a publish repeated after a crash meets the job the first one made —
 * in any state — and inserts nothing; the partial index below collapses a repeat only while that
 * job is still live. A select over `values`, so each parameter carries its cast.
 *
 * `$8::numeric::bigint`, never `$8::bigint`: a fractional epoch ms — `now + Math.random() * 1000`
 * — binds as text `1767225660000.5` on some clients, which no `bigint` reads (`22P02`). Through
 * `numeric` it is rounded to the ms, the instant `SQL_ENQUEUE_MANY` stores for the same request.
 * `$12` is `expiresAt` the same way, and null stays null (`to_timestamp(null)`).
 *
 * `replaced`: the row returned is not the one this statement minted (`$1`), so the replace arm
 * moved a holder — or `newer` answered — and it is answered `deduped`, under that row's ids.
 */
const enqueueSql = (arm: Arm, fenced = false, replace = arm !== 'plain'): string =>
  `
with ${fenced ? SENDER : ''}${replace ? NEWER : ''}inserted as (
  insert into x_jobs
    (id, name, queue, input, idempotency_key, run_id, max_attempts, state, run_at, tenant_id,
     traceparent, enqueued_by, expires_at, debounced_id)
  select $1::uuid, $2::text, $3::text, $4::jsonb, $5::text, $6::uuid, $7::int,
         case when to_timestamp($8::numeric::bigint / 1000.0) > now() then 'delayed' else 'ready' end,
         to_timestamp($8::numeric::bigint / 1000.0), $9::text, $10::text, $11::text,
         to_timestamp($12::numeric::bigint / 1000.0), ${replace ? '$1::uuid' : 'null::uuid'}
   where not exists (select 1 from x_jobs published where published.id = $1::uuid)${replace ? NOT_NEWER : ''}${fenced ? IF_HELD : ''}
  on conflict (name, (coalesce(tenant_id, '')), idempotency_key)
    where state in ('ready', 'delayed', 'running', 'suspended')
    ${ON_CONFLICT[arm]}
  returning id, run_id, queue, run_at, claims
)${arm === 'after' ? RECORD_NEXT : ''}
select i.id, i.run_id, i.id <> $1::uuid as replaced,${notifyJobReady('i')}::text as woke
  from inserted i${replace ? NEWER_ARM : ''}${fenced ? goneArm('null, null, null, null') : ''}
`.trim();

export const SQL_ENQUEUE = enqueueSql('plain');

/** One request of a batch, sent again by itself: under its sender's claim, `$13`–`$15`, as the batch was. */
export const SQL_ENQUEUE_HELD = enqueueSql('plain', true);

export const SQL_ENQUEUE_REPLACE = enqueueSql('replace');

export const SQL_ENQUEUE_AFTER = enqueueSql('after');

/**
 * How many rows wait on `$1` — `ready` or `delayed`, the backlog `maxPending` caps — counted no
 * further than `$2`, so a drowning queue costs the count its cap and never a pass over the whole
 * backlog. `x_jobs_depth_idx` (`queue, state, run_at`) serves it as two ranges.
 */
export const SQL_BACKLOG = `
select count(*)::int as n
  from (select 1 from x_jobs
         where queue = $1 and state in ('ready', 'delayed')
         limit $2::int) waiting
`.trim();

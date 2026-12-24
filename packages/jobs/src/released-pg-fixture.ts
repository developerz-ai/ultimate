// The statements a 33.1.4 worker claims and ends a run with on Postgres, as that release sent them:
// generated from the tag `v33.1.4`, never edited. In a roll they run beside this build's on one table.

export const OLD_SQL_ACK = `
update x_jobs
   set state = 'done', visible_at = null, claimed_by = null, updated_at = now(),
       settle_owed = $4::boolean, settle_result = case when $4::boolean then $5::text end
 where id = $1 and state = 'running' and claimed_by = $2 and claims = $3::int
returning name
`;

export const OLD_SQL_NACK = `
update x_jobs
   set state      = $2,
       attempt    = case when $3::boolean then attempt else greatest(attempt - 1, 0) end,
       run_at     = now() + ($4::bigint * interval '1 millisecond'),
       visible_at = null,
       claimed_by = null,
       last_error = coalesce($5::text, last_error),
       last_error_stack = case when $5::text is null then last_error_stack else $7::text end,
       updated_at = now(),
       settle_owed = $9::boolean and $2::text in ('dead', 'failed'),
       settle_result = null
 where id = $1 and state = 'running' and claimed_by = $6 and claims = $8::int
returning name
`;

export const OLD_SQL_CANCEL = `
update x_jobs
   set state = 'cancelled', visible_at = null, claimed_by = null,
       last_error = coalesce($2, last_error), updated_at = now()
 where id = $1 and state in ('ready', 'delayed', 'running', 'suspended')
returning id, name, queue, input, idempotency_key, run_id, attempt,
       max_attempts, state, tenant_id, last_error, last_error_stack, claimed_by, claims,
       traceparent, enqueued_by, progress,
       (extract(epoch from run_at)     * 1000)::bigint as run_at,
       (extract(epoch from visible_at) * 1000)::bigint as visible_at,
       (extract(epoch from created_at) * 1000)::bigint as created_at,
       (extract(epoch from updated_at) * 1000)::bigint as updated_at
`;

export const OLD_SQL_CLAIM = `
with open as (
  select distinct q.queue
    from unnest($1::text[]) as q(queue)
   where not exists (
     select 1 from x_job_pauses p where p.kind = 'queue' and p.name = q.queue
   )
), picked as (
  select id, exhausted, expired
    from (
      select due.id, due.run_at, due.expired as exhausted, due.expired
        from open
       cross join lateral (
         select id, run_at,
                coalesce(state <> 'suspended' and attempt = 0 and expires_at <= now(), false)
                  as expired
           from x_jobs
          where queue = open.queue
            and state in ('ready', 'delayed', 'suspended')
            and run_at <= now()
          order by run_at
          limit $2
            for update skip locked
       ) due
      union all
      select lapsed.id, lapsed.run_at, lapsed.exhausted, false as expired
        from open
       cross join lateral (
         select id, run_at, attempt >= max_attempts as exhausted
           from x_jobs
          where queue = open.queue
            and state = 'running' and visible_at <= now()
            and run_at <= now()
          order by run_at
          limit $2
            for update skip locked
       ) lapsed
    ) candidates
   order by run_at
   limit $2
), taken as (
  update x_jobs j
     set state            = case when not p.exhausted then 'running'
                                 when p.expired then 'failed'
                                 when j.name = any($5::text[]) then 'failed' else 'dead' end,
         attempt          = j.attempt + (not p.exhausted)::int,
         claims           = j.claims + (not p.exhausted)::int,
         claimed_by       = case when p.exhausted then null else $3 end,
         visible_at       = case when p.exhausted then null
                                 else now() + ($4::bigint * interval '1 millisecond') end,
         last_error       = case when p.expired then 'expired'
                                 when p.exhausted then 'the lease lapsed on the final attempt: the worker holding this job stopped renewing it and never settled it, and no attempts remain'
                                 else j.last_error end,
         last_error_stack = case when p.exhausted then null else j.last_error_stack end,
         settle_owed      = p.exhausted and j.name = any($6::text[]),
         updated_at       = now()
    from picked p
   where j.id = p.id
  returning j.id, j.name, j.queue, j.input, j.idempotency_key, j.run_id, j.attempt,
          j.max_attempts, j.state, j.tenant_id, j.last_error, j.claimed_by, j.claims,
          j.traceparent, j.enqueued_by,
          (extract(epoch from j.run_at)     * 1000)::bigint as run_at,
          (extract(epoch from j.visible_at) * 1000)::bigint as visible_at,
          (extract(epoch from j.created_at) * 1000)::bigint as created_at,
          (extract(epoch from j.updated_at) * 1000)::bigint as updated_at
), counted as (
  insert into x_job_counters (job, bucket_ms, bucket_start, dead, failed, duration_ms)
  select name, 60000, date_trunc('minute', now()),
         (count(*) filter (where state = 'dead'))::int,
         (count(*) filter (where state = 'failed'))::int, 0
    from taken
   where state <> 'running'
   group by name
  on conflict (job, bucket_ms, bucket_start) do update
     set dead   = x_job_counters.dead + excluded.dead,
         failed = x_job_counters.failed + excluded.failed
)
select id, name, queue, input, idempotency_key, run_id, attempt, max_attempts,
       state, tenant_id, last_error, claimed_by, claims, traceparent, enqueued_by, run_at,
       visible_at, created_at, updated_at, st.steps
  from taken t
  left join lateral (
    select json_agg(json_build_object('run_id', s.run_id, 'name', s.name, 'status', s.status, 'output', s.output,
           'attempts', s.attempts, 'error', s.error, 'event', s.event,
           'correlation_key', s.correlation_key,
           'started_at',   (extract(epoch from s.started_at)   * 1000)::bigint,
           'completed_at', (extract(epoch from s.completed_at) * 1000)::bigint,
           'wake_at',      (extract(epoch from s.wake_at)      * 1000)::bigint) order by s.started_at) as steps
      from x_job_steps s
     where s.run_id = t.run_id and t.state = 'running'
  ) st on true
`;

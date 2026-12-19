// The Postgres webhook delivery ledger: its two tables and every statement `postgresWebhookLedger()`
// runs. `x_webhook_attempts` is one row per outbound attempt, `x_webhook_endpoints` one row per
// endpoint holding the CONSECUTIVE failure count and the disable verdict — a counter, never a scan,
// so an attempts table the app prunes never answers a smaller count.
//
// An endpoint is `(tenant, endpoint_id)`, the tenant the job queue scopes its row by (empty for
// none): two orgs may number endpoints alike, and one org's dead receiver must never disable
// another's.
//
// `SQL_WEBHOOK_LEDGER_TABLES` follows `SQL_JOBS_TABLE`'s split rules (no semicolons or apostrophes
// in its comments) so it can be spliced into that ONE install point.

export const SQL_WEBHOOK_LEDGER_TABLES = `
create table if not exists x_webhook_attempts (
  id           bigint generated always as identity primary key,
  webhook      text not null,
  tenant       text not null default '',
  endpoint_id  text not null,
  event_id     text not null,
  topic        text not null,
  attempt      integer not null,
  ok           boolean not null,
  status       integer,
  at_ms        double precision not null,
  duration_ms  double precision not null,
  error        text,
  recorded_at  timestamptz not null default now()
);
create index if not exists x_webhook_attempts_endpoint_idx
  on x_webhook_attempts (tenant, endpoint_id, id);
create index if not exists x_webhook_attempts_recorded_idx on x_webhook_attempts (recorded_at);
create table if not exists x_webhook_endpoints (
  tenant                text not null default '',
  endpoint_id           text not null,
  consecutive_failures  integer not null default 0,
  disabled_reason       text,
  disabled_at           timestamptz,
  updated_at            timestamptz not null default now(),
  primary key (tenant, endpoint_id)
);
`.trim();

/**
 * The attempt row and the endpoint count in ONE statement, answering the count it wrote: the
 * upsert serialises concurrent attempts of one endpoint on its row, so two failures count two.
 * `$1` webhook `$2` endpoint `$3` event `$4` topic `$5` attempt `$6` ok `$7` status `$8` at_ms
 * `$9` duration_ms `$10` error `$11` tenant.
 */
export const SQL_WEBHOOK_RECORD = `
with logged as (
  insert into x_webhook_attempts
    (webhook, endpoint_id, event_id, topic, attempt, ok, status, at_ms, duration_ms, error, tenant)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
)
insert into x_webhook_endpoints as e (tenant, endpoint_id, consecutive_failures)
values ($11, $2, case when $6::boolean then 0 else 1 end)
on conflict (tenant, endpoint_id) do update
   set consecutive_failures = case when $6::boolean then 0 else e.consecutive_failures + 1 end,
       updated_at = now()
returning consecutive_failures
`.trim();

/** Idempotent: the FIRST reason and instant stay. `$1` endpoint, `$2` reason, `$3` tenant. */
export const SQL_WEBHOOK_DISABLE = `
insert into x_webhook_endpoints as e (tenant, endpoint_id, disabled_reason, disabled_at)
values ($3, $1, $2, now())
on conflict (tenant, endpoint_id) do update
   set disabled_reason = coalesce(e.disabled_reason, excluded.disabled_reason),
       disabled_at = coalesce(e.disabled_at, excluded.disabled_at),
       updated_at = now()
`.trim();

/**
 * The mechanism's disable, decided against the count in the same statement: only while the row's
 * consecutive count still meets `$3` (`disableAfter`). An app's `enable` between the attempt's
 * record and this write zeroed the count, so the stale verdict updates nothing. No row is no
 * count: nothing to disable on. First reason and instant stay. `$1` endpoint, `$2` reason,
 * `$3` the threshold, `$4` tenant.
 */
export const SQL_WEBHOOK_DISABLE_AT_LEAST = `
update x_webhook_endpoints
   set disabled_reason = coalesce(disabled_reason, $2),
       disabled_at = coalesce(disabled_at, now()),
       updated_at = now()
 where tenant = $4
   and endpoint_id = $1
   and consecutive_failures >= $3
`.trim();

/** `$1` endpoint, `$2` tenant. No row is an endpoint never disabled. */
export const SQL_WEBHOOK_IS_DISABLED = `
select disabled_at is not null as disabled
  from x_webhook_endpoints
 where tenant = $2
   and endpoint_id = $1
`.trim();

/**
 * The app re-enabling an endpoint it repaired: verdict and count both cleared. `$1` endpoint,
 * `$2` tenant.
 */
export const SQL_WEBHOOK_ENABLE = `
update x_webhook_endpoints
   set disabled_reason = null, disabled_at = null, consecutive_failures = 0, updated_at = now()
 where tenant = $2
   and endpoint_id = $1
`.trim();

/**
 * One bounded batch of attempts older than `$1` ms, by the database clock. Bounded so a first
 * prune of a year of rows is many short statements, never one long lock. `$2` the batch. The
 * batch is handed to the delete as an id array, never joined: a join of a batch an eighth of the
 * table plans as a hash join over a sequential scan of every attempt (`statement-plans.live.test.ts`).
 */
/**
 * The instant one `prune` deletes up to, read once by the database clock: recomputed per batch, a
 * window that new attempts age into keeps a `prune(0)` going for as long as attempts arrive.
 */
export const SQL_WEBHOOK_PRUNE_CUTOFF = `
select (now() - make_interval(secs => $1::double precision / 1000))::text as cutoff
`.trim();

/**
 * One batch older than the cutoff. `skip locked`: a second pruner takes the NEXT batch rather than
 * the same one, which would delete nothing and read as "done" with old attempts left.
 */
export const SQL_WEBHOOK_PRUNE = `
with doomed as (
  select id
    from x_webhook_attempts
   where recorded_at < $1::timestamptz
   order by recorded_at
   limit $2
     for update skip locked
)
delete from x_webhook_attempts
 where id = any(array(select id from doomed))
returning id
`.trim();

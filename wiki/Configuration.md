# Configuration

One file: `app.config.ts` at the repo root. There is no per-environment config directory, no `config/production.ts`, no `.env.local` cascade. Environment differences are **env vars**, validated once at boot.

`As of 2026-08-22`. Stable API — semver from here ([Upgrading](Upgrading)). Field names are covered by semver: renaming or removing one needs a major, and the entry in [Upgrading](Upgrading) names the edit. **There is no codemod** — `x upgrade` is a `PLANNED_COMMANDS` entry ([`packages/cli/src/cmd-planned.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/cli/src/cmd-planned.ts)), so every migration below is a hand edit.

```ts
import type { EnvSchema } from '@ultimat3/core';
import { defineConfig, defineEnv } from '@ultimat3/core';

// Module scope, in `app.config.ts` itself: the file is imported at boot, so the env gate runs
// before any listener binds. There is no separate `env.ts` — one config file means one. The
// declaration is the `envSchema` export, the one form `x env`, `x secrets` and `x deploy` read.
export const envSchema = {
  APP_URL: { type: 'url' },
  DATABASE_URL: { type: 'url' },
  SESSION_SECRET: { type: 'string', secret: true },
} satisfies EnvSchema;
export const env = defineEnv(envSchema);

export const config = defineConfig({
  name: 'postly',
  // No connection string and no pool size: both are env (`DATABASE_URL`, `DATABASE_POOL_MAX`),
  // read where the client is built, so the same image deploys to every environment.
  database: { ssl: true },
  // The tiers ARE the selection: naming `redis` is what builds the shared rung, and it reads
  // `REDIS_URL` — there is no second `driver` field to agree with, and no env key to name.
  cache: { tiers: ['request-memo', 'lru', 'redis'] },
  jobs: { queues: ['default'], concurrency: 8 },
  pwa: { enabled: true, offline: { fallback: '/offline' } },
});
```

**This example compiles.** It did not until 2026-08-22 — it passed `database: { urlEnv, poolSize }`, two keys deleted from `DatabaseConfig`, so the first thing an agent copied off this page was `TS2353`. Every table below is now derived from the interfaces in [`packages/core/src/config.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/core/src/config.ts) rather than curated beside them.

Everything derivable from code is **not** in this file — routes, actions, policies, jobs, tags all live in the generated `x.manifest.json`. Inspect the resolved config with `x config show --json`.

`AppConfigInput` ([`packages/core/src/config.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/core/src/config.ts)) carries exactly these keys as of 2026-12: `name`, `theme`, `auth`, `pwa`, `roles`, `database`, `cache`, `jobs`, `realtime`, `notify`, `admin`, `ai`, `drain`, `health`, `site`, `seo`, `navigation`, `islands`, `mail`, `clientErrors`, `assets`, `failureCapture`, `time`, `outbound`. A block with no key here (`http`, `budgets`, `storage`, `otel`) is not an `app.config.ts` field.

**The shape is closed**, `As of 25.0.0`: a key `defineConfig` does not declare — at any depth, in `app.config.ts` or any `config/*.ts` overlay — is refused at boot with `X_CONFIG_INVALID`, naming the full path and the nearest real key (`drian is not an app.config.ts key — did you mean drain?`, fix `rename drian to drain in app.config.ts`). Before 25.0.0 `section()` copied an unknown key through and nothing read it, so a typo or a JS config that skipped the compiler was a switch with no wire. A key an earlier major **deleted** gets its own refusal first, naming the major, the replacement, and the section of its major's [Upgrading](Upgrading) page that walks the hop (`REMOVED_CONFIG_KEYS` in [`packages/core/src/config-removed.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/core/src/config-removed.ts)). The known keys are the defaults' own plus `SECTION_KEYS` in [`packages/core/src/config-keys.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/core/src/config-keys.ts) — the members with no default (`pwa.id`, `pwa.shortcuts[]`, `pwa.colors`, `mail.retainMime`, `navigation`), each row checked against its interface by `tsc`. The only positions whose keys an app chooses are `OPEN_CONFIG_PATHS`: the locale-keyed manifest texts (`pwa.description`, a shortcut's `name`/`shortName`/`description`, a screenshot's `src`/`label`). A key written as `undefined` is a layer not saying, and is never refused.

## Top level

| field | type | default | notes |
|---|---|---|---|
| `name` | `string` | required | `^[a-z][a-z0-9-]{1,63}$`. Names the dev DB, the image, the queue prefix |
| ~~`locales`~~ · ~~`defaultLocale`~~ | — | — | **Deleted in 25.0.0** — a second declaration of the app's locales. The one source is `defineCatalogs({ default: 'en', locales: { en, es } })` from `@ultimat3/i18n`: the keys are the locales, `default` the fallback. A config still writing either is refused at boot, `X_CONFIG_INVALID` naming the key and the replacement |
| ~~`defaultTimeZone`~~ | — | — | **Deleted in 25.0.0** — read by nothing but its own validator, and an ambient zone is what the framework forbids. Pass the zone at the call: `formatDate(at, { locale, zone })`, `task({ tz })`, the actor's `tz` (`userActor({ id, locale, tz })`). Refused at boot like the two above |
| ~~`defaultCurrency`~~ | — | — | **Deleted in 25.0.0** — read by nothing; every `Money` carries its own `currency`. An app that wants a default declares its own constant. Refused at boot like the three above |
| `theme.defaultMode` | `'light' \| 'dark' \| 'system'` | `'system'` | what a visitor with no stored choice gets. The boot inlines the no-flash theme script into every document with this as its fallback and admits it to the CSP — `As of 20.2.0`; before that the key was read by nothing. ~~`theme.tokens`~~ was **deleted in 25.0.0** (read by nothing; the theme is `export const brand = defineTheme(…)` from `@ultimat3/ui` in `apps/web/shared/theme.ts`) and is refused at boot |
| `roles` | `Role[]` | every `ROLE` | which runtime roles this app runs. A process started with a `ROLE` outside the list refuses to boot (`X_CONFIG_INVALID`, `meta.key: 'roles'`); `ROLE=migrate` is exempt, so `x db migrate` runs whatever the list says. Unset, every role may start. Empty is `X_CONFIG_INVALID`. `As of 2026-11` (before, the list was validated and read by nothing) — `packages/cli/src/serve-env.ts` |

There is no `url` field. The canonical origin is an env key the app reads at its point of use (`APP_URL`), so the same image deploys to every environment.

## `database`

`DatabaseConfig` is **four fields**, deliberately — the connection itself is env, not config.

| field | type | default | notes |
|---|---|---|---|
| `database.driver` | `'postgres'` | `'postgres'` | one driver; `postgresDriver()` from `@ultimat3/entity` is its only implementation |
| `database.ssl` | `boolean` | `false` | `true` on managed Postgres: the pool the boot opens (every serving role, `x dev`, the migrate step, `x db status`/`recount`/`diagnostics`) adds `sslmode=require` to `DATABASE_URL` and its replica's URL, so a server with no TLS is refused. Added only where no mode is stated: a URL's own `sslmode` (or `ssl`) and a set `PGSSLMODE` always win, in either direction; an empty `sslmode=` states nothing, and the names match case-insensitively (`As of 2026-11-19`) (`withRequiredTls`, `packages/cli/src/runtime-database-ssl.ts`). The same rule reaches every other pool, `As of 2026-11-19`: the replicator's `DATABASE_URL` and `REPLICATION_URL` sessions, `x doctor`'s database probes, `x db branch` and `x deploy verify`'s queue read (`withAppTls`). The embedded database has no wire and ignores it. `As of 2026-11`; before, the key was read by nothing |
| `database.rowSecurity` | `boolean` | `false` | every `tenant:` table carries a forced row-security policy (`x db gen`), and a serving role Postgres exempts from it is refused at boot (`X_DB_ROW_SECURITY_BYPASSED`) |
| `database.slowStatementMs` | whole ms ≥ 0 | unset: 500 | `As of 31.17.0`. A statement at or over it writes one `db.statement.slow` warn line in **production** — the normalised shape (never a bound value), duration, rows, the request/job id; one line per shape per 10 s, the rest counted as `suppressed`. `0` is off; `NaN`, a negative or a fraction is `X_CONFIG_INVALID` at boot. Outside production the line is off whatever the key says: a test suite's deliberately slow statements are not an incident |
| ~~`database.urlEnv`~~ | — | — | **Deleted 2026-08.** Refused at boot since 25.0.0 (`X_CONFIG_INVALID`, naming the replacement). `@ultimat3/db`'s `client.ts` reads `process.env['DATABASE_URL']` as a hardcoded literal, so a different key here could never be honoured. Migration: delete the key; the connection string is `DATABASE_URL` |
| ~~`database.poolSize`~~ | — | — | **Deleted 2026-08.** Refused at boot since 25.0.0 (`X_CONFIG_INVALID`, naming the replacement). A second, non-functioning spelling of `DATABASE_POOL_MAX`, which `baseClient()` layers over the role profile and which works. Migration: delete the key; set `DATABASE_POOL_MAX`. The sizing rule: the pool is per CONTAINER (`As of 2026-11`: split across its processes, never multiplied — [Processes per container](Deployment#processes-per-container)), so keep `replicas × poolMax`, plus one LISTEN session per worker process, under Postgres `max_connections`; `x doctor` prints both per role |
| ~~`database.schema`~~ | — | — | **Deleted 2026-08.** Refused at boot since 25.0.0 (`X_CONFIG_INVALID`, naming the replacement). Nothing emits `SET search_path`. Migration: delete the key; there is no replacement, and `entity()` tables live in `public` |

Wiring the three instead would have needed a tier-0 → tier-1 read the tier table forbids. Deleting is axiom 3 applied to configuration: a value that produces neither a build error nor a runtime effect is worse than no field, because an SRE sets `poolSize: 3`, redeploys, and nothing changes.

### Read replicas

`As of 2026-12`. **One switch for requests.** With `DATABASE_REPLICA_URL` set, the boot opens the scope around every HTTP request. A job, a task or a script of your own opens it itself.

| Part | What it is | Without it |
|---|---|---|
| 1. the pool | `DATABASE_REPLICA_URL` names a read-only standby. `defaultClient()` reads it once and builds a primary + replica client; the replica inherits the role's pool profile and `DATABASE_POOL_MAX`, so a fleet sized against `max_connections` sizes against **two** servers | one pool, statement for statement what it always was |
| 2. the scope | `withReplicaReads(fn)` from `@ultimat3/db` — inside it, a statement that is provably a plain read may be answered by the standby. Every request a booted app serves is inside one ([`runtime-replica.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/cli/src/runtime-replica.ts)) | the read is the primary's |

```ts
import { db, sql, withReplicaReads } from '@ultimat3/db';

declare const id: string;

await withReplicaReads(async () => {
  await db().query(sql`select id from posts limit 20`); // -> replica
  await db().execute(sql`insert into posts (id) values (${id})`);
  await db().query(sql`select id from posts limit 20`); // -> primary, for the rest of the scope
});
```

| Rule | Detail |
|---|---|
| read-your-writes | one write anywhere in the scope, at any depth, across any `await`, and every later read in it is the **primary's** for the rest of the scope. The flag is a mutable value on the async context, not a per-statement computation, which is what lets a write ten frames down be seen by the read after it |
| a transaction | always the primary. `reserve()` is delegated there, so `BEGIN`, the body and `COMMIT` are one connection on one server — a `BEGIN` that landed on a standby is not a transaction, it is `25006` on the first write inside it. A `readOnly: true` transaction leaves the scope unmarked |
| what is eligible | `select` / `table` / `values` / a read-only `with`, minus locking reads, `select … into` and the functions a standby answers instead of refusing. **Everything the classifier cannot vouch for is the primary's**, including `begin` and `set` |
| a replica that fails | the statement is re-run on the primary — exactly-once, because only plain reads are sent there and a `25006` refusal never executed. **Three consecutive failures park it for 10 seconds**, so an outage costs 3 doubled reads rather than every read |
| a visitor who leaves mid-read | cancelled on the replica, never run again on the primary, never counted against the replica (`As of 2026-12`) |
| an answer kept past the request | a cached query or an `isr` page on a tag is filled from the primary, one read per miss: [Queries](Queries-And-Live-Queries#a-cached-query-inside-a-transaction-or-behind-a-read-replica) |
| observability | `client.stats` (`replica`, `primary`, `fallbacks`, `parked`) and a `db.replica_fallback` warning per fallback |

**The URL must name a read-only standby.** The server's own `25006` is the safety net under a classifier that cannot be complete; pointed at a writable node, a misroute becomes a write on the wrong server, silently.


## `auth`

`AuthConfig` on `app.config.ts` is **one field**. Authorization is **not** here — it is [Policies and authz](Policies-And-Authz), and the authentication policy is `defineAuth()`, below.

| field | type | default | notes |
|---|---|---|---|
| `auth.signInPath` | `string \| null` | `null` | where a browser that failed `auth: 'required'` is sent. **`null` keeps the redirect off**, and that is the default on purpose: the framework may not invent one of its app's routes, and guessing `/login` would send every unauthenticated visitor to a 404. Null means the visitor gets the problem document — right for an agent, and what a browser got in production until this existed |
| `auth.verificationRetentionMs` | `number` | `86400000` (a day, `VERIFICATION_RETENTION_MS`) | `As of 2026-12`: how long a mailed link's row in `x_verifications`, and the address in it, is kept past the link's expiry, used or not. Then the hourly `x.purge` deletes it, 1,000 rows a batch and at most 50 batches a pass. The link is refused from its expiry on either way, in the same words. Under an hour counts as an hour |
| ~~`auth.afterSignInPath`~~ | — | — | **Deleted in 8.0.0.** Refused at boot since 25.0.0 (`X_CONFIG_INVALID`, naming the replacement). Declared, defaulted and merged, and read by no file — an app that set `/dashboard` got whatever its own sign-in route already did. Migration: delete the key, and send the visitor where you mean from the sign-in route itself, which is the only code that can honour it |

**The rest of authentication is `defineAuth()`, not `app.config.ts`** ([`packages/auth/src/auth.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/auth/src/auth.ts)). It takes an adapter and the policies, because each of them needs a value — a session store, a limiter, a clock — that a serialisable config field cannot carry:

| `defineAuth` key | shape | notes |
|---|---|---|
| `adapter` | `AuthAdapter` | required; where users and sessions are read and written |
| `session` | `Partial<SessionPolicy>` | `absoluteTtlMs` 30d, `idleTtlMs` 7d, `cookieName` **`'__Host-x_session'`**, `rotateOnPrivilegeChange` true. The `__Host-` prefix is a browser-enforced contract — Secure, `Path=/`, no `Domain` — so a subdomain (or an XSS on one) cannot overwrite it |
| `password` | `Partial<PasswordPolicy>` | |
| `rateLimit` | `Partial<AuthRateLimitPolicy>` | `scope: 'shared'` must be matched by a `limiter` that says the same, or `defineAuth` refuses at boot rather than at 3am on the first spray |
| `limiter` / `orgLimiter` | `AuthLimiter` | omitted means one process' worth of state, i.e. `maxAttempts × N` for N replicas. An attempt is reserved before the KDF (`reserve` / `refund`), never checked and recorded after it |
| `mfa` | `Partial<AuthMfaPolicy>` | `required` is typed `false` and cannot be set true: both credential paths branch on `user.mfaSecret`, so a user who never enrolled would be locked out for good |
| `totpReplay` | `TotpReplayGuard` | which TOTP steps are spent, one atomic `claim(subject, step, at)`, called by `completeMfa`. Omitted means the guard the host installed: a framework boot's is `postgresTotpReplayGuard` (`x_totp_steps`), so a code is single-use across the fleet. With no host, `memoryTotpReplayGuard()`, single-use per replica. A guard with no `claim` is `X_CONFIG_INVALID` |
| `providers` | `OAuthProviderId[]` | **defaults to `[]`**, `As of 2026-08-23` — an empty list is "no OAuth", and every `/auth/sso/<id>` answers `X_OAUTH_PROVIDER_UNKNOWN`. Never the live registry: that would let any dependency that calls `registerOAuthProvider` turn on a login route this app never enabled |
| `link` | `OAuthLinkPolicy` | defaults to `'verified-email'` |
| `passkeys` | `PasskeyPolicyInput` | `{ rpId, origins, rpName?, challengeTtlMs? }` (`As of 2026-11`): the relying party every WebAuthn ceremony verifies against. `rpId` a bare lowercase host, never a URL or an IP; each origin exact (`URL.origin` round-trips it) with a DNS host — a wildcard `*` matches no origin a browser sends, so it is refused — https or `http://localhost`, on `rpId` or a subdomain; `challengeTtlMs` 5 min. Anything else is `X_CONFIG_INVALID` at `defineAuth`. Absent means no passkeys: `passkeyLogin(auth)` / `passkeyStepUp(auth)` refuse at definition ([Auth](Auth#passkeys)) |

There is no `auth.trustedOrigins` in either place, and passkeys are `defineAuth`'s, never `app.config.ts`'s, `As of 2026-11`.

## `jobs`

| field | type | default | notes |
|---|---|---|---|
| ~~`jobs.driver`~~ | — | — | **Deleted in 5.0.0.** It accepted `'postgres' \| 'redis' \| 'nats'` and was read by nothing: boot always built the Postgres driver, so `jobs: { driver: 'redis' }` did not throw, did not warn, and silently gave you Postgres. Which driver runs is `jobs:` in `apps/<app>/runtime.ts` and only that — absent, the boot installs `postgresJobDriver()`; a test uses `installJobDriver(memoryJobDriver())` from `@ultimat3/jobs/adapter` ([Jobs and workflows](Jobs-And-Workflows)). Since 25.0.0 a config still writing it is refused at boot, `X_CONFIG_INVALID` naming that seam |
| `jobs.queues` | `string[]` | `['default']` | the queue a `job()` naming none lands on (`['<name>-default']` until 31.0.0). A `worker` serves these **and** every queue a registered `job()` is enqueued on (the union, so a job naming no queue is never stranded on `default`). A Deployment that sets [`WORKER_QUEUES`](#env-vars) serves exactly that list instead. Empty is `X_CONFIG_INVALID` |
| `jobs.concurrency` | `number \| Record<queue, number>` | `8` (`JOBS_CONCURRENCY_DEFAULT`) | slots per queue, per worker **container** (`As of 2026-11`): a container running N processes splits each total across them, and a queue whose total is below N is served only by the children with index < total, so `concurrency: 1` stays serial across the container. One process per container (every container without a CPU budget) is the old meaning exactly. A number applies to every queue served; a table gives each its own (`{ banks: 4, 'banks-long': 2 }`), and a served queue the table does not name runs at `8`. `As of 25.0.0`. A count below 1 or not whole, an empty table or a blank queue name is `X_CONFIG_INVALID` naming the entry (`jobs.concurrency.banks`). An overlay's table replaces the base's whole |
| `jobs.maxInFlight` | `number` | unset (no cap) | runs one worker **container** holds at once across every queue it serves, split across its processes as `jobs.concurrency` is (`As of 2026-11`; a process past the total claims nothing) — Sidekiq's `concurrency`; `jobs.concurrency` still bounds each queue under it. At the cap the worker claims nothing; each run that ends frees one claim, given to the next queue in turn that has work, so no queue starves. `jobWorker`'s `maxInFlight`. `As of 2026-10-28`. Not a whole number of at least 1: `X_CONFIG_INVALID` |
| `jobs.maxAttempts` | `number` | `3` | attempts for a job that declares no `retry` — a factory's job whose `retry` was omitted (`purge()`, `backfill()`, `rollup()`, …). A plain `job()` requires `retry.attempts`, so it always states its own and this key never reaches it. Installed by the boot in every role (`installJobsRetry`, `packages/cli/src/runtime-jobs.ts`): the enqueuing process stamps `max_attempts` by the same policy the worker retries by. `As of 2026-11` (documented as `5` before, a value nothing read: 3 is what always ran). Below 1 or not whole: `X_CONFIG_INVALID` |
| `jobs.backoff` | `'exponential' \| 'fixed'` | `'exponential'` | the curve between attempts of a job that declares no `retry`, **and** of a `retry` that names no `backoff` (`retry: { attempts: 5 }` takes it); a job's own `retry.backoff` wins (`resolvedRetry`, `packages/jobs/src/retry-default.ts`, `As of 2026-11`). **Two values, not three** — there is no `'linear'` here; a job's own `retry.backoff` may still say `'linear'` |
| `jobs.visibilityTimeoutMs` | `number` | `30000` | milliseconds, not a duration string. Lease length; expiry is how a killed worker's job resumes |
| `jobs.doneRetentionMs` | `number` | `1209600000` (14 days, `JOBS_DONE_RETENTION_MS_DEFAULT`) | age (from the row's last settle, `updated_at`) past which the hourly `x.purge` deletes a `done` job and its `x_job_steps`. Batched: at most 50 batches of 1,000 rows per pass, each batch one statement plus a follow-up when two sweeps split a run, and one statement per pass for step records whose run has no row left. A job input can hold personal data (`mail.send`: the address and the body), so this has a default, unlike the inbox windows. `As of 2026-10-17` |
| `jobs.deadRetentionMs` | `number` | `7776000000` (90 days, `JOBS_DEAD_RETENTION_MS_DEFAULT`) | the same for `dead`, `failed` and `cancelled` rows, which staff read to explain a failure. A live row (`ready`, `delayed`, `running`, `suspended`) is never deleted, and neither is one an unpublished `x_outbox` row or a `running` `x_backfills` row still names. Not a whole number of at least 1: `X_CONFIG_INVALID` |
| `jobs.outboxRetentionMs` | `number` | `604800000` (7 days, `JOBS_OUTBOX_RETENTION_MS_DEFAULT`) | age of `published_at` past which the hourly `x.purge` deletes a **published** `x_outbox` row (its job is already in `x_jobs`). Its `input` is cleared when it is published: the job row holds it. An unpublished row is never deleted. Same batching as the job rows. `As of 2026-10-17` |

There is no `jobs.retry` object, no `jobs.visibilityTimeout` and no `jobs.retention` block — `JobsConfig` is `{ queues, concurrency, maxInFlight, maxAttempts, backoff, visibilityTimeoutMs, doneRetentionMs, deadRetentionMs, outboxRetentionMs }` and the flat spellings above are the whole surface.

**The framework's tables are swept whatever roles you deploy**, `As of 2026-12`. With a worker and a scheduler it is the hourly `x.purge` job. Without either, any other role's process sweeps the same tables: it asks the queue's lease store four times an hour, and the one granted the hour does the pass, so the fleet sweeps once. `x_sessions` is among them: a row goes 7 days after its absolute expiry, when nothing can sign in with it any more, and so is `x_verifications` ([`auth.verificationRetentionMs`](#auth)).

**Splitting queues across Deployments** (`As of 25.0.0`). Every Deployment runs the same image and the same `app.config.ts`, so which queues a Deployment claims is env, never config:

```yaml
# worker-short: 15 min grace          # worker-long: 2 h grace
ROLE: worker                          ROLE: worker
WORKER_QUEUES: banks                  WORKER_QUEUES: banks-long
```

Each worker then claims its list and nothing else. Every entry must be a queue the app knows — in `jobs.queues` or a registered job's — or the boot refuses with `X_WORKER_QUEUE_UNKNOWN` (`As of 29.0.0`). After it starts it logs `jobs.worker.queue-unserved` (a warning, not a refusal) naming every queue a registered job is enqueued on that NO live worker in the registry serves (`As of 2026-11-07`), so a queue no Deployment serves is visible in the first log line rather than as a backlog — and a split fleet whose other Deployments serve the rest logs nothing. A driver with no worker registry says it at `info`. `x jobs list --json` shows each queue's workers.

## `realtime`

`RealtimeConfig` is four fields and no more `As of 2026-11-10` (31.0.0 removed `transport` and `urlEnv`) ([`packages/core/src/config.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/core/src/config.ts)):

| field | type | default | notes |
|---|---|---|---|
| `realtime.enabled` | `boolean` | `true` | **on by default since 22.0.0**, when the boot began obeying the key: an app with no `realtime` section keeps the `sync` node it always got. `enabled: false` is the opt-out — for an app that declares no `channel()` topic and no `live: true` query |
| `realtime.maxSubscriptionsPerActor` | `number` | unset = `1000` | live-query subscriptions one actor may hold on one `sync` node, **across all its sockets**. An anonymous socket counts against the client NETWORK resolved at the upgrade — an IPv4 address exactly, an IPv6 address by its /64, an IPv4-mapped IPv6 as its IPv4 (`TRUSTED_PROXY_HOPS` honoured, as `ctx.ip` is). Exceeded → `X_SUBSCRIPTION_LIMIT`, scope `actor`. A whole number ≥ 1, else `X_CONFIG_INVALID` |
| `realtime.maxSocketsPerActor` | `number` | unset = `16` | sockets one signed-in actor may hold on one `sync` node. An anonymous NETWORK (keyed exactly as above) gets **8 ×** this — 128 at the default — because it is often many people: one office behind a corporate NAT viewing a public live page. The next upgrade is refused before a socket exists: `429 X_SOCKET_LIMIT`. Closing a socket frees its slot. 16 × the per-socket 128 subscriptions passes the 1,000 above, so normal tabs hit neither. A whole number ≥ 1, else `X_CONFIG_INVALID` |
| `realtime.maxQueued` | `number` | unset = no ceiling | unsent writes the page's offline outbox holds before it refuses the next (`X_OFFLINE_QUEUE_FULL`; nothing queued is dropped). Rendered on every document as `<meta name="ultimate-outbox-max">`, read by realtime's page boot. A whole number ≥ 1, else `X_CONFIG_INVALID` |

**Behind a proxy, set `TRUSTED_PROXY_HOPS`.** An anonymous socket is keyed by the client network the upgrade resolved (IPv6 grouped by /64, so one host cannot rotate through its block for fresh budgets). With nothing trusted, that address is the proxy's own, so every anonymous visitor shares ONE 1,000-subscription and 128-socket budget — the same failure as the anonymous rate-limit bucket. A socket that names no actor and no address at all shares one `address:unknown` budget. That fails closed: those sockets are still bounded, just together.

**Why 1,000.** A node holds at most 10,000 live windows (`maxEntries`) and a socket 128 subscriptions, so before this cap one actor with 79 sockets filled the node and every other user's next subscribe was refused. A tenth of the node keeps any one principal out of reach of the node cap, and still fits eight tabs at the per-socket 128. Raise it for an app whose single users legitimately watch more; lower it for a public, anonymous surface:

```ts
// app.config.ts
import { defineConfig } from '@ultimat3/core';

export const config = defineConfig({ name: 'shop', realtime: { maxSubscriptionsPerActor: 200 } });
```

Since 31.0.0 the transport is not config: `NATS_URL` set is NATS, unset is the in-process bus (one node — dev and small deploys). A bus of the app's own is `transport` in `export const runtime = { … }` in `apps/<app>/runtime.ts`. Both keys were removed: a `realtime.transport` or `realtime.urlEnv` left in `app.config.ts` is refused at boot ([Upgrading](Upgrading), 30 → 31 entry 32; [`17-scale-ladder.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/idea/17-scale-ladder.md)).

**`realtime.tier` is gone**, `As of 2026-08-23` — the same shape as `jobs.driver` and
`realtime.heartbeatMs` before it. It accepted
`'channels' | 'live-queries' | 'local-first'`, defaulted to `'channels'` — and **nothing
read it**: no comparison, no branch, no dereference anywhere in `packages/*/src`. The only code
that touches `config.realtime` reads `.transport` and `.urlEnv`. So an app declaring
`tier: 'local-first'` got exactly what an app declaring `tier: 'channels'` got, and this page
documented per-value semantics the framework never had. Which realtime tier you are on is decided
by what you **declare** — a `channel()` topic, a `live: true` query, a local store — never by a
config key → [Realtime](Realtime). **Delete `tier:` from the `realtime` block in `app.config.ts`**;
that is the whole migration. Since 25.0.0 a stale `tier:` is also refused at boot
(`realtime.tier was removed in 10.0.0`), where before it was a typecheck error only. `bun run scripts/config-readers.ts` is the ratchet that
now refuses the next one.

**`realtime.heartbeatMs` is gone**, `As of 2026-08-19`. It was declared here with a default of
15 000 and read by nothing; the socket beat is the page socket's own 10 s,
fixed in browser code, which cannot read server config, and the presence beat is derived
(`PresenceRegistry.heartbeatMs` is `max(1000, floor(ttlMs / 3))`). **A config still writing the key
is refused at boot since 25.0.0** (`realtime.heartbeatMs was removed in 4.0.0`,
`X_CONFIG_INVALID`). Before 25.0.0 `section()` copied every own key of the patch, so a leftover
`heartbeatMs` was silently kept at runtime and only `TS2353` caught it — never for an app that built
its config into a variable first.

**`realtime.limits.*`, `realtime.changeBuffer.*` and `realtime.drain.*` are not `app.config.ts` fields** `As of 2026-08-19`, and never were — `RealtimeConfig` is `{ enabled, maxSubscriptionsPerActor, maxSocketsPerActor, maxQueued }` ([`packages/core/src/config.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/core/src/config.ts)). Writing one is a typecheck failure (`TS2353`, excess property on `Input<RealtimeConfig>`) and, since 25.0.0, a boot refusal (`X_CONFIG_INVALID`, the closed shape above) for a config the compiler never saw. The caps and the ring are **constructor options**, passed where the node is built:

| Option | Where | Default | Effect |
|---|---|---|---|
| `maxPerSocket` | `new LiveQueryRegistry({ … })` | `128` | subscriptions per socket. Exceeded → `X_SUBSCRIPTION_LIMIT`, scope `socket`. **Always applies** |
| `maxPerTenant` | same | none | subscriptions per tenant. Exceeded → `X_SUBSCRIPTION_LIMIT`, scope `tenant` |
| `tenantOf` | same | none | `(actor) => tenantId \| null`. **Required for `maxPerTenant` to do anything** — `assertCapacity` returns early when either is absent |
| `maxPerActor` | same | `1000` | subscriptions per actor (anonymous: per resolved client address) across its sockets. Exceeded → `X_SUBSCRIPTION_LIMIT`, scope `actor`. **Always applies**; the boot passes `realtime.maxSubscriptionsPerActor` |
| `maxEntries` | same | `10000` | distinct `(query, input)` pairs this node will hold — a `qid` derives from client-chosen input, so each one is a matcher and a row window. Exceeded → `X_SUBSCRIPTION_LIMIT`, scope `node` |
| `maxTopicsPerSocket` | `new ChannelHub({ … })` | `64` | channel topics one socket may join. Exceeded → `X_SUBSCRIPTION_LIMIT`, scope `socket` |
| `maxTopicsPerActor` | same | `2048` | distinct channel topics one actor (anonymous: one client network) may hold on this node, across its sockets. Exceeded → `X_SUBSCRIPTION_LIMIT`, scope `actor`. **Always applies**; the boot passes 64 × `realtime.maxSocketsPerActor`, never less than the default. `As of 2026-12` |
| `maxTopicsPerNode` | same | `10000` | distinct topics this node bridges, one transport subscription each. Exceeded → `X_SUBSCRIPTION_LIMIT`, scope `node` |
| `maxSocketsPerActor` | `syncNode({ … })` | `16` | sockets per actor at the upgrade; an anonymous network gets 8 × it (`ANONYMOUS_SOCKET_MULTIPLIER`). Exceeded → `429 X_SOCKET_LIMIT`. **Always applies**; the boot passes `realtime.maxSocketsPerActor` |
| `maxBufferedBytes` | `syncNode({ … })` | `1 MiB`, exported as `DEFAULT_MAX_BUFFERED_BYTES` | outbound bytes queued on one socket before this node starts **dropping** its frames. A live-query patch is re-snapshotted; a channel frame is lost → [Realtime](Realtime) |
| `maxDroppedFrames` | same | `32` | drops one socket may take before it is closed with `1013` (`overloaded`), reason `backpressure` |
| `capacity` | `new RingChangeBuffer({ … })` | `1024` | retained patches per query hash; a reconnect inside the window is a delta, not a snapshot |
| `maxQueries` | same | `4096` | retained query hashes, least-recently-written dropped first |

**The per-socket and per-actor caps are enforced by every boot; the per-tenant cap is opt-in** `As of 2026-10-04`. The `sync` role ([`role-sync.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/cli/src/role-sync.ts)) passes `realtime.maxSubscriptionsPerActor` into the registry, or leaves the registry's 1,000. It sets **no tenant cap**: one tenant is one person and the next is five thousand seats, so no default is defensible — set `maxPerTenant` **and** `tenantOf` on the registry yourself if you need one (either alone arms nothing).

## `cache`

`CacheConfig` is **two flat fields**. See [Caching and invalidation](Caching-And-Invalidation).

| field | type | default | notes |
|---|---|---|---|
| `cache.defaultTtlMs` | `number` | `60000` | milliseconds, not a duration string, at least 1 (`0` is `X_CONFIG_INVALID`: no rung holds a lease of no length). The lease of a value set with no `ttlMs`, on the `lru` and `redis` rungs the boot builds; a rung supplied in `runtime.ts`'s `cacheTiers` keeps its own |
| `cache.tiers` | `CacheTierName[]` | `['request-memo', 'lru']` | `'request-memo' \| 'lru' \| 'redis' \| 'cdn'`; order is fixed regardless of listing order, an EMPTY list is refused (`X_CONFIG_INVALID`), and a rung the environment cannot supply refuses the boot |
| ~~`cache.driver`~~ | — | — | **Deleted in 9.0.0.** Refused at boot since 25.0.0 (`X_CONFIG_INVALID`, naming the replacement). It was the second way to ask for Redis and the losing one: the ladder is built from `cache.tiers`, so `driver: 'redis'` beside `tiers: ['request-memo', 'lru']` asked for a rung nothing built. Name `redis` in `tiers` |
| ~~`cache.urlEnv`~~ | — | — | **Deleted in 9.0.0** and refused at boot since 25.0.0, `database.urlEnv`'s defect verbatim: the Redis tier reads the literal `REDIS_URL`, so `urlEnv: 'MY_REDIS'` made nothing read `MY_REDIS` |

**A rung's limits are constructor options, set in `runtime.ts`, never config** `As of 2026-11`. The boot builds `lru` and `redis` with their defaults; `cacheTiers` replaces the rung of the same name, and that is the one way to change a limit:

```ts
// apps/web/runtime.ts — `cache.tiers` still decides which rungs exist
import { lruTier, redisTier } from '@ultimat3/cache';

export const runtime = {
  cacheTiers: [
    lruTier({ maxBytes: 128 * 1024 * 1024 }),
    redisTier({ maxValueBytes: 2 * 1024 * 1024, jitterFraction: 0.1 }),
  ],
};
```

`cache.memo.maxBytes`, `cache.lru.maxBytes`, `cache.redis.*` and `cache.ttl.*` are not fields and never were: writing one is `TS2353`, excess property on `Input<CacheConfig>`, and `X_CONFIG_INVALID` at boot. A bad value is refused where the tier is built (`X_CACHE_LIMIT_INVALID`, `X_CACHE_JITTER_INVALID`). There is no entry-count limit: both rungs are bounded in bytes.

A supplied `redisTier` with no `client` uses core's client: `REDIS_URL`, then `VALKEY_URL`, then `redis://localhost:6379`. The refusal the boot's own `redis` rung gets for an unset URL does not apply to it; the boot logs `cache.tier.default-redis` instead.

| Option | Where | Default | Effect |
|---|---|---|---|
| `maxBytes` | `lruTier({ … })` | 64 MiB | byte budget for the whole tier; a single value over it is `X_CACHE_TOO_LARGE` rather than a silent drop |
| `maxValueBytes` | `redisTier({ … })` | 1 MiB | the largest encoded value one `set` may write; over it is `X_CACHE_TOO_LARGE` |
| `defaultTtlMs` | `lruTier({ … })` | `60_000` | applied when a `set` omits `ttlMs` |
| `jitterFraction` | `lruTier({ … })`, `redisTier({ … })` | `DEFAULT_TTL_JITTER_FRACTION` | TTL spread in `[0, 1)`; `0` disables it, which is how a stampede is reproduced in a test |
| `clock` / `rng` | `lruTier({ … })`, `redisTier({ … })` | system | injected so a jittered expiry is deterministic |
| `loadDeadlineMs` | `cacheStack(tiers, { … })` | `30_000` | how long one `load()` may hold its key before a later reader starts its own. Frees the KEY, never the load — the wedged call runs on. Anchored to `http`'s own request timeout: a load still running at 30 s has no reader left to serve |
| `schedule` | same | `setTimeout` | injected so the deadline above is provable without a test waiting one out |

**One vocabulary names the tiers, `As of 2026-08-23`.** `CACHE_TIERS` in [`packages/core/src/cache-vocabulary.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/core/src/cache-vocabulary.ts) is `request-memo | lru | redis | cdn`, in ladder order — it is what `@ultimat3/cache`'s `sortTiers` orders a stack by, imported, not a second list that agrees with it (the `TIER_ORDER` alias was deleted in 25.0.0). Until 9.0.0 there were two: the config accepted `memo | lru | shared | isr | cdn` while the ladder built `request-memo | lru | redis | cdn`, so `memo`/`request-memo` and `shared`/`redis` were one rung spelled twice and **`isr` named a rung that did not exist** — it is a `RenderMode`, not a cache tier. `bun run render-modes` refuses a second declaration on the member set, so the two cannot re-diverge.

### CDN purge

The purge driver is selected from the **environment**, not from a config field — the same law the
mail transports follow, and for the same reason: nothing loads `app.config.ts`'s contents at
runtime, so one image deploys to every environment.

| Key | Selects | Notes |
|---|---|---|
| `FASTLY_SERVICE_ID` + `FASTLY_API_TOKEN` | Fastly | batch surrogate-key purge, 256 keys per call |
| `CLOUDFLARE_ZONE_ID` + `CLOUDFLARE_API_TOKEN` | Cloudflare | cache-tag purge, 30 tags per call, Enterprise zones |
| a token without its id | nothing through that provider — the other's complete pair still selects it | one `X_CACHE_PURGE_PARTIAL` warning at boot |

The **id** selects, never the token: `CLOUDFLARE_API_TOKEN` is also wrangler's and terraform's, so
a lone token is not a claim on the purge. `As of 2026-12` — before it, a lone token refused boot.

The surrogate keys are built from the tags by `@ultimat3/cache`'s `surrogateKeys()` — `post`, `post:1`, plus one `e:<entity>` index key per entity ([Caching](Caching-And-Invalidation#the-cdn-leg)). They are sent on an `isr` document whose route declares `revalidate.tags` **while the response is shared-cacheable** — the same document answered to a signed-in visitor is rewritten to `private` and carries neither header — as `Surrogate-Key` (space-separated, what Fastly reads) and `Cache-Tag` (comma-separated, what Cloudflare reads), so the edge purges what `invalidates: [tag.post]` busts. `As of 2026-10-02` — before it no shipped response carried either header; `x-cache-tags`, which neither edge reads, is gone.

| Failure | Code | Raised by | Lands |
|---|---|---|---|
| both ids set — two CDNs claim one purge | `X_CONFIG_INVALID` | `selectPurgeDriver` | boot |
| an id with no token | `X_CONFIG_INVALID` | `selectPurgeDriver` | boot |
| a token with no id — no purge through that provider | `X_CACHE_PURGE_PARTIAL` (warning) | `selectPurgeDriver` | one boot log line |
| the provider refused — 401, 429, `success: false` | `X_CACHE_PURGE_FAILED` | the purge driver | `report.errors`, never the write |

An id with no token is refused because "no CDN" is the one wrong reading — a deployment then
ships believing it purges. A token with no id is still said once, for the same reason. Every
refusal and warning names the keys that are actually set, never their values.

`X_CONFIG_INVALID` covers a configuration that cannot boot, env **or** `app.config.ts`
([Env vars](#env-vars)). `X_CACHE_PURGE_FAILED` is provider refusal only — never a configuration
problem, and never fatal to the write that triggered the bust.

`x dev` prints which one it installed — `cdn=none`, or `cdn=external(fastly via
FASTLY_API_TOKEN)`. The env **key** is reported, never its value.

## `site` and `seo`

`As of 2026-10`. Supported `app.config.ts` blocks: the public origin every absolute URL is built against, the app's own favicon, production crawler directives and sitemap generation. The types and defaults are `SiteSectionsInput`, `SeoConfigInput` and `mergeSite` in [`packages/core/src/config-site.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/core/src/config-site.ts); `AppConfigInput` extends `SiteSectionsInput`.

```ts
import { defineConfig } from '@ultimat3/core';

export const config = defineConfig({
  name: 'postly',
  site: {
    origin: 'https://www.example.com',
    // The app's SVG favicon, under the app's site assets. Every document carries it.
    favicon: 'assets/brand/icon.svg',
  },
  seo: {
    robots: {
      disallow: ['/panel', '/api'],
      // Everyone may fetch /s/ (link previews unfurl, Google reads its noindex); AI crawlers may not.
      groups: [
        { userAgent: '*', allow: ['/'] },
        { userAgent: ['GPTBot', 'CCBot', 'ClaudeBot', 'archive.org_bot'], disallow: ['/s/'] },
      ],
    },
    sitemap: {
      extra: ['/verificar', '/estado'],
      lastmod: 'git',
      sections: [{ name: 'blog', match: '/blog/**' }],
      pageSize: 50000,
    },
  },
});
```

The example assumes `/verificar` and `/estado` already match registered `app/` routes declaring **no policy**. `extra` lists existing public pages; it does not create routes or bypass authorization. Unknown paths, `site/` pages (already listed) and policy-gated routes are refused with `X_SITEMAP_EXTRA_INVALID` when the sitemap is built.

Only the exact environment `production` emits the configured robots groups and a sitemap directive. Every other environment emits `User-agent: *` and `Disallow: /`, with no sitemap advertised. Global `seo.robots.disallow` rules also filter sitemap URLs; group-only `allow`/`disallow` rules affect `robots.txt` only, not sitemap membership.

| field | type | default | notes |
|---|---|---|---|
| `site.origin` | `string \| null` | `null` | scheme + host (+ port) only; a path, query or fragment is `X_CONFIG_INVALID`. Canonical, `og:url`, hreflang and the sitemap are absolute against the first of `APP_URL`, `SITE_ORIGIN`, `site.origin`; with none, the request's own origin (served) or `https://localhost` (static build, which warns on stderr when `ULTIMATE_ENV=production`) |
| `site.favicon` | `string \| undefined` | `undefined` | the app's own SVG favicon, named as a site asset path (`assets/brand/icon.svg`) — the file lives under `apps/web/site/assets/`. Every rendered document carries `<link rel="icon" type="image/svg+xml" href="…">` at the content-hashed URL `/assets/*` serves, never the raw path; the URL is hashed per render, so an edited icon moves the href. A path that is not an `assets/…` SVG, or one with an empty, `.` or `..` segment, is `X_CONFIG_INVALID`; a declared file that is not on disk is `X_ASSET_MISSING`, raised while the page renders. Undeclared: no link, and the browser's own `/favicon.ico` request is the only one. `As of 2026-10` |
| `seo.robots.disallow` | `string[]` | `[]` | each starts with `/` and contains no line breaks. Added to **every** production group and used to filter the sitemap. A `User-agent: *` group is appended if global rules exist and no declared group names `*`. Other environments block all crawling, as above |
| `seo.robots.groups` | `{ userAgent, allow?, disallow?, crawlDelay? }[]` | `[]` | per-crawler `User-agent` groups of a production `robots.txt`. Empty: one `User-agent: *` group allowing `/`. Declared, they ARE the groups — a crawler obeys only the one naming it most specifically, so name `*` among them for everyone else. `userAgent` a non-blank string or non-empty list of non-blank strings, with no line breaks; `allow`/`disallow` paths start with `/` and contain no line breaks; `crawlDelay` finite seconds ≥ 0 — anything else is `X_CONFIG_INVALID`, by index. Shapes `robots.txt` only: the sitemap is filtered by `seo.robots.disallow`. `As of 27.16.0` |
| `seo.sitemap.extra` | `string[]` | `[]` | public pages outside `site/` to list — a path (`/verificar`) answered by an `app/` route with no `policy`; listed per routed locale with hreflang alternates like a `site/` page. No origin, query or fragment (`X_CONFIG_INVALID`); a path no ungated `app/` route answers is `X_SITEMAP_EXTRA_INVALID` when the sitemap is built. `As of 22.10` |
| `seo.sitemap.lastmod` | `'none' \| 'git' \| 'mtime' \| 'build'` | `'none'` | each `<lastmod>`: `'git'` the last commit touching the route's source file; in an image, the date `x build --target docker` or `x build --record-lastmod` recorded; none where neither is known (a shallow clone, a `docker build` with no record before it, a page edited and not committed when it was recorded), `'mtime'` the file's mtime, `'build'` one timestamp for every URL. Read once per file per process. `As of 22.10` |
| `seo.sitemap.sections` | `{ name, match }[]` | `[]` | any declared: `/sitemap.xml` is an index of `/sitemaps/<name>-<n>.xml`, pages no section matches under the reserved `pages`. `name` a unique lower-case slug (a-z, 0-9, single hyphens, at most 64 characters), never reserved `pages`; `match` a path pattern or non-empty list (`/precios`, `/blog/*`, `/blog/**`), without origin, query or fragment. `*` occupies a whole segment; `**` is allowed only as the final segment. Matched without the locale prefix; first matching section wins. Anything else is `X_CONFIG_INVALID`. [SEO](SEO#sections-an-index-by-configuration). `As of 2026-10` |
| `seo.sitemap.pageSize` | `number` | `50000` | `<url>` entries per sitemap file, a whole number from 1–50,000 (the sitemaps.org cap); invalid values are `X_CONFIG_INVALID`. A file past 50 MB splits further whatever this says. `As of 2026-10` |

## `pwa`

`offline` is a **block**, not a string, `As of 2026-08` — see [Upgrading](Upgrading). Three booleans, two blocks. Each switch — `enabled`, `backgroundSync`, `push` — must be a real `boolean`, checked even when `enabled` is false: `'false'`, `'true'` or `1` is `X_CONFIG_INVALID` (`As of 2026-11-19`; before, `enabled: 'false'` turned the PWA **on**). `pwa.categories` must be a list of strings, `pwa.offline.neverCache` entries strings, and `pwa.shortcuts` / `pwa.screenshots` lists, else `X_CONFIG_INVALID`. Every field is optional except `pwa.name`, `pwa.colors` and `pwa.offline.fallback`, which `enabled: true` makes required, and `pwa.vapid.subject`, which a `pwa.vapid` block does.

```ts
pwa: {
  enabled: true,
  offline: { fallback: '/offline' },
  name: 'My App',
  colors: {
    light: { themeColor: '#1b1f3b', backgroundColor: '#ffffff' },
    dark: { themeColor: '#1b1f3b', backgroundColor: '#0b0d1a' },
  },
  // Web Push — the key pair is env (`x vapid create`), never here.
  push: true,
  vapid: { subject: 'mailto:ops@example.com' },
},
```

| field | type | default | notes |
|---|---|---|---|
| `pwa.enabled` | `boolean` | `false` | **read** — `true` makes `x dev`, the container and `x build --target static` emit `manifest.webmanifest`, `sw.js`, `x-sw-register.js` and the `<head>` that names all three, and requires `pwa.name`, `pwa.colors` and `pwa.offline.fallback` beside it. It generated no service worker until 2026-08-27 ([#390](https://github.com/developerz-ai/ultimate/issues/390)) |
| `pwa.name` | `string` | `''` | The install title a browser shows a person. **Required when `pwa.enabled` is `true`** — `app.name` is a slug (`^[a-z][a-z0-9-]{1,63}$`), so it is the wrong answer rather than a rough one |
| `pwa.colors` | `{ light, dark }` of `{ themeColor, backgroundColor }` | `undefined` | `theme_color` and `background_color`, per colour scheme. **Required when `pwa.enabled` is `true`**: a browser paints the install splash and the address bar from these before a stylesheet has loaded, so there is nothing to derive them from and no defensible default. The one place in `app.config.ts` a raw colour is legal (`theme.tokens`, the other, was deleted in 25.0.0) |
| `pwa.startUrl` | `string` | the locale's home | where an installed app opens, e.g. `/panel`: the default locale's path, which each locale's manifest spells in its own. An absolute path on this origin, under `pwa.scope` when one is set, else `X_CONFIG_INVALID`. `As of 2026-12` |
| `pwa.scope` | `string` | `/` | the pages an installed app shows in its own window, by path prefix. A start page outside it is refused, and that includes the home page a missing `startUrl` means. `As of 2026-12` |
| `pwa.icons` | `{ src, sizes, type, purpose? }[]` | generated | icons you drew, in place of the generated ones of the same `purpose` (`any`, `maskable`, `monochrome`). A purpose you do not name is still generated from `apps/web/site/icon.png`. `src` is an absolute path; under `/assets/` it is a file of the site's. `As of 2026-12` |
| `pwa.offline.fallback` | `string \| null` | `null` | **read** — the absolute route path of the document an offline navigation gets when the cache has no answer. **Required when `pwa.enabled` is `true`**, and it must start with `/`: a relative path resolves against whatever document registered the worker, so `offline` under `/posts/1` is `/posts/offline` — a 404 cached as the answer to every offline navigation |
| `pwa.offline.image` | `string \| null` | `null` | **read** — the URL of the placeholder served for an image request neither the network nor the cache can answer. It must be a path on this origin (`/…`, never `https://…`, `//host` or `/\host` — the build refuses with `X_PWA_NO_OFFLINE_FALLBACK`). The build precaches it beside the offline document and on the same terms: its existence is not checked (a URL that does not exist costs that one precache entry, and the request gets the worker's 503), revisioned by the build id unless it is a content-hashed `/assets/…` URL |
| `pwa.offline.font` | `string \| null` | `null` | **read** — the same, for a font request |
| `pwa.offline.neverCache` | `string[]` | `[]` | **read** — path prefixes the worker passes straight through. Auth and payments belong here: a stale 200 is worse than a failure |
| ~~`pwa.offline` as a string~~ | — | — | **Changed in the release that closed [#390](https://github.com/developerz-ai/ultimate/issues/390).** It was `'precache' \| 'runtime' \| 'network-only'`, an app-wide default for a field `defineRoute` makes **required** on every route — so it defaulted nothing and was read by nobody. Migration: `offline: 'runtime'` → `offline: { fallback: '/offline' }`, plus a route at that path ([Upgrading](Upgrading)) |
| `pwa.backgroundSync` | `boolean` | `false` | **read**. The emitted worker's `sync` event posts `OUTBOX_DRAIN_MESSAGE` to every open tab, which drains realtime's outbox (21.0.0) |
| `pwa.push` | `boolean` | `false` | **read** `As of 26.1.0` — Web Push, end to end: every role's boot resolves the VAPID pair and installs the push runtime (refused with `X_PWA_VAPID_KEY_MISSING` in a deployed environment with no keys), `sw.js` carries the `push` and `notificationclick` handlers, every document carries `<meta name="x-push-key">`, and `pushSubscribe()` / `pushUnsubscribe()` / `webPush()` work. **Wired only with `pwa.vapid`:** `push: true` alone boots as it did on 26.0.0, where the key wired nothing — push stays off and the boot logs `pwa.push unwired` with the fix; a later major refuses it. A static export has no runtime behind it, so it emits no handler and says so in `serviceWorkerWarnings`. [Notify](Notify#push) |
| `pwa.vapid.subject` | `string` | — | **read** — `mailto:` or an `https:` URL: who a push service writes to about this server (RFC 8292). **What wires `pwa.push`; refused when `pwa.push` is false** (a key with no reader), and a block with no valid subject is refused. The KEYS are never config: `ULTIMATE_VAPID_PUBLIC_KEY` and `ULTIMATE_VAPID_PRIVATE_KEY` are environment variables, sealed together by `x vapid create`, because a public key in committed config and a private key per deploy are two places that can disagree. A development or test process with neither set signs with a published development pair |
| `pwa.vapid.pushHosts` | `string[]` | `[]` | **read** `As of 26.1.0` — push services this app sends to **beyond** the built-in ones (`PUSH_SERVICE_HOSTS`: `fcm.googleapis.com`, `push.services.mozilla.com`, `push.apple.com`, `notify.windows.com`), for a self-hosted push service. Bare host names — no scheme, port, path or wildcard; each admits its subdomains on a dot boundary; `localhost` and IP literals are refused (`X_CONFIG_INVALID`). A subscription on any other host is refused when it is stored and deleted unsent (`X_PWA_PUSH_HOST_UNLISTED`): an endpoint comes from a request body, and a hostname resolves wherever its owner points it, so the list of services — not the name's shape — is what keeps the sender off private addresses |
| ~~`pwa.installPrompt`~~ | — | — | **Deleted in 8.0.0.** Refused at boot since 25.0.0 (`X_CONFIG_INVALID`, naming the replacement). Declared, defaulted and merged, and read by nothing — `@ultimat3/pwa`'s `installController` is real and complete and no code ever threaded this flag into it, so both tracked apps and every scaffolded app carried a switch with no wire. Migration: delete the key and call `installController` from your own affordance ([PWA and offline](PWA-And-Offline)) |

## `navigation`

Which surfaces move between their pages by client-side navigation over server-rendered documents, and what the browser may prefetch on the rest — [Client navigation](Client-Navigation).

```ts
navigation: { client: ['app'], speculation: { prefetch: 'moderate', exclude: [] } },
```

| field | type | default | notes |
|---|---|---|---|
| `navigation.client` | `('site' \| 'app')[]` | `[]` | **read** by `x dev`, the container and `x build --target static`: a listed surface's documents carry the router (`/_x/assets/navigation/<hash>.js`, charged to each route's `budget.js`). `api`, `shared`, a duplicate or a non-list → `X_CONFIG_INVALID`. The last layer that lists surfaces wins |
| `navigation.speculation.prefetch` | `'moderate' \| 'conservative' \| false` | `'moderate'` | **read** by the same three: every document WITHOUT the router carries `<script type="speculationrules">` (prefetch only, admitted to the CSP by hash, 0 bytes against `budget.js`). `false` emits nothing. Any other value → `X_CONFIG_INVALID` |
| `navigation.speculation.exclude` | `string[]` | `[]` | **read** — URL patterns subtracted from the candidates the route table yields. Each must start with `/`, else `X_CONFIG_INVALID`. The last layer that lists any wins |

## `islands`

How the build bundles the app's `*.island.tsx` client entries.

```ts
islands: { sharedChunks: true },
```

| field | type | default | notes |
|---|---|---|---|
| `islands.sharedChunks` | `boolean` | `false` | **read** by `x dev`, the container and `x build`: `true` builds every island in one split bundle, so a module two islands import is one `/islands/chunk-<hash>.js` a page fetches once and a browser caches across pages; each route's `budget.js` counts it once. `false` (the default) groups by route: islands rendered on exactly the same set of routes are one split build sharing their modules, every other island is built alone, self-contained ([Client data](Client-Data#shared-island-chunks)). `true` is one group holding every island: tree shaking across one split build keeps what ANY importer uses, so a small island importing a helper from a module other islands use heavily pays for all of it (`examples/dummy`'s update banner 712 → 16,288 B). Turn it on only when cross-page caching of shared code is worth that, then weigh the routes with `x verify`. A non-boolean → `X_CONFIG_INVALID` |
| `islands.vendorSolid` | `boolean` | not set | **read** by `x dev`, the container and `x build`. Not set (the resolved config reads `false`, with `vendorSolidAuto: true` beside it): a route rendering two or more Solid islands built apart downloads Solid once, each island still with its own instance, and every other route is byte for byte what it was; no route on a `navigation.client` surface shares. `false`: every island inlines its own copy, on every route. `true`: one `/islands/vendor-solid.<hash>.js` for the whole app, cheaper from the second page on and dearer on a page with one island. Measured, and the rules: [Client data](Client-Data#one-solid-for-every-island). A non-boolean → `X_CONFIG_INVALID` |
| `islands.minChunkSize` | `number` | `0` | **read** by `x dev`, the container and `x build`: in a split build, a shared chunk of fewer source bytes than this is folded into one that is loaded wherever it is, when its modules run nothing at the top level. Fewer requests, for a few bytes a page may not need: a page close to its `budget.js` can go over. `0` folds nothing. A build that is not split ignores it, which is most islands built alone; one that defers part of itself with `import()` is split. So it changes little without `sharedChunks`. Measured, and when to set it: [Client data](Client-Data#shared-island-chunks). Not a whole number of 0 or more → `X_CONFIG_INVALID` |

## `clientErrors`

Whether `app/` documents report browser failures to the app's `ErrorReporter` ([Observability](Observability#browser-failures)). Off unless declared:

```ts
import { defineConfig } from '@ultimat3/core';

export const config = defineConfig({ name: 'my-app', clientErrors: { enabled: true } });
```

| field | type | default | notes |
|---|---|---|---|
| `clientErrors.enabled` | `boolean` | `false` | **read** by `x dev` and the container's web role: on, `GET /x-client-errors.js` and `POST /_client-errors` are mounted and every `app/` document names the script; off, both are 404 and no document names it. A static export never carries it and `x build` warns. A non-boolean → `X_CONFIG_INVALID` |
| `clientErrors.anonymous` | `boolean` | `false` | `true` accepts a report with no signed-in actor, limited per address. Off, an anonymous report is `401`: crash text is input to whoever reads the monitor |
| `clientErrors.perMinute` | `number` | `30` | reports one actor (or, anonymous, one address) may file per minute, spent on the app's rate-limit store. A whole number ≥ 1, else `X_CONFIG_INVALID` |

## `failureCapture`

```ts
import { defineConfig } from '@ultimat3/core';

export const config = defineConfig({ name: 'my-app', failureCapture: { enabled: true } });
```

| Key | Type | Default | Effect |
|---|---|---|---|
| `failureCapture.enabled` | `boolean` | `false` | **read** by every role's boot: on, a 5xx at `invoke`/`runQuery` stores a replayable bundle in `x_failures` for `x repro` (input masked, actor, flags, the rows read). `x dev` turns it on whatever this says. Storing user input is the app's decision |
| `failureCapture.perHour` | `number` | `5` | bundles kept per error fingerprint per hour, per process. A whole number ≥ 1 |
| `failureCapture.maxRows` | `number` | `50` | captured rows per bundle; past it the bundle says `truncated: true` |
| `failureCapture.maxBytes` | `number` | `65536` | bytes per bundle; rows go first, never the input |

Retention has no default: hand `failurePurgeTarget(postgresFailureStore(), { keepMs })` to a `purge()`.

## `http`

**Not an `app.config.ts` block, and never was.** `AppConfigInput` has no `http` key. `@ultimat3/core` is tier 0 and cannot hold `@ultimat3/http`'s types, so an `http` block here would be a **second declaration** of `HttpConfigInput` in a package that can never check it against the real one. An app declares its half with `configureHttp()`, at module scope in a file under `apps/*/` — the same seam `configureAuthenticator()` and `defineStorage()` are, and for the same reason.

Until 12.0.0 the whole tuning surface was **unreachable from a shipped app**: the only `HttpConfig` any framework-booted process built was one fixed literal inside the CLI, so `cors.origins` was `[]` in every deployment, `bodyLimitBytes` was 1 MiB for a 4 MB CSV endpoint and `rateLimit.buckets` was 120 burst / 2 rps for a bank and a blog alike. Shipped `fix:` lines across `@ultimat3/http` told the reader to edit `http.<key>` in `app.config.ts`, which has never held one — `bun run scripts/doc-config-keys.ts` is what now refuses that sentence in a doc.

```ts
// apps/web/http.ts — module scope. The app load imports every `apps/*/*.ts`, so this runs
// before any listener binds; `apps/web/server.ts` and `prerender.ts` are entry points and
// are deliberately NOT imported, so the call may not live in either.
import { configureHttp, DEFAULT_RATE_LIMIT } from '@ultimat3/http';

configureHttp({
  requestTimeoutMs: 120_000,
  bodyLimitBytes: 8 * 1_048_576,
  maxInflight: 2_000,
  cors: { origins: ['https://app.example.com'], credentials: true },
  csrf: { mode: 'origin' },
  rateLimit: {
    // The WHOLE table, never a patch: `buckets` replaces the default one rather than merging
    // into it, and a name nothing declares falls through to a built-in 120 / 2.
    buckets: {
      ...DEFAULT_RATE_LIMIT.buckets,
      login: { capacity: 5, refillPerSecond: 0.01 },
      tenant: { capacity: 5_000, refillPerSecond: 100 },
    },
    tenantBucket: 'tenant',
  },
});
```

| field | default | notes |
|---|---|---|
| `basePath` | `'/'` | stripped before matching, on a segment boundary — a mount at `/api` owns `/api` and `/api/…`, never `/apix` |
| `bodyLimitBytes` | `1_048_576` | enforced **while** the body streams, so a `transfer-encoding: chunked` payload is cancelled the instant the running total passes it |
| `requestTimeoutMs` | `30_000` | `0` disables. Bun's socket `idleTimeout` is derived from it — `ceil(ms / 1000) + 2` s, `0` (off) for no deadline or one past Bun's 255 s — so a handler silent for longer than Bun's own 10 s default is no longer cut (`As of 27.16.0`; it was, whatever this said). At most `2_147_483_647` (the longest a timer holds, ~24.8 days) — more is `X_CONFIG_INVALID`, where it used to arm a 1 ms timer and 504 every request. A caller may only **shorten** it, with `x-request-timeout-ms`; an ask above that ceiling is ignored. The framework's own typed clients send what is LEFT of the current request's budget |
| `maxInflight` | `1_000` | `0` disables. Past it a request is shed `X_OVERLOADED` **before** any work — no route match, no auth, no body |
| `slowRequestMs` | `1_000` | a request at least this long writes one `http.request.slow` warning; `0` writes none |
| `slowRequestMsByRoute` | `{}` | the same figure for one route, keyed by the pattern the line prints as `http.route`: `{ '/v1/events': 0 }` for a long poll, which waits on purpose. A pattern the server does not mount is `X_CONFIG_INVALID`. `As of 2026-12` |
| ~~`drainTimeoutMs`~~ | — | **Deleted in 25.0.0.** A second drain budget for the `web` role alone; `drain.deadlineMs` is the one budget for every role. Passing the key to `configureHttp` or `defineHttpConfig` is `X_CONFIG_INVALID` naming `drain.deadlineMs` |
| `cors` | `origins: []`, `credentials: true` | `origins: ['*']` with `credentials: true` is `X_CORS_CONFIG_INVALID` at boot — no browser accepts the pair. So is `'null'` in `origins`, with or without credentials: every sandboxed iframe sends it, and `URL.parse('localhost:3000').origin` writes it. `['*']` without credentials still answers it |
| `csrf` | `mode: 'origin'` | `'origin' \| 'off'`. `mode: 'token'` is deliberately not shipped. `'origin'` judges every unsafe request that carries browser evidence (`Origin` or `sec-fetch-site`), signed in or not — a forged sign-in is a forged write. Exempt: an `Authorization: Bearer` header (a cached Basic, Digest or Negotiate credential is ambient and judged like the cookie), and an anonymous request carrying neither header (a webhook, a server-to-server call). `Origin: null` proves nothing: every sandboxed iframe sends it |
| `trustClientCertHeader` | `false` | read Envoy's `x-forwarded-client-cert` into `ctx.peer`. Its own declaration: `TRUSTED_PROXY_HOPS` says the proxy appends to `x-forwarded-for`, not that it strips a certificate header the client sent. Read at the same hop index, so it does nothing while no proxy is trusted |
| `healthDetailPeers` | `['loopback']` | who `/healthz` and `/readyz` tell more than `{ state, ready, role }`. Each entry is an address class (`loopback`, `private`, `link-local`, `ula`, `cgnat`, `unspecified`, `reserved`, `public`) or one IP literal; anything else is `X_CONFIG_INVALID`. `[]` tells nobody. Behind a trusted proxy the forwarded caller must be listed as well as the socket. The `sync` role's own listener reads the same list; it trusts no proxy, so a request carrying `Forwarded` or `X-Forwarded-For` gets the verdict only |
| `security` | HSTS off until https is affirmed, CSP report-only in dev | `security.csp.extend` merges **per directive** with the boot's own hashes, so admitting a CDN source does not evict the hydration runtime's and lock every island out. `connect-src` is `'self' blob:` — no bare `ws:`/`wss:` (a socket to any host); a sync node on another origin (`SYNC_URL`) is added by that origin alone (`As of 22.6.0`). `security.hsts` merges key by key: `{ preload: true }` alone opts into preload over the two-year default, `null` sends none |
| `locale` / `tz` | header + cookie names | it decides WHERE the request's locale and zone are read from; `@ultimat3/i18n` and `@ultimat3/time` decide what they mean |
| `rateLimit` | `enabled`, `buckets`, `defaultBucket`, `tenantBucket: null` | `scope` is boot-owned (below). `tenantBucket` names a bucket a whole tenant spends **beside** the caller's own; a name `buckets` does not declare is `X_RATE_LIMIT_TENANT_BUCKET_UNKNOWN` at boot. A request that fails `auth: 'required'` spends `defaultBucket` under one key per client address, across every route — the 401 leaves before the `rate-limit` stage, so it is metered there or nowhere. Once that allowance is spent, the address is refused `X_RATE_LIMITED` on every required route **before** `authenticate` runs — a valid credential included, so a right guess cannot be told from a wrong one — until it refills (`As of 2026-10`). The `assets` bucket (built files: 2,000 at once, 200 a second) is counted per client address in each process's memory, whatever store is installed (`As of 2026-12`) |

**Seven keys plus `rateLimit.scope` are boot-owned, and writing one is a compile error** — `AppHttpConfig` is `Omit<HttpConfigInput, BootOwnedHttpKey | 'rateLimit'>` with `rateLimit` re-added minus `scope`, so the refusal is `TS2353` at the call and never a value silently discarded at every boot:

| boot-owned key | what decides it |
|---|---|
| `port` / `hostname` | `PORT` and the role's binding |
| `dev` | `x dev`, or `ULTIMATE_ENV` |
| `buildId` | `BUILD_ID`, stamped by `x build` |
| `signInPath` | `auth.signInPath` in `app.config.ts` |
| `trustProxy` / `trustedProxyHops` | `TRUSTED_PROXY_HOPS` in the environment — one image runs behind an ingress in one cluster and behind nothing on a laptop, so an app that hardcoded it would be wrong in one of the two |
| `rateLimit.scope` | the store the boot installed. A literal here would be a second declaration quietly contradicting it, and `assertRateLimitScope` compares exactly those two halves |

An **embedder** that builds its own server — `httpServer({ routes, config: defineHttpConfig({ … }) })` — passes the whole `HttpConfigInput`, boot-owned keys included, and owns every consequence: that is the one path on which `X_RATE_LIMIT_SCOPE_UNSET` and `X_TRUST_PROXY_UNSET` are reachable.

## SEO settings versus Lighthouse thresholds

**`site` and `seo` are supported `app.config.ts` blocks.** See the [site and seo reference](#site-and-seo) above for the origin, robots groups and sitemap options, and [SEO](SEO) for generated SEO behavior.

**Lighthouse thresholds are not shipped**, `As of 2026-10`: there is no `seo.lighthouse` configuration or Lighthouse threshold gate. The supported robots and sitemap settings do not configure performance scoring. For the shipped per-route JavaScript byte budget, see [budgets](#budgets).

## `budgets`

**Not an `app.config.ts` block.** There is no `budgets` key on `AppConfigInput` and no per-surface default table. A budget is declared **per route**, as `budget` on `defineRoute` — `RouteBudget` in [`packages/render/src/route.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/render/src/route.ts):

**Two keys, `As of 2026-08-24`**, and both are optional:

| field | type | notes |
|---|---|---|
| `budget.js` | `string` | `'40kb'` — measured from the real bundle graph, not the source size. The one budget the framework weighs: `x build --target static` writes a `jsBytes` per prerendered route into `.x/build-stats.json`, counted off the emitted document's own `<script>` tags, and the `budgets` step compares against that |
| `budget.params` | `Record<string, string>` | `As of 2026-11`: the values `x build --target static` renders a route with path params at, only to weigh it — for a route that cannot declare `prerender()` (`render: 'ssr'` / `'stream'`). One non-empty string per param of the path, no others; refused beside `prerender` and on a path with no params (`X_ROUTE_MODE_INVALID`). Name a row the app's `dev` seeds write, or the page is weighed in its not-found state and the build says so. Projected as `budgetParams` on the route descriptor |
| `budget.query` | `Record<string, string>` | `As of 2026-12`: the query every weighing of the route asks with, for an island only `?edit=1` shows. Beside `params`, beside `prerender`, or alone. Refused on a `static` route and for a parameter an `isr` route does not list in `revalidate.query` (`X_ROUTE_MODE_INVALID`). Projected as `budgetQuery` |
| ~~`budget.lcp`~~ | — | **Deleted**, with `budgetLcp` on the route descriptor, the `lcp` in `x routes --json` and `x.manifest.json`, and `lcpMs` in `.x/build-stats.json`. Nothing in the framework observes a paint — the build emits static HTML — so it was published and never weighed. A route still declaring it is a type error, and `registerRoute` refuses one that arrives by a cast (`X_ROUTE_MODE_INVALID`). Migration: delete the key |
| ~~`budget.css`~~ | — | **Deleted in 12.0.0**, with `budget.cls` and `budget.tbt`. All three were declared on the route contract for four majors, flattened away by `registerRoute` — which projects a budget to `budgetJs` and nothing else — and read by no consumer anywhere, so `budget: { cls: 0.1 }` was accepted, normalised, stored and ignored while `x verify`'s `budgets` step, the one thing that exists to enforce a budget, reported green. Deleted rather than wired, for `pwa.installPrompt`'s reason: the measuring half does not exist either. Migration: delete the key |
| ~~`budget.cls`~~ | — | as above |
| ~~`budget.tbt`~~ | — | as above. A new budget key is now a **build error** until the descriptor projects it: `_EveryBudgetKeyIsProjected` in [`packages/render/src/type-pins.tsx`](https://github.com/developerz-ai/ultimate/blob/main/packages/render/src/type-pins.tsx) derives `'js'` from `RouteDescriptor`'s own `budgetJs`, so neither side can move alone |

A declared budget with no measurement is itself a failure (`X_BUDGET_UNMEASURED`), never a pass — a route that clears the gate without being weighed is the false green axiom 5 exists to prevent — and the finding names the import chain that blew it, because "your bundle got bigger" is not actionable for a human or an agent. What `x build --target static` weighs, `As of 2026-12`: a `static` route at its own path, or at each path its `prerender()` lists; any other route that declares a budget is rendered in memory as the measurement actor, only to weigh it — at its own path when it has no params, at its `prerender()` paths (`isr`), or at its `budget.params` (`ssr`, `stream`). An `ssr` or `stream` route with params and no `budget.params` cannot be weighed: the build reports it as unweighable, naming the `budget.params` edit, and the `budgets` step prints it and raises no finding. A route weighed in a state that is not the page's (its `load` answered not found, or an island it declares was absent and takes it over budget) keeps its row and is printed as an `X_BUDGET_UNMEASURED` warning, `As of 2026-12` ([Budgets](Routes-And-Render-Modes#budgets)). The **0 kb JS baseline on `site/`** is not a default in a table: a `site/` route off `hydrate: 'never'` with no `budget.js` is refused at registration, which is structural rather than aspirational.

The precache warning is its own number and not a budget: `DEFAULT_PRECACHE_WARN_BYTES` is 5 MiB, overridable per build as `warnBytes` ([`packages/pwa/src/precache.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/pwa/src/precache.ts)).

## `mail`

The transport is selected by **environment**, like every other external service — an unset
variable means the embedded default, so the same image deploys everywhere and no credential is ever
committed. The `app.config.ts` block says only what the chosen transport keeps:

```ts
mail: { retainMime: { maxBytes: 262_144 } },
```

| field | type | default | notes |
|---|---|---|---|
| `mail.retainMime` | `boolean \| { maxBytes?: number }` | `false` | **read** by `x dev` and the container at boot, handed to `selectMailDriver`: the SMTP and SES transports keep the exact MIME bytes they sent, on `SendResult.mime`. `true` is mail's default cap (`DEFAULT_RETAIN_MIME_MAX_BYTES`, 256 KiB); a message over the cap keeps its digest and length only. `maxBytes` must be a whole number above 0 (`X_CONFIG_INVALID` at `defineConfig`) and at most `RETAIN_MIME_CEILING_BYTES` (`X_CONFIG_INVALID` at boot). With `RESEND_API_KEY` selected, any retention refuses the boot: Resend builds the MIME on its own side. The durable `onRetained` callback is code, not config: build it with `selectMailDriver(env, { retainMime: { onRetained } })` — a `MailSelection` — and hand its `.driver` over as the `mail` override in `apps/<app>/runtime.ts` (Runtime overrides, below) |

| env key | selects | notes |
|---|---|---|
| *(none set)* | memory | caught, never sent; the `/_x` mail panel reads this outbox |
| `SMTP_URL` | SMTP | `smtps://user:pass@host:465`, or `smtp://host:587` for STARTTLS |
| `RESEND_API_KEY` | Resend | one `POST /emails` per message, with an `Idempotency-Key` |
| `SES_REGION` | Amazon SES | one SES v2 `SendEmail` with the raw MIME, SigV4-signed, no SDK |
| `SES_ACCESS_KEY_ID` | — | SES only, required with `SES_REGION` |
| `SES_SECRET_ACCESS_KEY` | — | SES only, required with `SES_REGION` |
| `SES_SESSION_TOKEN` | — | SES only, optional: temporary credentials |
| `SES_ENDPOINT` | — | SES only, optional: a VPC endpoint or a local stand-in. Default `https://email.<region>.amazonaws.com` |
| `SES_CONFIGURATION_SET` | — | SES only, optional: the configuration set that publishes delivery events |
| `MAIL_FROM` | — | required by SMTP, Resend and SES; the memory and unconfigured drivers do not read it. `Name <addr>`; also the envelope sender and the `Message-ID` domain |
| `MAIL_POOL_SIZE` | — | SMTP connections open at once. Default `4`, whole number ≥ 1 |
| `MAIL_TIMEOUT_MS` | — | SMTP only: the deadline for any single read or write. Default `30000`, whole number from 1 to 2147483647 (the most a timer holds); anything else is `X_CONFIG_INVALID` at boot |

The list is `MAIL_ENV_KEYS` in `packages/mail/src/driver-env.ts`, `As of 2026-10`. More than one of
`SMTP_URL`, `RESEND_API_KEY` and `SES_REGION` is `X_CONFIG_INVALID`: a process delivers through
exactly one transport, and picking a winner would send half of an operator's mail the wrong way.
A transport without `MAIL_FROM` is refused at boot rather than on the first send.

`x dev` prints which one it installed — `mail=embedded`, or `mail=external(smtp via SMTP_URL)`.
The env **key** is reported, never its value, because `SMTP_URL` carries a password.

## `assets`

Whether a web pod keeps earlier builds' hashed files reachable across a deploy. Off unless declared:

```ts
import { defineConfig } from '@ultimat3/core';

// `deploys` is a disk from the app's `defineStorage({ disks })`
export const config = defineConfig({
  name: 'my-app',
  assets: { retain: { disk: 'deploys', builds: 3 } },
});
```

| field | type | default | notes |
|---|---|---|---|
| `assets.retain` | `{ disk: string; builds: number }` | absent | **read** by the container's web role at boot (`retainBuildAssets`, `packages/cli/src/retained-assets-boot.ts`): it publishes its `/styles`, `/islands`, `/_x/assets` and `/assets` files to `disk` under `x-build-assets/<name>/<environment>/` before `/readyz`, and every asset route answers a miss a retained manifest names from it. Absent: each pod serves only what it built. `x dev` never publishes. Details: [Deployment](Deployment#hashed-assets-across-a-deploy--assetsretain) |
| `assets.retain.disk` | `string` | — | a disk from the app's `defineStorage({ disks })`. Empty is `X_CONFIG_INVALID` at `defineConfig`; a name the app did not declare is `X_CONFIG_INVALID` at boot |
| `assets.retain.builds` | `number` | none | how many builds' files stay at least, newest first; a build replaced less than 24 h ago stays past the count (`As of 2026-12`). No default — the window is the app's. A whole number ≥ 1, else `X_CONFIG_INVALID` |

## `storage`

**Not an `app.config.ts` block.** There is no `storage` key on `AppConfigInput`. Storage is `defineStorage()`, called from `app.config.ts`, and it declares **named disks** (Laravel's model) rather than a driver and a bucket — so `disk('uploads').put(…)` never changes when `local` becomes `s3`:

```ts
import { defineStorage, localDriver } from '@ultimat3/storage';

defineStorage({ disks: { uploads: localDriver({ root: '.storage/uploads' }) } });
```

| `defineStorage` key | shape | notes |
|---|---|---|
| `disks` | `Record<string, StorageDriver>` | required and non-empty. Drivers are `localDriver({ root })` and `s3Driver({ … })` (`Bun.s3`) |
| `default` | `string` | the disk `disk()` resolves with no name. Defaults to the first declared disk; naming one that is not declared is `X_CONFIG_INVALID` |

Two disks may not share one driver **instance**: a driver learns its disk name at boot (`registerAs`) and mints signed URLs under it, so one instance told two names would 404 every URL it wrote under the first. Two disks over one root are two `localDriver()` calls. There is no `storage.dir` and no `storage.bucket` field.

## `otel`

**Not an `app.config.ts` block.** Tracing is **always on, not a flag**, and the wire is configured by the standard OpenTelemetry environment variables — which is what lets a collector be attached to a running image without a rebuild:

| var | notes |
|---|---|
| `OTEL_SERVICE_NAME` / `OTEL_RESOURCE_ATTRIBUTES` | the service identity: name `OTEL_SERVICE_NAME` › `service.name` in the attributes › `app.config.ts`'s `name`; version `service.version` in the attributes › the build id › `APP_VERSION` → [Observability](Observability#the-service-identity) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP/HTTP **JSON** only, port `:4318`. Absent = spans still recorded, exported nowhere. Invalid → `X_OTLP_ENDPOINT_INVALID` |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `..._METRICS_ENDPOINT` | per-signal override |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | anything but `http/json` → `X_OTLP_PROTOCOL_UNSUPPORTED`, naming `:4318`. gRPC (`:4317`) needs HTTP/2 and protobuf and is out of scope |
| `OTEL_EXPORTER_OTLP_HEADERS` | `OTEL_EXPORTER_OTLP_TRACES_HEADERS` / `..._METRICS_HEADERS` REPLACES it for that signal. Percent-decoded, so `%zz` is `X_OTLP_HEADERS_INVALID` rather than a bare `URIError` at exporter construction. The header **key** appears in the cause and the fix; the **value** never does — it is the collector's credential |
| `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG` | read at the **first span**, never at module scope. `parentbased_always_on` takes no arg and ignores one. `configureTelemetry({ sampler })` is the programmatic form |

An empty `spanId` means "no inbound decision" and every reader honours it: a synthesised parent used to make the ratio sampler inherit a bit nobody sent, which exported **every HTTP root span at every ratio**.

## `notify`

Retention for `x_notify_inbox`, whose window the framework leaves to the app, as it does for
[`x_admin_audit`](#admin). Neither table expires rows by default. Bookkeeping such as an idempotency
key, a rate-limit bucket, an auth challenge or a delivery claim has a finite job. An inbox row is a
message a person has not read yet, and when that disappears is a product decision (axiom 8).

| field | type | default | notes |
|---|---|---|---|
| `notify.inboxReadRetentionMs` | `number` | — | age of a row's `read_at`. A read row ages from when it was **read**, never from when it arrived |
| `notify.inboxUnreadRetentionMs` | `number` | — | age of an unread row's `created_at`. Setting this deletes messages nobody has read |

**Absent means never swept, and that is the default for both.** The failure mode of keeping rows is
a table that grows; the failure mode of guessing a number is a notification the recipient never got
to read. Two windows rather than one because the objection is specifically about *unread* messages —
an app that wants read notices gone in a month and unread ones kept forever writes exactly that:

```ts
notify: { inboxReadRetentionMs: 30 * 24 * 60 * 60 * 1000 }
```

Milliseconds and not a duration string: `DurationInput` lives in `@ultimat3/jobs` (tier 3) and
`AppConfig` is tier 0 — the same reason `cache.defaultTtlMs` and `jobs.visibilityTimeoutMs` are
spelled this way. A value that is not a positive finite number is `X_CONFIG_INVALID` at boot; zero
is refused rather than read as "immediately", because a sweep at age 0 is an inbox that silently
receives nothing.

**The sweep only runs against the Postgres inbox.** `postgresInboxStore` carries `purgeBefore`; the
memory inbox does not, and a boot that installed the memory one — or no inbox at all — sweeps
nothing and logs nothing. Installing the store is `notifyStores:` in `apps/<app>/runtime.ts`; the
framework applies the DDL either way.

**`x_notify_deliveries` has no config key**, deliberately. Its window is
`postgresDeliveryLedger({ executor, windowMs })`, stated beside the statement that reads it, and it
must **never be shorter than your idempotency window**: a job replayed inside the idempotency window
against a claim that has already been purged claims cleanly and sends the notification a second
time. Pass `idempotency.windowMs` and the two cannot disagree.

**`x_notify_digests` has no config key either.** A digest window is deleted by its own flush; the
sweep takes only a window CLOSED longer than `postgresDigestStore({ executor, retentionMs })` ago —
a week by default, longer than any flush's retries — which is a window whose flush dead-lettered on
a slot that never digests again. Up to 50 batches of 1,000 rows per hourly pass.

## `admin`

As of 2026-12, the opt-in retention target applies these optional positive safe integer millisecond
windows to `x_admin_audit` on the boot's Postgres database, through hourly `x.purge` or the fallback
sweep without workers or schedulers. No `admin` settings means every audit row is kept.

| field | default | applies to |
|---|---|---|
| `admin.auditRetentionMs` | unset | Unclassified rows and any class without an override |
| `admin.humanAuditRetentionMs` | unset | Human rows, replacing the shared window |
| `admin.machineAuditRetentionMs` | unset | Machine rows, replacing the shared window |

An override replaces the shared window whether shorter or longer. With no applicable window,
the row is kept. For a machine-only 30-day window, use
`admin: { machineAuditRetentionMs: 2_592_000_000 }` and omit the other keys. See
[audit actor classification and legacy rows](Admin-Dashboard#retention).

## `ai`

One live field, and `ai.mcp` is where the app's own MCP surface is configured — there is no top-level `mcp` block.

| field | type | default | notes |
|---|---|---|---|
| `ai.mcp.expose` | `boolean` | `true` | the app's own MCP surface. Actions still opt in per action `mcp.expose` |
| ~~`ai.mcp.path`~~ | — | — | **Deleted in 25.0.0**, refused with `X_CONFIG_INVALID`. Endpoint #0 mounted here while every other endpoint mounted at its own `defineAppMcp({ path })`, so the two could disagree. Now every endpoint, #0 included, mounts at its own `defineAppMcp({ path })` (default `/mcp`). Migration: delete the key; if it wasn't `/mcp`, move it to the first `defineAppMcp({ path })` in `apps/<app>/mcp.ts` |
| ~~`ai.modelEnv`~~ | — | — | **Deleted in 8.0.0.** It named the env key holding the model id "so no model string is baked into the image", and its only reader was `defineConfig`'s own merge: `@ultimat3/ai` reads env for API keys only, and the model was a compile-time default (`DEFAULT_MODEL`, itself deleted in 25.0.0 — an app names its model on the prompt or on `llm({ model })`). The one thing the key existed to prevent is what it delivered. Refused at boot since 25.0.0 (`ai.modelEnv was removed in 8.0.0`). Migration: delete the key and pass `model`, reading your own env key if you want one |

`ai.models`, `ai.fallback`, `ai.cache` and `ai.budget` are per-`llm()` declarations, not config ([MCP and AI](MCP-And-AI)). i18n has no config block either: `defineCatalogs({ default, locales })` is the whole surface.

## `time`

```ts
import { defineConfig } from '@ultimat3/core';

export const config = defineConfig({ name: 'my-app', time: { detect: true } });
```

| Key | Type | Default | Effect |
|---|---|---|---|
| `time.detect` | `boolean` | `false` | **read** by `x dev` and the container's web role: on, every `app/` document carries a 153 B inline script (admitted by its CSP hash) writing `x_timezone_detected` from the browser's `Intl` zone, which `@ultimat3/http` reads as the lowest-ranked zone source. Never on `site/`. A non-boolean → `X_CONFIG_INVALID` |

No default zone is a key here, and none ever is: the process default is `configureTime({ defaultZone })`, and every format call names its zone → [Timezones and dates](Timezones-And-Dates).

## `outbound`

The app-wide egress proxy: every `outbound()` call with no `proxy` of its own goes through it, the framework's senders and the AI providers included → [Outbound HTTP](Outbound-HTTP#the-app-wide-proxy-outbound-in-appconfigts). `As of 2026-11`.

```ts
import { defineConfig, defineEnv } from '@ultimat3/core';

export const env = defineEnv({
  EGRESS_PROXY: { type: 'url', required: false, secret: true, description: 'The egress proxy.' },
});
export const config = defineConfig({
  name: 'my-app',
  outbound: { proxy: env.EGRESS_PROXY, direct: ['svc.cluster.local'] },
});
```

| Key | Type | Default | Effect |
|---|---|---|---|
| `outbound.proxy` | `string` (`http:`/`https:` URL) | unset — every call dials as it says | **read** by the container boot and, `As of 2027-01`, by `x dev` (`configureOutboundProxy`): leave its variable unset on a machine that cannot reach the proxy. A call's own `proxy` wins; `proxy: () => undefined` dials direct. Any other scheme, or not a URL → `X_CONFIG_INVALID`, the value never echoed. A credential rides the URL: take it from the env, never a literal. `x config show` hides its whole userinfo (a token as the user included). A plain-`http:` target the proxy carries crosses it in cleartext, `Authorization` and SigV4 included: the first use per host logs one `ultimate outbound proxy cleartext` warn line (host and port only) naming `outbound.direct` — routing is not changed for you |
| `outbound.direct` | `string[]` (bare host names, IP literals) | `[]` | hosts never sent through the proxy, each with every name under it, per label. `localhost`, `*.localhost` and loopback are always direct. A scheme, path, port or `*` → `X_CONFIG_INVALID` |

## `drain`

How a SIGTERM'd process leaves: `DrainConfig` in [`packages/core/src/config-health.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/core/src/config-health.ts). The production boot applies it to **every role** (`lifecycleForRole`, `packages/cli/src/serve-boot.ts`), not only to the web server.

| field | type | default | notes |
|---|---|---|---|
| `drain.readinessGraceMs` | whole ms, `0`–`60000` | `0` in `development`/`test`, `5000` everywhere else (a process naming no environment included) | `/readyz` answers 503 for this long with the listener still open, so endpoints stop routing here before it closes. `web` and `sync` only: every other role drains with no grace |
| `drain.deadlineMs` | whole ms, `1`–`3600000` | `25000` | the drain budget, after the grace: the time in-flight requests and a **running job** have to finish on a deploy before the lifecycle abandons the rest (`X_SHUTDOWN_TIMEOUT`). Raise it for long jobs. `NaN`, `Infinity`, a fraction, `0` or more than an hour is `X_CONFIG_INVALID` naming the key — past an hour, the job belongs in more steps. `As of 2026-10-05` |
| `drain.workerDeadlineMs` | whole ms, `1`–`86400000`, or unset | unset | `ROLE=worker`'s budget **in place of** `drain.deadlineMs`, for a job that must finish rather than be cut off and replayed and may run past the hour — a bank login, a payment. Also what bounds a retire (SIGUSR2) that a SIGTERM lands in. Unset: the worker drains on `drain.deadlineMs` like every role. More than a day is `X_CONFIG_INVALID` naming the key. `As of 2026-10` |
| `drain.workerRetireMs` | whole ms, `0`–`86400000` | `3600000` | how long a retiring worker may finish what it holds on a Kubernetes rollout or scale-down, aborting nothing; `0` turns it off. An idle worker exits at once. A job's `timeout` over it reds `x verify` (`X_JOB_OUTLASTS_DRAIN`) → [Deployment](Deployment#retiring-a-worker-before-sigterm) |

```ts
import { defineConfig } from '@ultimat3/core';

export const config = defineConfig({
  name: 'postly',
  // A report job runs up to 8 minutes; a deploy lets it finish.
  drain: { deadlineMs: 600_000 },
});
```

The platform's own kill timer must outlast the sum, or SIGKILL truncates the drain:

| Rung | Who sizes it | Rule |
|---|---|---|
| Helm | `x deploy --method helm` passes `drain.deadlineSeconds`, `drain.workerDeadlineSeconds`, `roles.worker.retireSeconds` and `drain.readinessGraceSeconds` from this section; the chart derives each role's `terminationGracePeriodSeconds` | preStop (web/sync, 1.30+) + grace (web/sync) + deadline (the worker's: `workerDeadlineSeconds` when > 0) + retire (worker, `roles.worker.retireSeconds`) + 10 s margin |
| Compose | you: `stop_grace_period` in `docker-compose.prod.yml` | ≥ grace + deadline + 10 s (`40s` ships, for the defaults); the worker service's ≥ `workerDeadlineMs` + 10 s when declared — the worker drains with no grace |

```ts
import { defineConfig } from '@ultimat3/core';

export const config = defineConfig({
  name: 'banks',
  // A bank run takes up to 2 h and must never re-login: the worker waits it out on a deploy.
  drain: { deadlineMs: 25_000, workerDeadlineMs: 7_500_000 },
});
```

**The boot applies this section after the app's modules load** (`bootRoles`, `packages/cli/src/serve-boot.ts`), so a `configureLifecycle({ deadlineMs })` an app makes at import time or before `serveApp` is overwritten by it — `drain.deadlineMs` always has a value (its default). Declare the budget here, never in code.

**`drain.deadlineMs` is the only drain budget, on every role, `web` included** — the worker's alone may be `drain.workerDeadlineMs`. `http.drainTimeoutMs` re-set it on the `web` role after this section was applied; 25.0.0 deleted it, and a `configureHttp({ drainTimeoutMs })` is refused `X_CONFIG_INVALID` with the `drain: { deadlineMs }` edit.

## Runtime overrides — `apps/<app>/runtime.ts`

The one place a deployment hands the framework a driver, a middleware or a plain route. Not a
config key: an object, exported as `runtime` from `apps/<app>/runtime.ts`. `x dev` reads it, and so
does `runRole` (the container boot) when its caller passed none — one chain in development and in
production, never two.

```ts
// apps/web/runtime.ts
import type { RuntimeOverrides } from '@ultimat3/cli/serve';
import type { Middleware } from '@ultimat3/http';

// `ctx.headers` is merged into whatever response the route produces.
const servedBy: Middleware = (request, ctx, next) => {
  ctx.headers.set('x-served-by', 'web');
  return next(request, ctx);
};

export const runtime = { middleware: [servedBy] } satisfies RuntimeOverrides;
```

Every field is optional, and every field **replaces** the default the environment would have
picked — it never sits beside it. The type is `RuntimeOverrides` (`packages/cli/src/runtime-overrides.ts`).

| Field | Replaces |
|---|---|
| `jobs` | the queue driver every enqueue and every claim uses; installed as the ambient driver too, so the boot refuses a process where the two disagree |
| `storage` | the `S3_ENDPOINT` / embedded-disk decision, whole: disks, default disk and all |
| `mail` | the `SMTP_URL` / `RESEND_API_KEY` / `SES_REGION` selection |
| `transport` | the `NATS_URL` selection. Arrives connected and is **not** closed on stop — whoever built it owns its socket |
| `purge` | the `CLOUDFLARE_*` / `FASTLY_*` selection behind the `cdn` cache tier |
| `rateLimitStore` | the Postgres store the boot installs over its own pool. The store's scope decides `rateLimit.scope`; a `'process'` store is legal and warned about — every limit then applies once per replica |
| `isrStore` | the per-process memory store for regenerated ISR pages (one per replica, so a purge tag reaches one of them) |
| `middleware` | nothing — prepended to the request pipeline, outermost first |
| `routes` | nothing — plain HTTP routes at paths no primitive projects to (an OAuth token endpoint, a feed with its own content type; every declared `webhookReceiver()`'s are mounted beside them without a line here), mounted after the framework's routes and before the pages, through the whole pipeline |
| `images` | `builtinImageDriver`, the `/media/*` transform |

The adapter ports (`ADAPTER_PORTS` in `@ultimat3/core`) are fields of the same object; `x new` writes each as a commented line. A `sync` socket is authenticated by the app's own `configureAuthenticator(fn, { credentialTtlMs })` — `syncAuthenticate` was deleted in 31.0.0.

### What middleware can and cannot see

| Rule | Why |
|---|---|
| middleware wraps a **matched** route only | the router runs first (`packages/http/src/stages.ts`). An unmatched path is answered `404` (or `405` with `allow`) before any middleware runs, so middleware cannot rewrite, redirect or serve a URL that no route declares |
| a redirect from a path nothing serves needs a route | declare a page at the old path that answers the redirect, or add one to `runtime.routes`. `api/` holds no route file: it is actions and queries only ([Project layout](Project-Layout#surfaces)) |
| `/healthz` and `/readyz` never reach it | they are answered by the listener before the pipeline, so a draining or rate-limited process can still say what it is doing |
| a `/<locale>/` prefix is stripped before the match | middleware sees the route the stripped path matched, never the prefix as a route of its own |

Routes, their files and their render modes → [Routes and render modes](Routes-And-Render-Modes).

## Env vars

One typed schema, declared with `defineEnv` at module scope **in `app.config.ts`**, validated at boot. There is no `env.ts` — the one config file is also the one env gate. A missing or malformed key fails in **~40ms** with `X_ENV_MISSING`, every offender named in one error — never a 500 an hour later.

| var | roles | required | notes |
|---|---|---|---|
| `ROLE` | all | no — default `web`, as is empty or blank | exactly `web \| sync \| worker \| scheduler \| migrate \| replicator`. There is no `all`. Invalid → `X_ROLE_UNKNOWN` from the production boot path, `X_ROLE_INVALID` from `resolveRole()` in `@ultimat3/core` |
| `PORT` | `web`, `sync` | no — default `3000` | the TCP port the role binds. Non-decimal (`0x1F90`, `8e3`, `+80`) or outside 0–65535 → `X_PORT_INVALID`, refused rather than defaulted past, because a web role that quietly bound 3000 fails the platform's health probe with nothing in the log that names the cause |
| `HOST` | `web`, `sync` | no — default `0.0.0.0` | the interface the role binds, and its metrics endpoint with it. Empty or whitespace is the default. `127.0.0.1` inside a container is unreachable through a port mapping and reachable only where the container shares the host's network namespace (`--network host`, a sidecar, `ssh -L`) — what an app that admits one implicit actor without a login wants. `runRole({ hostname })` overrides it, as `port` overrides `PORT` |
| `ULTIMATE_ENV` | all | no — default `development` | `development \| test \| staging \| production`, read by `resolveEnvironment()`. `NODE_ENV` is a fallback only, and is never policed |
| `DATABASE_URL` | all | yes | |
| `DATABASE_POOL_MAX` | all | no — unset is the role's profile | the pool's `max`, per container. A `worker`'s default is its job slots + 3 (Σ `jobs.concurrency` over its queues, capped by `jobs.maxInFlight`): the registry announce, the lease heartbeat and the outbox claim each need a connection while every slot is busy. Set below slots + 3 on a worker: kept, and one `db.pool.below_concurrency` warning, `X_DB_POOL_BELOW_CONCURRENCY`, fix `export DATABASE_POOL_MAX=<slots + 3>` — never a refusal. `As of 2026-12`; before, a worker's 8 equalled the default 8 slots and starved all three (`X_DB_POOL_EXHAUSTED`, then `jobs.worker.announce-failed`). A supervised worker container (`ULTIMATE_PROCESSES` > 1), unset: each child gets its OWN slots + 3 — `{ a: 1, b: 1 }` over 2 children is 5 and 3, not 4 and 4; set: split evenly, each child handed its `childShare` and judged against its own share of the slots + 3 ([connection arithmetic](https://github.com/developerz-ai/ultimate/blob/main/docs/ops/04-datastores.md#connection-arithmetic)). Not a positive integer: refused at boot |
| `DATABASE_POOLER` | all | no — unset is a direct connection, or a pooler that forwards `options` | `As of 2026-11-02`: `session` or `transaction`, the pooler in the path. Set, the client sends neither bound as libpq `options` and the role's bounds move to `alter role`. `transaction` refuses `migrate` and `replicator` (`X_DB_POOLER_SESSION_REQUIRED`); another value refuses the boot (`X_ENV_MISSING`) — see [Deployment](Deployment.md#through-a-connection-pooler) |
| `DATABASE_REPLICA_URL` | all | no — unset is one pool | `As of 2026-08-24`: a read-only standby. Set it and `baseClient()` builds a primary + replica client; unset and the client is byte-identical to the single-pool one. Setting it moves the plain reads of every request to the standby — see [Read replicas](#read-replicas) |
| `APP_URL` | `web`, `sync` | yes | the canonical origin. An app-read key, not a config field — declare it in `defineEnv`. On `sync` it is also the page origin the node admits a socket from: the node compares the handshake's `Origin` exactly (scheme, host, port), and a declared `APP_URL` is the WHOLE list — the origin the node was reached on is admitted only when none is declared. So it must be RIGHT wherever it is set, and set wherever host or port differ — the Compose rung (page on `:3000`, socket on `:3001`, where the shipped compose file requires it), a `SYNC_URL` on another host. The Helm chart sets it on the sync role from `ingress.host`. Undeclared behind a TLS proxy on the same host and port, a node reached over plain http admits that host's `https` spelling too. `x dev` adds its own web role's origin (and its `localhost`, `127.0.0.1`, `[::1]` spellings) to a declared one, and keeps admitting the origin it was reached on, so `x dev --port 4000` and a forwarded host (a Codespace, a tunnel) beside `APP_URL=http://localhost:3000` connect; a container adds nothing. A socket refused: `X_SOCKET_ORIGIN_REFUSED`, not `APP_URL`'s origin when one is declared; with none declared, not the origin the node was reached on |
| `SESSION_SECRET` | `web`, `sync` | yes | >=32 chars |
| `ULTIMATE_STATE_DIR` | all, under `x dev` | no — default `<app>/.x` | relocates the whole of `.x/` (the embedded database, the local disk, the dev lock) for one process tree. The e2e step uses it to boot the app on a throwaway database beside a running `x dev` (`packages/cli/src/runtime-bindings.ts`). 21.0.0 |
| `SYNC_URL` | `web` | no — unset dials `/_x/sync` on the page's own origin | where the page's one socket dials, rendered into every document as `<meta name="ultimate-sync">`. Must be `ws://` or `wss://`; anything else is `X_CONFIG_INVALID` at boot. **Required on the Compose rung**, where `sync` is published on its own port with no proxy in front: `SYNC_URL=ws://<host>:3001/_x/sync`. The shipped compose file refuses to start `web` without it. `x dev`, a combined-role container and the Helm chart's ingress all serve `/_x/sync` on the page origin, so they need nothing. `As of 2026-09-22` (21.0.0) |
| `WORKER_QUEUES` | `worker` | no — unset or blank serves `jobs.queues` plus every registered job's queue | comma-separated, trimmed, deduplicated. Set, it is the EXACT list this worker claims — `jobs.queues` and the registered queues are not added (`As of 25.0.0`; documented here before then and read by nothing). An empty entry (`banks,,long`) is `X_CONFIG_INVALID` at boot; an entry that is neither in `jobs.queues` nor a registered job's queue — a typo, or a pattern such as `banks-*`, which is never expanded — is `X_WORKER_QUEUE_UNKNOWN` at worker start (`As of 29.0.0`). See [Splitting queues across Deployments](#jobs) |
| `ULTIMATE_PROCESSES` | `web`, `sync`, `worker` | no — unset, blank or `auto` | `As of 2026-11`: how many processes this production container runs on its one port. `auto` is the container's CPU quota in whole CPUs (1 with none declared), clamped by memory at 256 MiB per process, the pool, per-process state and the platform; a positive whole number is honoured and checked. Anything else is `X_PROCESSES_INVALID`. `x dev`, tests and every environment but `production`/`staging` run one process. Every clamp and refusal: [Processes per container](Deployment#processes-per-container) |
| `NATS_URL` | `sync`, `replicator` | no — unset is in-process fanout | one node only; a second replica shares nothing. Unreachable → `X_TRANSPORT_UNAVAILABLE` at boot, not at readiness |
| `NATS_KV_BUCKET` | `sync` and every presence, device or position user | no, default `x_presence` | JetStream KV for presence and device state. `sync` asserts it on dial; other roles assert it if they access that state. For a new bucket, the stream age is at least the configured presence TTL and 60 seconds. Presence writes are held to the stream's ceiling, asked once a second; selecting a bucket never resizes it. |
| `NATS_RETAINED_KV_BUCKET` | `web`, `sync`, and any `worker`, `scheduler` or other role that reads positions or publishes events that advance them | no, default `<NATS_KV_BUCKET>_retained` | Separate JetStream KV for 24-hour channel positions, revalidated on every read and at most once a second by writes, so a stream edited out of these rules fails a read at once and a write within that second. A feed-only `replicator` does not access it. Use the same effective bucket and NATS account on every position reader and writer; when relying on the derived name, share `NATS_KV_BUCKET` too. Both names match `[a-zA-Z0-9_-]+` and must differ. If presence is `shop` and `shop_retained` already belongs to another app, override with an unused name such as `shop_positions`. Retained streams require `retention: limits` and no finite stream-wide cap unless `discard: new`. Pause and drain writers around stream age edits; metadata checks and publishes are not atomic. |
| `NATS_LEGACY_SUBJECTS` | every role | no — unset is on | `As of 2026-12`: the bridge, on until you turn it off, to nodes from before subjects named their app (32.0 and earlier) (each publish also sent bare, each subscription also on the bare subject). `0`, `false` or `off` once every app on the bus runs 32.1.0 or later; anything else is `X_TRANSPORT_PROTOCOL` at boot. For retained positions, upgrade and drain all `sync` nodes before position readers or writers: old sync nodes lack the equality guard. Keep on until every position reader and writer uses the retained bucket. Upgraded sync nodes refuse equality while on; captures made while on remain non-comparable after disabling it. Do not roll sync back with retained-only writers active. Cutover and Redis cache channel: [Realtime](Realtime#two-apps-on-one-nats-account) |
| `REPLICATION_URL` | `replicator` | no — defaults to `DATABASE_URL` | the connection the WAL is read from; this role must have `REPLICATION` privilege |
| `REPLICATION_SLOT` | `replicator` | no — default `x_replicator` | logical replication slot name |
| `REPLICATION_PUBLICATION` | `replicator` | no — default `x_changes` | the `pgoutput` publication the slot decodes |
| `REDIS_URL` | any tier-3 cache user | if `redis` in `cache.tiers` | |
| `BUILD_ID` | all | set by `x build` | content hash. Never a timestamp, never `latest` |
| `LOG_LEVEL` | all | no — unset or empty is `info` | `trace \| debug \| info \| warn \| error \| fatal \| silent`, lowercase. Any other value — `DEBUG`, `verbose` — is REFUSED at import (`X_INVARIANT`), never read as `info` |
| `TRUSTED_PROXY_HOPS` | `web`, `sync` | no — unset trusts no proxy header | how many proxies **append** to `x-forwarded-for` between the client and this process: 1 for a single ingress or ALB, 2 for a CDN in front of one. Decimal digits, 1–64 (`@ultimat3/http`'s `MAX_PROXY_HOPS`); anything else is `X_TRUSTED_PROXY_HOPS_INVALID`, refused rather than defaulted, because reading the header at the wrong index is trusting a value the client typed. Unset means `ctx.ip` is the socket address, `ctx.peer` is `null` and no inbound `x-request-id` is echoed |
| `OTEL_SERVICE_NAME` | all | no — unset falls to `OTEL_RESOURCE_ATTRIBUTES`, then `name` | `service.name` on every span, log, metric and Sentry event; empty is unset → [Observability](Observability#the-service-identity) |
| `OTEL_RESOURCE_ATTRIBUTES` | all | no | `key=value,…`, values percent-decoded: its `service.name` is used when `OTEL_SERVICE_NAME` is unset, its `service.version` beats the build id (`BUILD_ID`) and `APP_VERSION`. One malformed pair discards the whole variable, with one warn line |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | all | no | the OTLP collector. There is no `otel` config block for it to override — see [`otel`](#otel) |

Rules:

| Rule | Detail |
|---|---|
| Secrets are env or a mounted file | the framework never talks to a vendor secret API ([axiom 7](Home)) |
| `env.X` reads through `defineEnv`'s schema | a declared key that is missing or malformed is `X_ENV_MISSING` at boot, every offender in one error. A `process.env` read outside the schema is a lint error, never a runtime one |
| A refusal names the rule | `CODE is not a non-empty string matching /^[A-Z]{3}$/`, `WORKERS is not an integer >= 1 and <= 10`: the pattern or the bound the value broke, never its type alone. The pattern of a `secret: true` variable is not printed. A `pattern` on a `url` was read by nothing: a value set in the environment that it does not match is now on the `env.unusable` line below, an optional key included, and still reaches the app; the next major refuses the boot. A `default` is not held against the `pattern`. `As of 2026-12` |
| A required string holds a value | one that is only whitespace, or still the `<value>` a fix line prints, boots with ONE `env.unusable` warning (`X_ENV_MISSING`): every such key by name, never by content, once per process, a value from `secrets.enc.json` included. The next major refuses the boot. The value is passed through as it is, so a `default` does not answer it: only an unset or empty key takes the default. A variable whose value may BE whitespace is `required: false` with a `default`, still typed `string`; an optional key is never named. Every other `type` already refuses a blank. `As of 2026-12` |
| `X_CONFIG_INVALID` is env **and** `app.config.ts` | one code for a configuration that cannot boot: what `defineConfig`'s own validation throws — a bad locale or two spellings of one, an unknown time zone, a section or list of the wrong shape (`jobs: null`), a value outside its closed set (`roles`, `jobs.backoff`, `theme.defaultMode`), a switch that is not a boolean (`database.ssl: 'false'`), `jobs.concurrency < 1`, a removed key such as `realtime.transport`, a `cache.tiers` entry the environment cannot supply — and any env **combination** no boot can resolve, thrown by the selector that reads it. Both CDN pairs or half a pair (`selectPurgeDriver`), more than one of `SMTP_URL` / `RESEND_API_KEY` / `SES_REGION`, or a transport with no `MAIL_FROM` (`selectMailDriver`), or `REPLICATION_URL` naming a different host, port or database than `DATABASE_URL` (`selectChangeFeed`) |
| Required where it is needed | `role: 'sync'` (or a list) requires a key only on that role; `required: false, requiredIn: ['staging', 'production']` is optional except in those environments (`ULTIMATE_ENV`, else `NODE_ENV`), so a deploy cannot boot without it and a laptop or test run reads `undefined` (`As of 2026-11`). An environment no reader can name is a deploy: required. A `default` still answers an absent key first, and a `role` still narrows it. `describeEnv` reports it as `requiredIn`. `required: false` is optional everywhere |
| `X_ENV_MISSING` is one key, `X_CONFIG_INVALID` is the shape | absent or malformed key → `X_ENV_MISSING` at the `defineEnv` gate. Keys that each parse but contradict each other → `X_CONFIG_INVALID`. The two never overlap |
| No runtime mutation | config is frozen after `defineConfig`; there is no `setConfig` |
| Same image, all environments | only env differs. That is what makes staging a real rehearsal ([Deployment](Deployment)) |
| An app's own name is not a framework name | `FRAMEWORK_ENV` (`@ultimat3/core`) lists every name the framework reads. An app name on one it reads as a switch or for itself (`OTEL_*`, `TEST_DATABASE_URL`, any `ULTIMATE_*`) is `X_ENV_NAME_RESERVED` in `x doctor`, `As of 31.16.0`: rename it `APP_<name>`. An adapter's settings (`S3_*`, `SMTP_URL`, `CLOUDFLARE_*`) are the contract, never reported: declaring them is how an app configures that adapter |

## The environment — `resolveEnvironment()`

Four names, one env var, and a spelling the framework does not use is a refusal rather than a guess.

```ts
import { isLocal, isProduction, resolveEnvironment, tryResolveEnvironment } from '@ultimat3/core';

declare const someRecord: Readonly<Record<string, string | undefined>>;

resolveEnvironment();                          // 'development' | 'test' | 'staging' | 'production'
resolveEnvironment({ fallback: 'production' });
resolveEnvironment({ env: someRecord });
tryResolveEnvironment() ?? 'development';      // the same, `undefined` instead of the throw
```

| Concern | Behaviour |
|---|---|
| Precedence | `ULTIMATE_ENV` if set and non-empty → `NODE_ENV` **only if it is one of the four** → `fallback` → `'development'` |
| Invalid `ULTIMATE_ENV` | throws `X_ENVIRONMENT_INVALID` — `prod`, `dev` and `preview` are all refusals |
| Invalid `NODE_ENV` | never throws. CI images legitimately set it to anything, so it is a fallback that is silently ignored, not a second gate |
| `isProduction()` | `=== 'production'` |
| `isLocal()` | `development` or `test`. **`staging` is deliberately excluded** — staging is a real rehearsal |
| `tryResolveEnvironment()` | the same resolution, `undefined` instead of the throw — and `undefined` means exactly one thing, an unrecognised `ULTIMATE_ENV`. For a caller that must **answer** rather than fail: `ULTIMATE_ENV` is not in the env schema, so nothing validates it at boot and a `robots.txt` render is routinely its first reader, where a typo would 500 the one response whose body was already going to be `Disallow: /`. It names no fallback of its own; the caller does |

`@ultimat3/core` is the **only** reader of `ULTIMATE_ENV` and `Environment` is the only spelling of a
deploy, `As of 2026-08`. `@ultimat3/seo` exported a second `resolveEnvironment` with its own union
through 1.2.0; as of 2.0.0 it exports neither that nor `SeoEnvironment`, and its `'preview'` is
`'staging'` → [Known gaps](Known-Gaps).

## `.env.example` — a projection, never a second list

```sh
x env example        # writes .env.example from the app's envSchema
```

```ts
import { type EnvSchema, renderEnvExample, ENV_EXAMPLE_PATH } from '@ultimat3/core';

declare const schema: EnvSchema;

await Bun.write(ENV_EXAMPLE_PATH, renderEnvExample(schema));      // '.env.example'
```

`renderEnvExample(schema, { extras })` returns the whole file, deterministic in declaration order. Per key it writes the description, then an annotation line — `required|optional · <type or enum values> · secret · role a/b` — then `KEY=<example>`. **A `secret: true` key's example is always empty**, even when the declaration has a default. `extras` are appended as commented `# NAME=` lines.

**`x env example` writes more than the schema.** After the app's own keys it appends a `# --- Framework` section: the secrets the framework refuses to boot without outside `development`/`test`, whatever `envSchema` declares — `ULTIMATE_CURSOR_SECRET` (cursor signing, `X_CURSOR_SECRET_DEV`) and `STORAGE_SIGNING_SECRET` (the embedded disk's upload grants, `X_ENV_MISSING`; not read when `S3_ENDPOINT`/`S3_BUCKET` select object storage), always; and, once `pwa.push` is wired (`As of 26.1.0`), `ULTIMATE_VAPID_PUBLIC_KEY` and `ULTIMATE_VAPID_PRIVATE_KEY` (`X_PWA_VAPID_KEY_MISSING`), minted together by `x vapid create` — never by `openssl`, and the section header then says which generator mints which. Each is annotated `required when deployed · string` (and `· secret`, all but the public key) with its reason and an empty value, so the file is the whole deploy contract an infra repo builds its Secret from. A key the app declares itself is rendered once, as the app declared it. The list is `FRAMEWORK_SECRETS` in [`packages/cli/src/framework-env.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/cli/src/framework-env.ts) — `x env check` and `x doctor` read the same one. `renderEnvExample` itself is the app's projection alone.

| Command | Framework secrets |
|---|---|
| `x env example` | rendered, blank, after the app's keys |
| `x env check` | checked against the environment it runs in, by the boot's own rule (core's `devSecretsRefused`, `deployed` in `framework-env.ts`): anything but `development`/`test`, **and an environment naming none** — the boot fails closed. `ULTIMATE_ENV=production x env check` answers what the first deployed boot would (`X_CURSOR_SECRET_DEV`, `X_STORAGE_SECRET_DEV`, and `X_PWA_VAPID_KEY_MISSING` for a push app; exit 1); the published development keys count as unset |
| `x doctor` | the same findings, cause and fix — except the VAPID pair, which needs the app's config and doctor reads none — but about **this machine**: only where `ULTIMATE_ENV` (else `NODE_ENV`) names `staging` or `production` (`namedDeployed`). A developer shell naming no environment gets none; ask `x env check` what a deployed boot would do with it |

**`x verify` holds the committed file to it**, on the `manifest` step: `.env.example` must be byte-for-byte the projection of `envSchema` in `app.config.ts`, so a moved description, default or required flag fails the gate as well as a missing key — and so does a file missing the framework section (an example written by 24.x). A miss is `X_ENV_EXAMPLE_DRIFT`, missing keys named first; the fix is `x env example`. An app that exports no `envSchema` has nothing to project and the check is silent.

`assertEnvExample(schema, text)`, the older, weaker check (key presence only, called by nothing), was **deleted in 25.0.0** with `EnvExampleDriftError`; the gate above is the one check, and `checkEnvExample(schema, text)` returns the same report as data.

Which files are read at boot: `.env` and `.env.<mode>` always, plus `.env.local` unless the mode is `test`. Mode is `production` or `test` verbatim, otherwise `development` — there is no `.env.staging`.

## Secrets in memory — `Secret`

A value that redacts **by value**, so it stays redacted under a key nobody thought to add to a deny-list.

```ts
import { isSecret, logger, revealSecret, secret } from '@ultimat3/core';

declare const apiToken: string;

const token = secret(apiToken, 'API_TOKEN');

`${token}`;                    // '[redacted]'
JSON.stringify({ token });     // '{"token":"[redacted]"}'
logger.info('boot', { token }); // token=[redacted]
revealSecret(token);           // the real string — the one call that unwraps
isSecret(token);               // true
```

| Surface | Redacted |
|---|---|
| `toString()` | ✅ |
| `toJSON()` | ✅ |
| `Symbol.toPrimitive` | ✅ — template literals and coercion |
| the Node inspect symbol | ✅ — `console.log`, `util.inspect` |
| the framework logger | ✅ — checked **before** every other branch, at any depth, under any key |
| spread / `Object.entries` / structured clone | ✅ — only `label` is enumerable, so the value cannot ride out |

Frozen and non-configurable. `revealSecret(value)` and `revealOptionalSecret(value)` are the only ways out; `isSecret(value)` is a structural brand check, so it survives two copies of `@ultimat3/core` in one tree.

Key-name redaction still exists and is separate: `defineEnv()` registers every `secret: true` key with the logger unless you pass `{ redact: false }`. And `checkEnv()` returns **real** values in `report.values` — anything that *prints* a report must pass them through `maskedEnvValues(schema, values)` first. That is the bug 1.1.0 fixed: `{ dsn: 'postgres://user:pw@host/db' }` printed the credential, because redaction was by key name and `dsn` was not on the list.

```
x doctor --json           # env + connectivity + version checks
x verify --json           # the gate
```

## The gate's file — `x.verify.json`

Not configuration of the app: what `x verify` holds it to, committed at the repo root. Every key is in [CLI reference](CLI-Reference-Gate#x-verify); the `exercise` key, `As of 31.16.0`:

| Key | Value | Absent |
|---|---|---|
| `exercise.unprovenMax` | a ratio from 0 to 1: how many reached primitives the exercise pass may leave `unproven` (`X_EXERCISE_UNPROVEN_ABOVE_FLOOR` above it) | a warning line naming the figure to write; the step stays green |
| `exercise.statementsMax` | a whole number ≥ 1: statements one call may send, for every primitive whose `defineExercise` entry declares no `statements: { max, why }` (`X_STATEMENTS_OVER_BUDGET` above it) | judged at 100, as a warning line |

```json
{ "exercise": { "unprovenMax": 0, "statementsMax": 100 } }
```

`x new` writes exactly that; `x upgrade` writes the figures the hop measured into a file that states none, so the floor only falls; a figure the app already wrote is never changed, even when the pass's constant seed (31.47.0) lands above it → [Upgrading](Upgrading). A malformed value is a `manifest`-step problem naming the shape → [CLI reference](CLI-Reference-Gate#x-exercise).

`x config show --json` prints the resolved config — defaults merged, credentials redacted; `--section database` for one key (since 31.17.0) → [CLI reference](CLI-Reference).

Error shapes: [Error codes](Error-Codes). Symptom-first fixes: [Troubleshooting](Troubleshooting). Metrics, spans and logs: [Observability](Observability).

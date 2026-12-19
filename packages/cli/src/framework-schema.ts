// The framework's OWN tables, as one table: which package declares each, which relations it
// creates, and the DDL. One list, read by the one applier, so "installed in dev and not in
// production" is not a state this framework can be in: `ROLE=migrate` applies it and stamps the
// build, and every other boot path meets it through `startQueue`'s `SchemaMode`.
//
// A framework table an app has to install by hand is a table that will be missing in production on
// the one code path that needs it, and it surfaces as a Postgres `42P01` from inside a worker.

import {
  SQL_AUDIT_TABLE,
  SQL_IDEMPOTENCY_TABLE,
  SQL_METER_KEY_TABLE,
  SQL_METER_TABLE,
} from '@ultimat3/action';
import {
  ADMIN_AUDIT_TABLE,
  ERROR_GROUPS_TABLE,
  SQL_ADMIN_AUDIT_TABLE,
  SQL_ERROR_GROUPS_TABLE,
} from '@ultimat3/admin/schema';
import {
  AUTH_LOCKOUTS_STORAGE,
  AUTH_SERVER_TABLES,
  AUTH_TABLE_NAMES,
  AUTH_TABLES,
  SQL_AUTH_LIMIT_TABLES,
  SQL_AUTH_SERVER_TABLES,
  SQL_TOTP_REPLAY_TABLE,
} from '@ultimat3/auth/schema';
import { FAILURES_TABLE, SQL_FAILURES_TABLE, type TableStorage } from '@ultimat3/db';
import { RATE_LIMIT_STORAGE, SQL_RATE_LIMIT_TABLE } from '@ultimat3/http';
import { JOBS_STORAGE, SQL_JOBS_TABLE } from '@ultimat3/jobs';
import { MCP_CONFIRMATIONS_TABLE, SQL_MCP_CONFIRMATIONS_TABLE } from '@ultimat3/mcp/schema';
import {
  PUSH_DEVICES_TABLE,
  SQL_NOTIFY_DELIVERIES_TABLE,
  SQL_NOTIFY_DIGESTS_TABLE,
  SQL_NOTIFY_INBOX_TABLE,
  SQL_PUSH_DEVICES_TABLE,
} from '@ultimat3/notify';
import {
  PUSH_SUBSCRIPTIONS_TABLE,
  SQL_PUSH_SUBSCRIPTIONS_SESSION,
  SQL_PUSH_SUBSCRIPTIONS_TABLE,
} from '@ultimat3/pwa/schema';
import { FrameworkSchemaFailedError } from './schema-errors';

export interface FrameworkSchema {
  /** The package whose source declares the DDL — where to look when a column is wrong. */
  readonly pkg: string;
  /**
   * Every relation this entry creates. Read by the refusal below, so an operator learns which
   * tables were being installed rather than only which statement failed — and pinned against the
   * DDL text by `framework-schema.test.ts`, so a row cannot claim a table its SQL never creates.
   */
  readonly tables: readonly string[];
  /** One or more statements each; `;` separates. */
  readonly ddl: readonly string[];
  /**
   * The storage parameters its DDL renders (`tableStorage()`, `@ultimat3/db`) — the same values,
   * so the drift `x db migrate` reports (`frameworkStorageDrift`) judges what the apply wrote.
   */
  readonly storage?: readonly TableStorage[];
}

/**
 * Applied unconditionally, whether or not this boot installs a store behind it.
 *
 * `create table if not exists` on an unused table costs one round trip at boot. The alternative
 * costs a request: a store installed later must never be the thing that discovers the schema was
 * never applied, and several of these are installed AFTER this runs — `defineAuth` builds its
 * limiter when the app's modules import, and a `runtime.ts` `notifyStores` may name Postgres stores.
 *
 * Ordered so a foreign key never precedes its target. Only `AUTH_TABLES` has any, and they are
 * internal to that entry, which is why it ships as an ordered list rather than one string.
 */
export const FRAMEWORK_SCHEMA: readonly FrameworkSchema[] = Object.freeze([
  Object.freeze({
    pkg: '@ultimat3/jobs',
    tables: Object.freeze([
      'x_jobs',
      'x_job_steps',
      'x_backfills',
      'x_outbox',
      'x_scheduler_state',
      'x_scheduler_leader',
      'x_job_leases',
      'x_job_events',
      'x_job_pauses',
      'x_job_workers',
      'x_job_counters',
      'x_webhook_endpoints',
      'x_webhook_attempts',
    ]),
    ddl: Object.freeze([SQL_JOBS_TABLE]),
    // x_jobs at fillfactor 80, the room a lease renewal's HOT update needs, and the small hot
    // tables' autovacuum triggers. Drift is what reports a hand `alter table … reset (…)` between
    // two boots; the next apply converges it.
    storage: JOBS_STORAGE,
  }),
  Object.freeze({
    pkg: '@ultimat3/action',
    tables: Object.freeze(['x_idempotency']),
    ddl: Object.freeze([SQL_IDEMPOTENCY_TABLE]),
  }),
  // The DDL only, and deliberately NO `installAuditSink`: there is no default audit sink on purpose,
  // so `X_AUDIT_SINK_MISSING` keeps firing at boot for an app that declares `audit: true` and
  // installs none.
  Object.freeze({
    pkg: '@ultimat3/action',
    tables: Object.freeze(['x_audit']),
    ddl: Object.freeze([SQL_AUDIT_TABLE]),
  }),
  // The counters behind `meter:` and `drawMeter`. One row per tenant × meter × period declaration,
  // rolled over in place, so it ships no purge: the table is bounded by its subjects, never by
  // time. `x_meter_key` holds one row per counted keyed draw, about two periods of them per active
  // counter: a keyed draw that counts prunes its counter's older rows, and an idle counter keeps
  // its last rows until its next one.
  // `SQL_METER_KEY_TABLE` also creates `x_meter_key_counted`, the function a refused keyed draw
  // reads its key through: not a table, so it is in no `tables` list.
  Object.freeze({
    pkg: '@ultimat3/action',
    tables: Object.freeze(['x_meter', 'x_meter_key']),
    ddl: Object.freeze([SQL_METER_TABLE, SQL_METER_KEY_TABLE]),
  }),
  Object.freeze({
    pkg: '@ultimat3/http',
    tables: Object.freeze(['x_rate_limit']),
    ddl: Object.freeze([SQL_RATE_LIMIT_TABLE]),
    storage: Object.freeze([RATE_LIMIT_STORAGE]),
  }),
  Object.freeze({
    pkg: '@ultimat3/auth',
    tables: Object.freeze(['x_auth_lockouts']),
    ddl: Object.freeze([SQL_AUTH_LIMIT_TABLES]),
    // Stays LOGGED, stated so drift catches a hand `set unlogged`: a crash must never forget a
    // lockout (`x_rate_limit` may, a refilled bucket is a brief free burst, never a bypass).
    storage: Object.freeze([AUTH_LOCKOUTS_STORAGE]),
  }),
  // Spent TOTP steps, so a code is single-use across the fleet rather than per replica.
  Object.freeze({
    pkg: '@ultimat3/auth',
    tables: Object.freeze(['x_totp_steps']),
    ddl: Object.freeze([SQL_TOTP_REPLAY_TABLE]),
  }),
  /**
   * The eight tables `PostgresAuthAdapter` reads, and the oldest hole in this list.
   *
   * Until this row nothing applied them, in dev or in production: they are not `entity()`
   * declarations, so `x db gen` never saw them, and an app was left to paste per-table exports
   * into a migration nobody wrote — nobody could hold a session in the reference app. Those
   * exports are gone; `AUTH_TABLES` is the whole DDL, the 1.3 `x_users` upgrade included, applied
   * here on exactly the rule the rate-limit and audit rows already follow.
   *
   * `AUTH_TABLE_NAMES` rather than eight literals: @ultimat3/auth already publishes the list, and a
   * second copy is a second thing to keep right when a table is added. Every auth row reads
   * `@ultimat3/auth/schema`, a leaf, for the admin row's reason: not one auth runtime module on
   * `ROLE=migrate`'s path (#1051).
   */
  Object.freeze({
    pkg: '@ultimat3/auth',
    tables: AUTH_TABLE_NAMES,
    ddl: AUTH_TABLES,
  }),
  /**
   * `authorizationServer()`'s clients, codes, grants, tokens and device codes — what
   * `postgresAuthServerStore()` reads. Applied whether or not the app runs a server, for every
   * row's reason: enabling it must not be the deploy that discovers the tables were never created.
   */
  Object.freeze({
    pkg: '@ultimat3/auth',
    tables: AUTH_SERVER_TABLES,
    ddl: Object.freeze([SQL_AUTH_SERVER_TABLES]),
  }),
  /**
   * The delivery ledger is what stops a replayed notifier job sending twice, and it is the entry
   * whose absence is least visible: without the table the ledger's first `claim` raises `42P01`
   * from inside a worker, which reads as a dead-lettered notification rather than as a missing
   * schema. Installed whether or not `runtime.ts` supplies `notifyStores`, for the same reason as
   * every row above it — the store is the app's choice and is first used after this runs.
   */
  Object.freeze({
    pkg: '@ultimat3/notify',
    tables: Object.freeze(['x_notify_deliveries']),
    ddl: Object.freeze([SQL_NOTIFY_DELIVERIES_TABLE]),
  }),
  Object.freeze({
    pkg: '@ultimat3/notify',
    tables: Object.freeze(['x_notify_inbox']),
    ddl: Object.freeze([SQL_NOTIFY_INBOX_TABLE]),
  }),
  // `postgresDigestStore`'s windows. Installed whether or not the app picks that store, for the
  // reason every notify row is: `notifyStores` is `runtime.ts`'s choice, used after this runs.
  Object.freeze({
    pkg: '@ultimat3/notify',
    tables: Object.freeze(['x_notify_digests']),
    ddl: Object.freeze([SQL_NOTIFY_DIGESTS_TABLE]),
  }),
  // `postgresPushDeviceStore`'s native registrations — what `pushRegister()` writes and
  // `nativePush()` reads. Installed whether or not the app ships a native client, for every row's
  // reason: shipping one must not be the deploy whose first registration meets `42P01`.
  Object.freeze({
    pkg: '@ultimat3/notify',
    tables: Object.freeze([PUSH_DEVICES_TABLE]),
    ddl: Object.freeze([SQL_PUSH_DEVICES_TABLE]),
  }),
  /**
   * The admin's durable audit trail — what `postgresAuditLog()` writes and every detail page's
   * history card reads. Without this row an app that chose the durable log met `42P01` on the
   * first audited request. Imported through `@ultimat3/admin/schema`, a leaf module: the DDL is
   * on every role's boot path, and not one admin screen is (`serve-graph.test.ts`).
   */
  Object.freeze({
    pkg: '@ultimat3/admin',
    tables: Object.freeze([ADMIN_AUDIT_TABLE]),
    ddl: Object.freeze([SQL_ADMIN_AUDIT_TABLE]),
  }),
  /**
   * `errorGroupsSink`'s table — one row per error fingerprint, what `/admin/errors` lists and
   * `postgresErrorGroupsStore()` upserts. Applied whether or not the app installs the sink, for
   * every row's reason: turning it on must not be the deploy whose first error meets `42P01` —
   * and a sink write that fails is only logged, so that outage would be silent. Same leaf subpath.
   */
  Object.freeze({
    pkg: '@ultimat3/admin',
    tables: Object.freeze([ERROR_GROUPS_TABLE]),
    ddl: Object.freeze([SQL_ERROR_GROUPS_TABLE]),
  }),
  /**
   * `failureCapture`'s bundles — what `postgresFailureStore()` writes on a 5xx and `x repro` reads.
   * Applied whether or not capture is on, for every row's reason: turning it on must not be the
   * deploy whose first failure meets `42P01`, and a capture write that fails is only logged.
   */
  Object.freeze({
    pkg: '@ultimat3/db',
    tables: Object.freeze([FAILURES_TABLE]),
    ddl: Object.freeze([SQL_FAILURES_TABLE]),
  }),
  /**
   * `mcpConfirmations`' pending rows — what `postgresConfirmationStore()` reads and writes. Without
   * this row the first gated `tools/call` met `42P01`. Through `@ultimat3/mcp/schema`, a leaf
   * module that imports nothing, for the admin row's reason: no MCP server on a worker's path.
   */
  Object.freeze({
    pkg: '@ultimat3/mcp',
    tables: Object.freeze([MCP_CONFIRMATIONS_TABLE]),
    ddl: Object.freeze([SQL_MCP_CONFIRMATIONS_TABLE]),
  }),
  /**
   * Web Push subscriptions — what `postgresPushSubscriptionStore()` reads and the boot installs
   * once `pwa.push` is on. Applied whether or not it is, for every row's reason: turning push on
   * must not be the deploy that discovers the table was never created. Through
   * `@ultimat3/pwa/schema`, a leaf, for the admin and mcp rows' reason.
   */
  Object.freeze({
    pkg: '@ultimat3/pwa',
    tables: Object.freeze([PUSH_SUBSCRIPTIONS_TABLE]),
    ddl: Object.freeze([SQL_PUSH_SUBSCRIPTIONS_TABLE, SQL_PUSH_SUBSCRIPTIONS_SESSION]),
  }),
]);

/** Every storage declaration, flattened — what framework drift compares to `pg_class`. */
export const frameworkTableStorage = (): readonly TableStorage[] =>
  FRAMEWORK_SCHEMA.flatMap((entry) => [...(entry.storage ?? [])]);

/** Every relation this boot creates, flattened. */
export const frameworkTableNames = (): readonly string[] =>
  FRAMEWORK_SCHEMA.flatMap((entry) => [...entry.tables]);

/**
 * PGlite speaks the extended protocol, which carries one statement per round trip, so the DDL is
 * applied statement by statement. Safe to split on `;`: every constant is fixed, with no semicolon
 * inside a literal, and each package's own SQL test is where that stays true.
 */
export const schemaStatements = (ddl: readonly string[]): readonly string[] =>
  ddl.flatMap((text) => text.split(';')).filter((statement) => statement.trim().length > 0);

/** One statement, executed. The caller owns the connection; this file owns no database import. */
export type SchemaExecutor = (statement: string) => Promise<unknown>;

/**
 * Apply every entry, in order, and answer what was created.
 *
 * The refusal is the point of the `pkg`/`tables` columns: a raw `permission denied for schema
 * public` names neither the framework table it was creating nor the package that wants it, and a
 * boot failure is read by an operator who has no source tree open.
 */
export async function applyFrameworkSchema(execute: SchemaExecutor): Promise<readonly string[]> {
  for (const entry of FRAMEWORK_SCHEMA) {
    for (const statement of schemaStatements(entry.ddl)) {
      try {
        await execute(statement);
      } catch (error) {
        throw new FrameworkSchemaFailedError({
          pkg: entry.pkg,
          tables: entry.tables,
          cause: error,
        });
      }
    }
  }
  return frameworkTableNames();
}

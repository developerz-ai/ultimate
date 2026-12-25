// The database and the job queue, started together and released together.
//
// Split from `runtime-services.ts` because `x jobs` needs exactly this pair and nothing else — and
// because a process that installs ambient accessors (`db()`, `jobDriver()`, the jobs facade, the
// event bus) must have one place that takes them all back, or the next command in the same process
// inherits a driver over a closed socket.

import {
  type PostgresIdempotencyStore,
  postgresIdempotencyStore,
  postgresMeterStore,
  requestDeadlineMs,
} from '@ultimat3/action';
import type { AppConfig } from '@ultimat3/core';
import { isDraining, logger, renderThrowable, resolveRole } from '@ultimat3/core';
import type { PgliteClient, PoolProfile, PostgresClient, SqlFragment } from '@ultimat3/db';
import {
  baseClient,
  currentTx,
  dbExecutor,
  dbUnavailable,
  pgliteClient,
  pgliteDataDir,
  poolerFromEnv,
  poolerSessionRequired,
  poolMaxFromEnv,
  postgresClient,
  setDbClient,
} from '@ultimat3/db';
import type { Tx } from '@ultimat3/entity';
import type { EventBus, JobDriver, OutboxStore } from '@ultimat3/jobs';
import {
  outboxJobsFacade,
  postgresEventBus,
  postgresJobDriver,
  postgresOutboxStore,
  resetJobsFacade,
  setJobsFacade,
} from '@ultimat3/jobs';
import { loadAppConfig } from './app-config-load';
import type { Session } from './dev-data-dir-checkpoint';
import type { DataDirHold } from './dev-data-dir-lock';
import { applyLockedSchema, ensureSchema } from './framework-schema-apply';
import { appExtensions } from './migration-extensions';
import type { DevServices } from './runtime-bindings';
import { databaseSslOf, withRequiredTls } from './runtime-database-ssl';
import { installJobsRetry } from './runtime-jobs-retry';
import type { RuntimeOverrides } from './runtime-overrides';
import { QUEUE_PORT_BINDINGS } from './runtime-port-bindings-queue';
import { installPorts, type PortRelease, suppliedOr } from './runtime-ports';
import { attachReplica, type ReplicaEnv, replicaUrlFor } from './runtime-replica';

/** Both embedded and external clients boot lazily and close explicitly. */
export type DevDbClient = PgliteClient | PostgresClient;

/**
 * The worker's pool from its job slots, read where the config is: sized beside them it was 4 = 4
 * in production, and every busy slot starved the worker's own announce (#101). `undefined` for
 * every other role — `startDb`'s own `DATABASE_POOL_MAX` profile — and the sizing module is
 * imported only past the role check: `ROLE=migrate` boots this file too and sizes no worker
 * (axiom 6), as `runtime-jobs-retry.ts` already holds.
 */
export async function workerBootPool(
  env: ReplicaEnv,
  config: AppConfig | undefined,
): Promise<Partial<PoolProfile> | undefined> {
  if (resolveRole({ env }) !== 'worker') return undefined;
  return (await import('./runtime-queue-pool')).bootPoolProfile(env, config);
}

/** The primary this boot owns, plus the standby pool it opened — `stop()` closes both. */
interface StartedDb {
  readonly client: DevDbClient;
  readonly replica: PostgresClient | undefined;
}

export interface RunningQueue {
  readonly db: DevDbClient;
  readonly jobs: JobDriver;
  /**
   * The `x_outbox` store this boot installed behind `handle.enqueue()`. Returned because the
   * relay that drains it is a ROLE's decision, not the queue's — `role-start.ts` starts one.
   */
  readonly outbox: OutboxStore;
  /** The `x_job_events` bus a `step.waitForEvent` resumes from. Durable, not per-process. */
  readonly events: EventBus;
  /**
   * The `x_idempotency` store this boot BUILT behind `idempotent: true` — `undefined` when
   * `runtime.ts` supplied its own, which is then the app's to expire. Returned for the reason
   * `outbox` is: the retention sweep over that table is a ROLE's work, not the queue's, and it has
   * to sweep the store that was INSTALLED — a second one built beside it would purge on the
   * default window even where this boot had configured another.
   */
  readonly idempotency: PostgresIdempotencyStore | undefined;
  stop(): Promise<void>;
}

/**
 * The embedded client, which has its directory to itself. PGlite takes one opener and no lock of its
 * own, and a second one lost every row (2026-12-24), so both are asked at the moment it opens, ahead
 * of the first byte: is it a live `x dev`'s (refused, `dev.lock`), and has another process still got
 * it open (waited for, `dev-data-dir-lock.ts`). Here, and not at each caller, so no command can
 * forget; one that can do better beside `x dev` asks first. Both modules are loaded on this path
 * alone: `dev-*` is no container's.
 */
function embeddedClient(services: DevServices): PgliteClient {
  // `pgliteDataDir` is `@ultimat3/db`'s own reader of the `pglite://` form; a second parser here is
  // a second thing to keep right when the form changes.
  const dataDir = pgliteDataDir(services.db.url);
  let hold: DataDirHold | undefined;
  let opened: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const open = async (): Promise<readonly string[]> => {
    // A statement from before the close would open the directory again, for nobody to give back.
    if (closing !== undefined) {
      throw dbUnavailable(`the client of the embedded database at ${dataDir} is closed`);
    }
    const [{ liveDevLockChecked, refuseBesideDev }, { holdDataDir }] = await Promise.all([
      import('./dev-lock-live'),
      import('./dev-data-dir-lock'),
    ]);
    const refuseDev = async (): Promise<void> => {
      // The holder boots through here too, over the lock it took first.
      if ((await liveDevLockChecked(services.stateDir))?.pid !== process.pid) {
        await refuseBesideDev(services.stateDir);
      }
    };
    await refuseDev();
    // Kept from a boot that failed after it: the client asks again on its next statement.
    hold ??= await holdDataDir(dataDir, async () => {
      // A process told to stop does not wait out another one first.
      if (isDraining()) throw dbUnavailable(`this process stops, and ${dataDir} is still in use`);
      await refuseDev();
    });
    // The boot this runs inside: what `close` compares with is the directory as that left it. A boot
    // that fails is told to the statement that asked for it, not here.
    opened = client.ping().then(
      () => hold?.opened(),
      () => undefined,
    );
    // Linked at boot, from the app's own migrations: PGlite cannot `create extension` one it was not
    // handed, and the schema dump's scratch replay already asks this same reader — an app that
    // replayed in the gate and failed in `x dev` was the two disagreeing.
    return appExtensions(services.root);
  };
  const client = pgliteClient({ dataDir, extensions: open });
  /** A checkpoint writes what the hold compares, so the hold is told which write is its own. */
  const sent = async <T>(session: Session, { text }: SqlFragment, send: () => Promise<T>) => {
    if (!/\b(?:checkpoint|database|tablespace|pg_backup_start)\b/i.test(text)) return send();
    const { sendCheckpoint } = await import('./dev-data-dir-checkpoint');
    await client.ping().then(() => opened);
    return hold === undefined ? send() : sendCheckpoint(session, hold, dataDir, send);
  };
  // The object itself, never a copy: the client knows an open transaction by its connection.
  const watched = <S extends Session>(session: S): S => {
    const { query, execute } = session;
    return Object.assign(session, {
      query: <T>(asked: SqlFragment) => sent(session, asked, () => query<T>(asked)),
      execute: (asked: SqlFragment) => sent(session, asked, () => execute(asked)),
    });
  };
  const close = async (): Promise<void> => {
    try {
      // PGlite's close writes by path, over whatever another process has made there since: it
      // destroyed that database (2026-12-24). Left as a kill leaves it, this one's rows are in
      // its log, and the next opener reads them back.
      if (hold?.isUntouched() === false) {
        logger.warn('the embedded database was left without a clean close', {
          dataDir,
          cause:
            'it was deleted, written over (a backup copied there), or opened by another process, while this one had it open, and a close would write over what is there now',
        });
      } else await client.close();
    } finally {
      hold?.release();
      hold = undefined;
    }
  };
  return {
    ...watched(client),
    reserve: async () => watched(await client.reserve()),
    // Once, for every caller: a second one wrote over what somebody else had made there by then.
    close: () => {
      closing ??= close();
      return closing;
    },
  };
}

/**
 * The boot's own client, and the AMBIENT one, which are deliberately not always the same object.
 *
 * `setDbClient` receives the replicated pair when `DATABASE_REPLICA_URL` names a standby, so an
 * app repository reading through `db()` inside an open `withReplicaReads` scope can be served by
 * it. Everything this file does itself — `applySchema`, the `PgExecutor` behind the queue, the
 * outbox, `ping()`, `close()` — keeps the PRIMARY: DDL, a claim and a migration are writes by
 * definition, and routing one would be `25006` at best.
 *
 * Before this, `defaultClient()` was the only composer of a replicated pair in the framework and
 * it runs only from `baseClient()` — the client an app installed NONE for. This line installs one,
 * so `DATABASE_REPLICA_URL` was read by no booted process at all.
 *
 * `env` is REQUIRED, and that is the repair: it defaulted to `process.env` and `startQueue` passed
 * nothing, so the standby was decided from the process while the middleware that opens the
 * `withReplicaReads` scope was decided from the boot's own `options.env` (`cmd-dev.ts`,
 * `serve.ts`). Two sources for one question answer differently the moment a boot is handed an
 * environment it did not inherit — a routed client with no scope, or a scope with no standby, and
 * neither reports anything. A default here is what let the caller forget; the type is what stops
 * the next one. Exported for the test that proves which environment decides.
 */
export function startDb(
  services: DevServices,
  env: ReplicaEnv,
  /**
   * `database.ssl` (`databaseSslOf`). REQUIRED for `env`'s reason: defaulted, the switch was
   * validated, documented and read by nothing, and a pool to a managed Postgres went out in clear.
   */
  ssl: boolean,
  // A seam for the one failure after the primary exists: the standby refused at construction.
  attach: typeof attachReplica = attachReplica,
  /**
   * What the pool layers over its role's profile. `DATABASE_POOL_MAX` from the env the boot was
   * HANDED unless the caller sized it: `startQueue` passes `bootPoolProfile` (a worker's slots + 3).
   */
  pool?: Partial<PoolProfile>,
): StartedDb {
  const binding = services.db;
  // The primary and the standby alike, and never over a mode the URL states (`withRequiredTls`).
  const tls = (url: string): string => (ssl ? withRequiredTls(url, env) : url);
  // `DATABASE_POOL_MAX` from the env the boot was HANDED, for `env`'s reason below. Installing a
  // client here means `defaultClient()` — the only other reader — never runs in a served role, so
  // without this the operator's cap reached no booted process and every role ran its
  // `POOL_PROFILES` default (web 20, sync 10, worker 8): a fleet sized to fit a role's
  // `CONNECTION LIMIT` was refused `53300` on its first roll.
  const profile = pool ?? poolMaxFromEnv(env);
  const client =
    binding.mode === 'embedded'
      ? embeddedClient(services)
      : postgresClient({ url: tls(binding.url), profile, env });
  let attached: ReturnType<typeof attachReplica>;
  try {
    const standby = replicaUrlFor(binding, env);
    attached = attach(client, standby === undefined ? undefined : tls(standby), profile);
  } catch (error) {
    // The primary is built and nothing will hold it: close it here, and say so if that fails too,
    // without letting the close's answer replace the error the caller is handed.
    client.close().catch((closeError: unknown) => {
      logger.warn('ultimate db could not close the primary after the replica failed', {
        cause: renderThrowable(closeError),
      });
    });
    throw error;
  }
  setDbClient(attached.client);
  return { client, replica: attached.replica };
}

/**
 * Every table this process's framework packages own, applied before anything reads one.
 *
 * The LIST is `FRAMEWORK_SCHEMA` and lives in `framework-schema.ts`, not here: this function is on
 * every boot path the framework has — `x dev`, each served role, `x jobs`, `x db backfill`,
 * `x mcp serve` and `ROLE=migrate` all reach it through `startQueue` — so the list it reads is the
 * one place a framework table can be forgotten, and it is worth being a table somebody can read
 * rather than an array literal inside a boot function.
 *
 * Each package's DDL is here and not in `@ultimat3/action`, `@ultimat3/http`, `@ultimat3/auth` or
 * `@ultimat3/notify` because a package that holds no database dependency cannot apply its own
 * schema — the same reason `SQL_JOBS_TABLE` is applied by the boot.
 */
/**
 * `'apply'` — `ROLE=migrate`, `x db migrate`, `x dev` and `x mcp serve` — runs the DDL under the
 * migration lock with a bounded `lock_timeout` and stamps the build. `'verify'` — a serving role on
 * an external database — runs none: an `alter table` queued behind one open transaction stalled
 * every enqueue in the fleet on each pod start, and racing `create table`s were a first-deploy
 * `23505`. `'ensure'` — every other CLI command, `x db backfill` and `x jobs` among them — runs
 * none when this build's stamp is present and applies otherwise: those commands run as the
 * runtime role in production, which owns no framework table and so cannot re-run even
 * `if not exists` DDL (`framework-schema-apply.ts`).
 */
export type SchemaMode = 'apply' | 'ensure' | 'verify';

/** The boot's own facts `'verify'` reads: how long to wait, and what this image ships. */
interface SchemaBoot {
  readonly root: string;
  /** The env the boot was HANDED — `ULTIMATE_SCHEMA_WAIT_MS` from it, never from `process.env`. */
  readonly env: ReplicaEnv;
}

async function applySchema(client: DevDbClient, mode: SchemaMode, boot: SchemaBoot): Promise<void> {
  // The deadline first: a malformed one is refused before any read, not after a wait.
  if (mode === 'verify') {
    // Behind `await import()`: `ROLE=migrate` and every CLI command reach this module and never
    // verify, so the wait, the ledger verdict and the migrations reader stay off their graphs.
    const [{ verifySchema }, { schemaWaitMsFromEnv }, { readMigrations }] = await Promise.all([
      import('./framework-schema-verify'),
      import('./framework-schema-wait'),
      import('./migrations'),
    ]);
    const deadlineMs = schemaWaitMsFromEnv(boot.env);
    // The image's own migrations — the files `ROLE=migrate` of this same image applies — so a role
    // of release N over release N-1's ledger waits, instead of failing on its first new column.
    const shipped = (await readMigrations(boot.root)).map((migration) => migration.id);
    await verifySchema(client, { deadlineMs, shipped });
  } else if (mode === 'ensure') await ensureSchema(client);
  else await applyLockedSchema(client);
}
/**
 * The dev queue is the real Postgres queue on the embedded Postgres — claiming, leases and the
 * one-live-job-per-key index all behave here exactly as in production. A memory queue in dev
 * would hide every bug this driver exists to make impossible.
 *
 * Five ambient installs, not one, and they go in together because they are one decision. Each is
 * a port (`ADAPTER_PORTS`): `runtime.ts`'s value or the default below, installed by the
 * one loop in `runtime-ports.ts` (`PORT_BINDINGS`' `queue` rows).
 *
 * - `jobs` is what `jobDriver()` answers and what a worker claims from.
 * - `outboxStore`, behind the facade, is what `handle.enqueue()` routes through, so an enqueue
 *   inside a request's transaction STAGES a row that commits or vanishes with the business rows. Without it the
 *   fallback facade publishes straight to the driver, and a job for a transaction that rolled
 *   back still runs. `currentTx()` resolves the executor because a `DbTx` IS a client on the
 *   transaction's own connection, while the `Tx` token `@ultimat3/entity` hands over is not that
 *   object — so the token is a key and the ALS is the lookup.
 * - `eventBus` makes `step.waitForEvent` durable. The memory bus this replaced forgot every
 *   pending correlation on restart, which is a job that waits forever.
 * - `idempotencyStore` makes `idempotent: true` mean it across replicas. The memory default is
 *   one process' worth of keys, so a client retrying `POST /api/payments/charge` after a timeout
 *   lands on a replica that has never seen the key and charges the card a second time.
 *
 * The idempotency store is installed HERE and not from the app, even though
 * `@ultimat3/action` documents `postgresIdempotencyStore({ executor: Bun.sql })`: `Bun.sql` has no
 * `.query(text, values)` — it is a tagged template whose positional form is `unsafe` — so that
 * line does not satisfy `PgExecutor` at all, and a second executor would open a second pool
 * against a URL this boot already resolved. Boot owns the connection, so boot supplies it.
 * `startServices` runs before `loadApp`, so the store is in place before `registerAction`
 * evaluates a `scope: 'shared'` declaration against it.
 */
async function startJobs(
  client: DevDbClient,
  replica: PostgresClient | undefined,
  overrides: RuntimeOverrides | undefined,
  schema: SchemaMode,
  boot: SchemaBoot,
): Promise<RunningQueue> {
  await applySchema(client, schema, boot);
  // Bound to `client`, never the ambient `db()`: the queue and the idempotency reservations stay
  // on the boot's pool whatever transaction is open.
  const executor = dbExecutor(() => client);
  // Built only when `runtime.ts` is silent: the retention sweep expires the boot's own store and
  // never one the app handed over.
  const idempotency = suppliedOr(overrides?.idempotencyStore, () =>
    postgresIdempotencyStore({
      executor,
      // `baseClient`, read per call and never `client`: a transaction's origin is the AMBIENT
      // client `startDb` installed, which is the replicated pair when a standby is configured.
      origin: baseClient,
      // The app's own `requestTimeoutMs`, read per reservation — declared after this boot.
      reclaimAfterMs: requestDeadlineMs,
    }),
  );
  const idempotencyStore = idempotency.value;
  // Each port: `runtime.ts`'s value, else the env default — one `??`, and nothing else selects.
  const jobs = overrides?.jobs ?? postgresJobDriver({ executor });
  const outboxStore =
    overrides?.outboxStore ??
    postgresOutboxStore({
      executor,
      // The open transaction is a client on its own connection; the `Tx` token is not that object.
      txExecutor: () => dbExecutor(() => currentTx() ?? client),
    });
  // The open transaction's connection, as the outbox beside it: an answer belongs to the unit of
  // work that gave it, so a refusal that rolls back never resumes the run waiting on it.
  //
  // `wakes` only when the queue in hand is the boot's own `postgresJobDriver`: the wake is an update
  // of `x_jobs` on this database, and an override driver (Redis) keeps no rows here — its waiters
  // keep the 30 s poll. Waking, a parked wait's backstop is 15 min instead.
  const eventBus =
    overrides?.eventBus ??
    postgresEventBus({
      executor: dbExecutor(() => currentTx() ?? client),
      wakes: overrides?.jobs === undefined,
    });
  // `meter:` counters on the boot's pool, never the open transaction: a draw is the caller's
  // whether or not the business write commits, and one tenant's day is one row on every replica.
  const meterStore = overrides?.meterStore ?? postgresMeterStore({ executor });
  const releases = await installPorts(QUEUE_PORT_BINDINGS, 'queue', {
    jobs,
    eventBus,
    idempotencyStore,
    meterStore,
  });
  // The outbox port is read here, not installed by the loop: the facade `handle.enqueue()` routes
  // through needs BOTH it and the queue, so an enqueue inside a request's transaction STAGES a row
  // that commits or vanishes with the business rows. The `Tx` token is a key; the ALS holds the client.
  setJobsFacade(
    outboxJobsFacade(
      { store: outboxStore, driver: jobs },
      () => currentTx() as unknown as Tx | undefined,
    ),
  );
  releases.push(resetJobsFacade);
  return {
    db: client,
    jobs,
    outbox: outboxStore,
    events: eventBus,
    idempotency: idempotency.own,
    stop: () => releaseQueue(client, jobs, replica, releases),
  };
}

/**
 * Release every ambient accessor, then the resources behind them, in that order: a driver reset
 * after its database is closed leaves a window where `jobDriver()` answers over a dead socket.
 * A stale driver is worse than none — the next command sees one installed and skips queue
 * startup entirely, so every query it makes fails on a connection this process already dropped.
 *
 * The facade goes with the driver for the same reason: an enqueue routed through a store bound to
 * a closed client is a staged row nothing will ever publish — and the event bus with both, or a
 * `publishEvent` after `stop()` runs over the closed pool.
 */
async function releaseQueue(
  db: DevDbClient,
  jobs: JobDriver | undefined,
  replica?: PostgresClient,
  releases: readonly PortRelease[] = [],
): Promise<void> {
  // Every queue port back to its package default, newest first — the idempotency store, the
  // facade and the bus all hold this client, and the next command in this process would otherwise
  // reserve keys, stage rows or publish over a closed one.
  for (const release of [...releases].reverse()) await release();
  setDbClient(undefined);
  await jobs?.close?.();
  await db.close();
  // After the primary, and never instead of it: a standby pool left open is a connection slot on
  // the other server that nothing in this process can reach again.
  await replica?.close();
}

/**
 * The db + jobs half of `startServices`, alone: `x jobs` needs a real queue and nothing else —
 * no transport, no storage, no mail — and booting those for a command that never reports on them
 * would pay for services it cannot even use. `startServices` builds on this so there is one boot
 * path for "which database" and "which queue", not two.
 */
export async function startQueue(
  services: DevServices,
  overrides?: RuntimeOverrides,
  /**
   * The boot's own environment — `x dev`'s, the container role's, the CLI command's `ctx.env`.
   * `process.env` is the default for a caller that has no other answer, and it is the ONLY place
   * this file reads it: see `startDb` for what two readers of one question cost.
   */
  env: ReplicaEnv = process.env,
  /**
   * `'ensure'` unless the caller IS the step that applies: a command that only reads or enqueues
   * must not need the privileges of the migrate role (`SchemaMode`).
   */
  schema: SchemaMode = 'ensure',
): Promise<RunningQueue> {
  // `x db migrate` runs as whatever ROLE the shell has, so `postgresClient`'s role check cannot see
  // it: what needs the session is the step that takes the migration lock, whichever role asked.
  if (
    schema === 'apply' &&
    services.db.mode !== 'embedded' &&
    poolerFromEnv(env) === 'transaction'
  ) {
    throw poolerSessionRequired('a step that applies migrations');
  }
  // Here, the boot EVERY entry point shares, and not in `startServices` alone: `x tasks run`,
  // `x jobs` and `x db backfill` boot only this, and a row they enqueued was stamped with the
  // framework's `max_attempts` while the worker retried by the app's (`jobs.maxAttempts`).
  const config = await loadAppConfig(services.root);
  installJobsRetry(config);
  const pool = await workerBootPool(env, config);
  const { client: db, replica } = startDb(
    services,
    env,
    await databaseSslOf(services),
    attachReplica,
    pool,
  );
  try {
    // Pay the Postgres boot here, so the first request is not the slow one and a broken database
    // fails at boot rather than on some later query.
    await db.ping();
    return await startJobs(db, replica, overrides, schema, { root: services.root, env });
  } catch (error) {
    // `db.ping()` or `startJobs` is where a broken database is supposed to fail. Without this,
    // the caller exits holding the PGlite lock and the ambient accessors, and nothing is left to
    // release them. The rejection that started the unwind is the one worth reporting.
    try {
      await releaseQueue(db, undefined, replica);
    } catch {
      // Cleanup noise never replaces the boot failure.
    }
    throw error;
  }
}

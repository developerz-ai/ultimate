// Real parallel database isolation: N workers, each owning a Postgres database cloned from one
// migrated template with `CREATE DATABASE ... TEMPLATE`. Never mock the database — clone it. No
// transaction-rollback wrapper (which breaks anything that commits), no shared schema with a
// `truncate` between tests (which serialises the suite and still leaks sequences).

import { fnv1a, renderThrowable } from '@ultimat3/core';
import { TestDatabaseUnavailableError } from './errors';
import { claimTemplate } from './template-db-claim';
import {
  dropClone,
  openCloneSql,
  unopenedCloneSql,
  WorkerDatabaseNotOursError,
} from './template-db-clone';
import { connectSql, urlFor } from './template-db-connect';
import type { TemplateLock } from './template-db-lock';
import { TemplateLockedError, templateLock } from './template-db-lock';
import { identifier } from './template-db-mark';
import { claimClone, freeName, WorkerNamesTakenError } from './template-db-owner';
import { prepareRowSecurity, rowSecurityUrls } from './template-db-roles';
import { sweepFamily } from './template-db-sweep';

export { cloneSql, dropSql } from './template-db-clone';
export { urlFor } from './template-db-connect';
export { lockSql, unlockSql } from './template-db-lock';

export type DbKind = 'postgres' | 'pglite';

export interface SqlRunner {
  /** Run a statement that returns nothing. */
  exec(sql: string): Promise<void>;
  /** Run one that answers rows. Without it no old template is looked for, and none is dropped. */
  query?(sql: string): Promise<readonly Readonly<Record<string, unknown>>[]>;
  close(): Promise<void>;
}

export interface TemplateDbConfig {
  /** Connection URL with rights to CREATE DATABASE. Absent means "fall back to PGlite". */
  readonly adminUrl?: string | undefined;
  readonly templateName?: string;
  /** Applied into the template under an advisory lock, which every worker's clone also holds. */
  readonly migrate?: (url: string) => Promise<void>;
  /** `database.rowSecurity`: migrate as `x_migrator`, hand the worker a URL that serves as `x_app`. */
  readonly rowSecurity?: boolean | undefined;
}

export interface WorkerDatabase {
  readonly kind: DbKind;
  readonly worker: number;
  readonly database: string;
  readonly url: string;
  drop(): Promise<void>;
}

/**
 * What `acquireWorkerDatabase` answers: the handle plus `drop()` as its async disposer, so
 * `await using db = await acquireWorkerDatabase()` releases it however the scope exits. A separate
 * type so a hand-built `WorkerDatabase` (a fake `acquire`) owes no disposer.
 */
export type DisposableWorkerDatabase = WorkerDatabase & AsyncDisposable;

export const DEFAULT_TEMPLATE = 'ultimate_test_template';

/**
 * Which database this process owns. A plain `bun test` run is one process and worker 0; a
 * `bun test --parallel=N` run is N processes and workers 1..N; an `x test --workers N` run is N
 * processes and workers 0..N-1.
 *
 * The pid fallback keeps two hand-run processes from colliding on the same database.
 */
export function workerId(env: Readonly<Record<string, string | undefined>>, pid = 0): number {
  // ULTIMATE_TEST_WORKER is checked FIRST because `x test` assigns it deliberately, one index per
  // shard, and a runner-set value must beat anything the runtime invents. That precedence is no
  // longer hypothetical: measured on Bun 1.3.14, `bun test --parallel` populates BOTH
  // BUN_TEST_WORKER_ID and JEST_WORKER_ID (identically, 1-based). So an `x test` shard that ever
  // ran its child with --parallel would otherwise resolve to Bun's index instead of its own, two
  // shards would land on one cloned database, and the failure would read as a flaky test.
  for (const key of ['ULTIMATE_TEST_WORKER', 'BUN_TEST_WORKER_ID', 'JEST_WORKER_ID']) {
    const raw = env[key];
    if (raw === undefined) continue;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return pid === 0 ? 0 : pid % 1024;
}

/** Postgres's NAMEDATALEN - 1. */
const NAME_BYTES = 63;

/**
 * `name` and `end` as one name Postgres keeps whole. It cuts a longer one at 63 bytes without a word,
 * and cut there two migration sets are one template, and every worker's clone one database: such a
 * name gives up what is past the limit for a hash of all of it.
 */
function fitted(name: string, end = ''): string {
  const fits = (whole: string): boolean => new TextEncoder().encode(whole).length <= NAME_BYTES;
  if (fits(name + end)) return name + end;
  const tail = `_${fnv1a(name).toString(16).padStart(8, '0')}${end}`;
  const kept = [...name];
  while (!fits(kept.join('') + tail)) kept.pop();
  return kept.join('') + tail;
}

export const databaseNameFor = (template: string, worker: number): string =>
  fitted(template, `_w${worker}`);

/** The name a worker takes when another run is in the first one (`template-db-owner.ts`). */
const nameAt =
  (template: string, worker: number) =>
  (turn: number): string =>
    turn === 1 ? databaseNameFor(template, worker) : fitted(template, `_w${worker}_${turn}`);

export const templateSql = (template: string): string =>
  `CREATE DATABASE ${identifier(template)} TEMPLATE template0`;

export interface TemplateDbDeps {
  /** Opens an admin connection. Injected so the unit tests never need a server. */
  readonly connect: (url: string) => SqlRunner;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly pid?: number;
  /** How long another run may keep the template's lock. Defaults to `LOCK_WAIT_MS`. */
  readonly lockWaitMs?: number;
}

/**
 * Give this worker its own database. The first caller creates and migrates the template; every
 * caller clones it. Returns a PGlite-backed handle when no Postgres is configured, so `bun test`
 * works on a laptop with nothing installed. The first acquire of a run also drops the templates of its
 * own family that nobody used for hours (`template-db-sweep.ts`).
 */
export async function acquireWorkerDatabase(
  config: TemplateDbConfig = {},
  deps: Partial<TemplateDbDeps> = {},
): Promise<DisposableWorkerDatabase> {
  const env = deps.env ?? (Bun.env as Readonly<Record<string, string | undefined>>);
  const connect = deps.connect ?? connectSql;
  const template = fitted(config.templateName ?? DEFAULT_TEMPLATE);
  const worker = workerId(env, deps.pid ?? process.pid);
  let database = databaseNameFor(template, worker);
  const adminUrl = config.adminUrl ?? env['TEST_DATABASE_URL'] ?? env['DATABASE_URL'];

  if (adminUrl === undefined || adminUrl.length === 0) {
    return disposable({
      kind: 'pglite',
      worker,
      database,
      url: `pglite://memory/${database}`,
      drop: async () => undefined,
    });
  }

  const admin = connect(adminUrl);
  let lock: TemplateLock | undefined;
  try {
    lock = await templateLock(admin, adminUrl, connect, deps.lockWaitMs);
    await lock.take(template);
    let first = false;
    try {
      first = await claimTemplate(admin, template, () => createTemplate(admin, template));
      // Outside that tolerance on purpose, and unconditional. A template found rather than created
      // is not a migrated one — skipping here clones the first run's schema forever, on every
      // server that is not a fresh CI container. Migrations are idempotent and the advisory lock
      // serialises them, so a failure here is a real failure and `alreadyExists` (a substring match
      // on the message) would read `relation "x_jobs" already exists` as success.
      const roles = config.rowSecurity === true;
      if (roles) await prepareRowSecurity(lock, connect, urlFor(adminUrl, template));
      const migrateUrl = rowSecurityUrls(roles, urlFor(adminUrl, template)).migrate;
      if (config.migrate !== undefined) await config.migrate(migrateUrl);
      // INSIDE the lock: `CREATE DATABASE … TEMPLATE` waits 5 s for every session on the template
      // to leave, then refuses — and the next worker's migration opens one the moment the lock is
      // free. Measured: a clone outside it failed whenever that migration ran past 5 s.
      database = await freeName(admin, adminUrl, nameAt(template, worker));
      await dropClone(admin, adminUrl, database);
      await admin.exec(unopenedCloneSql(template, database));
      await claimClone(admin, database);
      await admin.exec(openCloneSql(database));
    } finally {
      await lock.release(template);
    }
    if (first) await sweepFamily(admin, lock, template);
  } catch (error) {
    if (
      error instanceof TemplateLockedError ||
      error instanceof WorkerDatabaseNotOursError ||
      error instanceof WorkerNamesTakenError
    ) {
      throw error;
    }
    throw new TestDatabaseUnavailableError({
      cause: `could not clone ${template} for worker ${worker}: ${messageOf(error)}`,
    });
  } finally {
    await lock?.close();
    await admin.close();
  }

  return disposable({
    kind: 'postgres',
    worker,
    database,
    url: rowSecurityUrls(config.rowSecurity === true, urlFor(adminUrl, database)).serve,
    drop: async () => {
      const cleanup = connect(adminUrl);
      try {
        await dropClone(cleanup, adminUrl, database);
      } finally {
        await cleanup.close();
      }
    },
  });
}

/** Whether this call made it. */
async function createTemplate(admin: SqlRunner, template: string): Promise<boolean> {
  try {
    await admin.exec(templateSql(template));
    return true;
  } catch (error) {
    // Tolerated for the CREATE alone: "already exists" means another worker got here first, or
    // a Postgres that outlives one run still holds last run's template.
    if (!alreadyExists(error)) throw error;
    return false;
  }
}

/** The handle with its `drop` as the async disposer, so `await using` is the one release spelling. */
function disposable(db: WorkerDatabase): DisposableWorkerDatabase {
  return { ...db, [Symbol.asyncDispose]: () => db.drop() };
}

/**
 * Core's renderer, not a local `String(error)`. Both reads this feeds are inside a `catch` that
 * owes its caller an answer, and `String(Object.create(null))` THROWS — a driver that rejects with
 * a null-prototype object would have replaced `X_TEST_DATABASE_UNAVAILABLE` with a `TypeError`
 * raised while formatting it. `bun run error-render` cannot see a value laundered through a local
 * helper, which is exactly how this one survived.
 */
const messageOf = (error: unknown): string => renderThrowable(error);

const alreadyExists = (error: unknown): boolean =>
  messageOf(error).toLowerCase().includes('already exists');

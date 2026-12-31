// Single responsibility: apply pending migrations and keep the `x_migrations` ledger honest.
// An advisory lock serialises concurrent migrators; a checksum pins already-applied SQL; the
// app-version fence is the `migrate` role's contract — a pod must refuse to migrate a database
// another build already owns, because the alternative is two schemas racing during a rollout.

import {
  appVersion,
  finiteCount,
  isProduction,
  logger,
  type Random,
  renderFixShellArg,
} from '@ultimat3/core';
import { baseClient, type DbClient, type DbConnection, isReservable } from './client';
import { expectedQueryLoop } from './expected-loop';
import { withoutTimeouts } from './local-settings';
import { embeddedDev, embeddedResetFix } from './migrate-dev-fix';
import { MIGRATION_LOCK_RETRIES } from './migrate-lock-retry';
import { destructiveBit, ledgerAheadOfBuild } from './migrate-rollback';
import { migrateConcurrent, migrationConflict, rollbackStepsInvalid } from './migration-errors';
import type { LedgerRow, Migration } from './migration-ledger';
import {
  auditLedger,
  ensureLedger,
  LEDGER_TABLE,
  migrationChecksum,
  pendingMigrations,
  readLedger,
  rollbackTargets,
} from './migration-ledger';
import { applyMigrationStep } from './migration-step';
import { poolProfileFor } from './pool-profile';
import { retireAndContractPending } from './rolling';
import { retireAndContractTogether } from './rolling-errors';
import { announceSchemaChange, announcingFailure } from './schema-changed';
import { raw, sql } from './sql';

export type { LedgerRow, Migration } from './migration-ledger';
export {
  auditLedger,
  checksumOf,
  ensureLedger,
  isLedgerMissing,
  LEDGER_TABLE,
  migrationChecksum,
  pendingMigrations,
  readLedger,
} from './migration-ledger';

/** Stable, arbitrary: every Ultimate migrator contends on this one key. */
export const MIGRATION_LOCK_KEY = 4_919_202_607;

/**
 * How long a migrator waits for the lock before refusing. A deploy hook must fail rather than
 * hang: `pg_advisory_lock` blocks with no timeout, so a wedged predecessor held `helm upgrade
 * --wait` inside one statement with nothing in the logs and `backoffLimit` never reached. Long
 * enough that a genuinely slow migration ahead of us is waited out, short enough that a stuck one
 * becomes an exit code inside a deploy window.
 */
export const MIGRATION_LOCK_WAIT_MS = 60_000;

/** One poll per half-second: cheap against a lock that is usually free on the first try. */
export const MIGRATION_LOCK_POLL_MS = 500;

export interface AppliedMigration {
  readonly id: string;
  readonly name: string;
  readonly durationMs: number;
}

/** The `--json` payload of `x db migrate`. */
export interface MigrationReport {
  readonly applied: readonly AppliedMigration[];
  readonly skipped: readonly string[];
  readonly durationMs: number;
  readonly appVersion: string;
  /**
   * Ledger ids a NEWER build applied, when this build is a rollback onto them — accepted, never
   * applied or reverted (`migrate-rollback.ts`). Empty on every ordinary run.
   */
  readonly ahead: readonly string[];
}

export interface MigrateOptions {
  readonly migrations: readonly Migration[];
  /** The running build. Defaults to `APP_VERSION`, then `dev`. */
  readonly appVersion?: string | undefined;
  readonly client?: DbClient | undefined;
  /**
   * Skip the advisory lock, for a database only this process can reach — a branch, a test. No
   * shipped path passes it; every caller in the repo is a test (`migrate-pin.test.ts`).
   */
  readonly lock?: boolean | undefined;
  /** How long to wait for the lock before `X_MIGRATE_CONCURRENT`. Defaults to 60s. */
  readonly lockWaitMs?: number | undefined;
  /** `SET LOCAL lock_timeout` per migration. Defaults to the `migrate` role's profile. */
  readonly lockTimeoutMs?: number | undefined;
  /** Attempts past the first when `lock_timeout` fires (`migrate-lock-retry.ts`). Defaults to 5. */
  readonly lockRetries?: number | undefined;
  /** Seams for the wait between those attempts; a test reads the schedule. */
  readonly lockRetrySleep?: ((ms: number) => Promise<void>) | undefined;
  readonly lockRetryRandom?: Random | undefined;
  /** Whether a retire and its drop may land in one deploy. Defaults to core's `isProduction()`. */
  readonly production?: boolean | undefined;
}

/**
 * Core's, never a second read of the key: `x_migrations.app_version` and `x_backfills.app_version`
 * are two durable columns an operator reads side by side, and a package defaulting `APP_VERSION`
 * its own way would put two names on one build.
 */
export function runningAppVersion(explicit?: string | undefined): string {
  return explicit ?? appVersion();
}

/**
 * Hold the migration lock on **one** session for the whole of `fn`, which runs on that session.
 *
 * `pg_advisory_lock` is scoped to a Postgres session, not to a statement, so taking it on a pooled
 * handle locks whichever connection the pool lent for that one statement and then hands the
 * session back. Two things follow, and both were live: the unlock lands on a *different*
 * connection, answers `false` and leaves the lock held until that backend dies — so the next
 * migrator waits forever rather than for the migration; and the locking session, now idle for the
 * whole run, is closed by the pool's idle timeout (`migrate`'s is 10s), which releases the lock
 * mid-migration and lets a second deploy in. `ROLE=migrate` hid the first half by accident — its
 * pool is `max: 1`, so every statement found the same connection. No other role and no test has
 * that.
 *
 * `fn` receives the pinned session and must run every statement on it, for the same `max: 1`
 * reason read the other way: a statement sent to the pool while the pin is held waits for a
 * connection that cannot come back until the migration blocking on it has finished.
 */

/**
 * Take the lock, or refuse — never block forever.
 *
 * `pg_advisory_lock` has no timeout, and that is a deploy outage waiting for its trigger: a
 * predecessor OOM-killed on a network partition keeps its backend, and with it the lock, for hours.
 * The new `ROLE=migrate` pod then sits inside one statement printing nothing, `helm upgrade --wait`
 * blocks on a pod that is `Running` and healthy, and because the job never *fails*, `backoffLimit`
 * never fires. `pg_try_advisory_lock` answers immediately, so the wait becomes ours to bound and
 * the wedge becomes an exit code carrying the lock key and the pid to terminate.
 *
 * Declared as an expected loop: a poll is a loop the framework argued for, and a diagnostic that
 * reported it would teach an author to ignore the ones nobody argued for.
 */
async function acquireLock(session: DbClient, waitMs: number): Promise<void> {
  const started = performance.now();
  await expectedQueryLoop(
    'the migration lock is polled, not waited on, so a wedged migrator fails a deploy instead of hanging it',
    async () => {
      for (;;) {
        const row = await session.one<{ locked: boolean }>(
          sql`select pg_try_advisory_lock(${MIGRATION_LOCK_KEY}) as locked`,
        );
        if (row?.locked === true) return;
        // `waitMs` is screened at every call site: `NaN - elapsed` is `NaN`, `NaN <= 0` is false
        // and `Bun.sleep(Math.min(POLL, NaN))` does not sleep — so an unbounded wait is not what a
        // non-finite one produced, a tight spin re-taking `pg_try_advisory_lock` was.
        const remaining = waitMs - (performance.now() - started);
        if (remaining <= 0) {
          throw migrateConcurrent(MIGRATION_LOCK_KEY, Math.round(performance.now() - started));
        }
        await Bun.sleep(Math.min(MIGRATION_LOCK_POLL_MS, remaining));
      }
    },
  );
}

async function withAdvisoryLock<T>(
  client: DbClient,
  enabled: boolean,
  waitMs: number,
  fn: (session: DbClient) => Promise<T>,
): Promise<T> {
  if (!enabled) return fn(client);
  // Held by a `using` declaration, like every other pin in this package: the lock is taken after
  // the guard exists, so a rejecting `pg_advisory_lock` gives the connection back too.
  using pinned: DbConnection | undefined = isReservable(client)
    ? await client.reserve()
    : undefined;
  const session: DbClient = pinned ?? client;
  await acquireLock(session, waitMs);
  try {
    return await fn(session);
  } finally {
    // Best-effort, and only here: an unlock that rejects would mask the failure that ended the
    // migration, and it can only reject on a session that is already broken — whose locks Postgres
    // drops when it ends. It runs before the pin is disposed, so the unlock reaches the session
    // that took the lock.
    await session
      .execute(sql`select pg_advisory_unlock(${MIGRATION_LOCK_KEY})`)
      .catch(() => undefined);
  }
}

/**
 * `fn` on one session that holds the migration lock from before it to after it, and that no timeout of
 * the role's bounds: for the DDL no transaction may hold.
 */
export const withMigrationLock = async <T>(
  client: DbClient,
  waitMs: number,
  fn: (session: DbClient) => Promise<T>,
): Promise<T> =>
  withAdvisoryLock(client, true, finiteCount('withMigrationLock', 'waitMs', waitMs, 0), (session) =>
    withoutTimeouts(session, () => fn(session)),
  );

/**
 * `migrate` role's profile whatever role is running, because the statement is a migration whatever
 * process issues it: `x db migrate` from a laptop, `x dev`'s boot and `ROLE=migrate` all take the
 * same `ACCESS EXCLUSIVE` locks against the same tables.
 */
function migrationLockTimeoutMs(explicit: number | undefined): number {
  // Screened here, where BOTH `migrate()` and `rollback()` resolve it, and before either takes the
  // advisory lock. `lockWaitMs` beside it was screened from the start and this one was not, so
  // `Number(process.env.…)` on an unset variable travelled all the way to `SET LOCAL lock_timeout
  // = NaN`, which the server rejects inside the migration's own transaction — the option that was
  // wrong appears nowhere in what the deploy prints. `finiteCount`, never a second bound checker.
  return finiteCount(
    'migrate',
    'lockTimeoutMs',
    explicit ?? poolProfileFor('migrate').lockTimeoutMs,
    0,
  );
}

/** Screened beside `lockTimeoutMs`, before the advisory lock, for the reason given there. */
const migrationLockRetries = (explicit: number | undefined): number =>
  finiteCount('migrate', 'lockRetries', explicit ?? MIGRATION_LOCK_RETRIES, 0);

export async function migrate(options: MigrateOptions): Promise<MigrationReport> {
  const client = options.client ?? baseClient();
  const appVersion = runningAppVersion(options.appVersion);
  const lockTimeoutMs = migrationLockTimeoutMs(options.lockTimeoutMs);
  const retries = migrationLockRetries(options.lockRetries);
  const started = performance.now();

  return withAdvisoryLock(
    client,
    options.lock !== false,
    finiteCount('migrate', 'lockWaitMs', options.lockWaitMs ?? MIGRATION_LOCK_WAIT_MS, 0),
    async (session) => {
      await ensureLedger(session);
      const read = await readLedger(session);
      // A rollback to an older image meets rows the newer build applied. Accepted, applied over by
      // nothing, and said out loud: the pre-upgrade Job failing here was the rollback failing.
      const rolledBack = ledgerAheadOfBuild(read, options.migrations);
      const ledger = rolledBack?.known ?? read;
      auditLedger(ledger, options.migrations, appVersion);
      const ahead = rolledBack?.ahead.map((row) => row.id) ?? [];
      if (rolledBack !== undefined) {
        logger.warn('ultimate migrate ledger ahead of build', {
          appVersion,
          ahead,
          aheadAppVersions: [...new Set(rolledBack.ahead.map((row) => row.app_version))],
          cause: `the ledger holds ${ahead.length} migration(s) newer than every one build "${appVersion}" ships — a rollback onto a newer build's schema; nothing was applied`,
          fix: 'x db migrate --json   # after the rollback, from the newer build: it finds its migrations already applied',
        });
      }

      const pending = pendingMigrations(ledger, options.migrations);
      // Before the first BEGIN, so nothing is half done. Only where a previous release can be
      // running: a non-empty ledger in production. A fresh database, a template or a branch has no
      // old pods to break and replays both freely.
      if (ledger.length > 0 && (options.production ?? isProduction())) {
        const pair = retireAndContractPending(pending);
        if (pair !== undefined) throw retireAndContractTogether(pair);
      }
      // A statement per migration and a transaction per migration is the point, not an N+1 to batch:
      // one failed `up` must leave the ledger describing exactly the migrations that did run, and a
      // batch commits or loses all of them together. Declared here so a diagnostic reports the loops
      // nobody argued for and stays quiet about this one.
      const applied = await expectedQueryLoop(
        'each migration applies in its own transaction, so a failure leaves an exact ledger',
        async () => {
          const done: AppliedMigration[] = [];
          for (const migration of pending) {
            const at = performance.now();
            // Inside a transaction, or — a migration marked `-- transaction: false` — statement by
            // statement outside one (`migration-step.ts`). Either way the ledger row is written
            // only after the last statement succeeded, on the lock's own session.
            await announcingFailure(session, () =>
              applyMigrationStep(session, {
                id: migration.id,
                up: migration.up,
                script: migration.up,
                lockTimeoutMs,
                lockRetry: {
                  retries,
                  sleep: options.lockRetrySleep,
                  random: options.lockRetryRandom,
                },
                // The bit an OLDER build reads on a rollback (`migrate-rollback.ts`): recorded here,
                // by the build that knows the SQL, because the one rolled back to never sees it.
                record: async (client) => {
                  const durationMs = Math.round(performance.now() - at);
                  await client.execute(sql`
                insert into ${raw(LEDGER_TABLE)}
                  (id, name, checksum, app_version, duration_ms, destructive)
                values (${migration.id}, ${migration.name}, ${migrationChecksum(migration)},
                        ${appVersion}, ${durationMs}, ${destructiveBit(migration)})
              `);
                  // Beside the ledger row, so it is delivered when this migration commits and a
                  // listener re-reads a catalog holding it — never for one that rolled back.
                  await announceSchemaChange(client);
                },
              }),
            );
            done.push({
              id: migration.id,
              name: migration.name,
              durationMs: Math.round(performance.now() - at),
            });
          }
          return done;
        },
      );

      return {
        applied,
        skipped: ledger.map((row) => row.id),
        durationMs: Math.round(performance.now() - started),
        appVersion,
        ahead,
      };
    },
  );
}

export interface RollbackOptions {
  readonly migrations: readonly Migration[];
  readonly client?: DbClient | undefined;
  /**
   * How many applied migrations to reverse, most recently applied first (not highest id). A
   * positive integer; defaults to 1.
   */
  readonly steps?: number | undefined;
  /**
   * Skip the advisory lock, for a database only this process can reach — a branch, a test. No
   * shipped path passes it; every caller in the repo is a test (`migrate-pin.test.ts`).
   */
  readonly lock?: boolean | undefined;
  /** How long to wait for the lock before `X_MIGRATE_CONCURRENT`. Defaults to 60s. */
  readonly lockWaitMs?: number | undefined;
  /** `SET LOCAL lock_timeout` per reversal. Defaults to the `migrate` role's profile. */
  readonly lockTimeoutMs?: number | undefined;
  /** Attempts past the first when `lock_timeout` fires. Defaults to 5, as `migrate`'s does. */
  readonly lockRetries?: number | undefined;
  /**
   * Asked once, under the lock, with the exact rows about to be reversed and before the first
   * `down`: throw (or reject) to refuse — an `async` callback is assignable here and its promise
   * is AWAITED, so an async consent settles before any SQL runs (the type stays `void`: widening
   * it is a public-API change). The caller's consent rule (`x db rollback` outside development) is
   * judged here because only the lock's own ledger read says which rows those are.
   */
  readonly confirm?: ((targets: readonly LedgerRow[]) => void) | undefined;
}

/**
 * Reverse the `steps` most recently APPLIED migrations — by `applied_at`, not by id, so a migration
 * merged late is the first undone (`rollbackTargets`). `x db rollback` is the command over it.
 */
export async function rollback(options: RollbackOptions): Promise<readonly string[]> {
  const client = options.client ?? baseClient();
  const steps = options.steps ?? 1;
  // Before the lock and before the ledger read: `slice(0, -1)` is "all but the newest", not
  // "one fewer", so an unvalidated count reverses migrations nobody asked about.
  if (!Number.isSafeInteger(steps) || steps < 1) throw rollbackStepsInvalid(steps);
  const lockTimeoutMs = migrationLockTimeoutMs(options.lockTimeoutMs);
  const retries = migrationLockRetries(options.lockRetries);
  const known = new Map(options.migrations.map((migration) => [migration.id, migration]));

  // The same lock `migrate` takes, because the race is the same one: a rollback reversing the id a
  // migrator is applying leaves a ledger that describes neither, and the ledger read below decides
  // what to reverse — outside the lock it can be stale before the first `down` runs.
  return withAdvisoryLock(
    client,
    options.lock !== false,
    finiteCount('migrate', 'lockWaitMs', options.lockWaitMs ?? MIGRATION_LOCK_WAIT_MS, 0),
    async (session) => {
      const ledger = await readLedger(session);
      const targets = rollbackTargets(ledger, steps);
      await options.confirm?.(targets);

      // The same deliberate loop as `migrate`, read backwards: one transaction per `down`, most
      // recently applied first, so a `down` that fails leaves every migration applied before it
      // still applied and recorded.
      return expectedQueryLoop(
        'each migration reverses in its own transaction, newest first, so a failure stops exactly there',
        async () => {
          const reverted: string[] = [];
          for (const row of targets) {
            const migration = known.get(row.id);
            if (migration === undefined) {
              throw migrationConflict(
                `migration "${row.id}" is in the ledger but not in this build, so its down SQL is unknown`,
                // Same reason as `auditLedger`'s: psql works where the CLI is absent. The `down` SQL
                // only exists in the build that shipped it, so the fix reads which build that was.
                // On the embedded database no other build exists and psql has no URL to dial.
                embeddedDev()
                  ? embeddedResetFix(
                      'the file holding this migration and its down SQL is gone from the checkout; to keep the rows, restore it (git status --short -- packages/db/migrations) and run x db rollback',
                    )
                  : `psql "$DATABASE_URL" -c "select id, app_version from ${renderFixShellArg(LEDGER_TABLE, '<ledger table>')} ` +
                      `order by applied_at desc, id desc limit 5"   # deploy the build that shipped the migration ` +
                      `whose id is base64 ${Buffer.from(row.id, 'utf8').toString('base64')}, ` +
                      'and roll back there — its down SQL exists nowhere else',
              );
            }
            // The marker on `up` governs `down` too: the reversal of a concurrent build is a
            // concurrent drop, refused inside a transaction just the same.
            await announcingFailure(session, () =>
              applyMigrationStep(session, {
                id: migration.id,
                up: migration.up,
                script: migration.down,
                lockTimeoutMs,
                lockRetry: { retries },
                record: async (client) => {
                  await client.execute(sql`delete from ${raw(LEDGER_TABLE)} where id = ${row.id}`);
                  await announceSchemaChange(client);
                },
              }),
            );
            reverted.push(row.id);
          }
          return reverted;
        },
      );
    },
  );
}

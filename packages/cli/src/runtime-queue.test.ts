// The queue installs two process-global accessors and every framework table this process owns, so
// two things are worth pinning: stopping it takes both accessors back, and `applySchema` really
// applied each table. A leaked `jobDriver()` is invisible until the NEXT command in the same
// process reuses it over a closed database; a missing table is invisible until the first request.
// One `initdb` per file: the first boot's data directory is the template every later boot copies.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no recursive copy, no mkdtemp and no recursive remove.
import { cp, mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { getIdempotencyStore } from '@ultimat3/action';
import {
  type DbClient,
  dbClientInstalled,
  dbUnavailable,
  POOL_MAX_ENV,
  REPLICA_URL_ENV,
  raw,
  setDbClient,
  withTransaction,
} from '@ultimat3/db';
import { configureHttp, resetHttpConfig } from '@ultimat3/http';
import { eventBus, jobDriver, memoryJobDriver } from '@ultimat3/jobs';
import { resetJobDriver } from '@ultimat3/jobs/adapter';
import { resolveServices } from './runtime-bindings';
import type { RuntimeOverrides } from './runtime-overrides';
import type { RunningQueue } from './runtime-queue';
import { startDb, startQueue } from './runtime-queue';

const ROOT = `${import.meta.dir}/../.queue-fixture`;

/**
 * Booting embedded Postgres is seconds of real work, and bun's default budget is 5s — close
 * enough to it that a loaded machine, not the code, would decide this file. Explicit and generous
 * so a hang is reported as a hang.
 */
const BOOT_TIMEOUT_MS = 60_000;

let running: RunningQueue | undefined;

/**
 * A booted app root, `initdb` and the framework schema both paid ONCE: that boot is the real
 * `startQueue` on a fresh directory, so what it applied is what every test below asks about. Each
 * test then boots over a copy, which PGlite resumes in a fraction of the cost (`ensureSchema` reads
 * the stamp and applies nothing) — five cold boots were ~15 s of this file's ~15.6 s.
 */
let template = '';

/** `startQueue` over a private copy of the template — never over the template itself. */
async function bootQueue(overrides?: RuntimeOverrides): Promise<RunningQueue> {
  await rm(ROOT, { recursive: true, force: true });
  await cp(template, ROOT, { recursive: true });
  const queue = await startQueue(resolveServices(ROOT, {}), overrides);
  running = queue;
  return queue;
}

afterEach(async () => {
  await running?.stop();
  running = undefined;
  resetJobDriver();
  resetHttpConfig();
  setDbClient(undefined);
  await rm(ROOT, { recursive: true, force: true });
}, BOOT_TIMEOUT_MS);

describe('startQueue', () => {
  // Inside this block, so the env-only cases below never pay the template's `initdb`.
  beforeAll(async () => {
    template = await mkdtemp(join(tmpdir(), 'ultimate-queue-template-'));
    const first = await startQueue(resolveServices(template, {}));
    await first.stop();
  }, BOOT_TIMEOUT_MS);

  afterAll(async () => {
    await rm(template, { recursive: true, force: true });
  });

  test(
    'installs the ambient job driver, then clears it on stop',
    async () => {
      const queue = await bootQueue();

      expect(jobDriver()).toBe(queue.jobs);
      expect(eventBus()).toBe(queue.events);
      // Over the boot's own `postgresJobDriver`, a publish wakes its waiters in the same statement.
      expect(queue.events.wakes).toBe(true);

      await queue.stop();
      running = undefined;

      // The bug this pins: `stop()` used to clear only the database client, so the next command
      // saw a driver already installed, skipped queue startup, and queried a closed socket.
      expect(jobDriver()).toBeUndefined();
      // The event bus too (s2-cli #8): left installed, `publishEvent` and `step.waitForEvent` ran
      // over the closed pool for the rest of the process.
      expect(eventBus()).not.toBe(queue.events);
    },
    BOOT_TIMEOUT_MS,
  );

  // An app's own queue is closed first, and its rejection ended the stop there: this process kept
  // every connection of the pools behind it, and the data directory's lock with them.
  test(
    'a queue whose close rejects still gives back the database, and the rejection is the answer',
    async () => {
      const refused = dbUnavailable('the queue would not close');
      const closing: string[] = [];
      const queue = await bootQueue({
        jobs: {
          ...memoryJobDriver(),
          close: () => {
            closing.push('jobs');
            return Promise.reject(refused);
          },
        },
      });
      const close = queue.db.close.bind(queue.db);
      queue.db.close = async () => {
        await close();
        closing.push('db');
      };
      running = undefined;
      await expect(queue.stop()).rejects.toBe(refused);
      expect(closing).toEqual(['jobs', 'db']);
      expect([dbClientInstalled(), jobDriver()]).toEqual([false, undefined]);
    },
    BOOT_TIMEOUT_MS,
  );

  // A driver handed in by the app keeps no `x_jobs` rows on this database, so a wake would find
  // none: the bus stays a poller and its waiters keep the 30 s backstop.
  test(
    'an override driver gets a bus that does not wake',
    async () => {
      const queue = await bootQueue({ jobs: memoryJobDriver() });
      expect(queue.events.wakes).toBe(false);
    },
    BOOT_TIMEOUT_MS,
  );

  // The store the retention sweep has to purge is the one the boot INSTALLED — a second one built
  // beside it would sweep on the default window even where this boot had configured another.
  test(
    'hands back the shared idempotency store it installed',
    async () => {
      const queue = await bootQueue();
      // `runtime.ts` supplied none, so the boot built — and installed — its own.
      const own = queue.idempotency ?? expect.unreachable('the boot builds the default store');
      expect(own.scope).toBe('shared');
      expect(getIdempotencyStore()).toBe(own);
    },
    BOOT_TIMEOUT_MS,
  );

  // The deadline an in-flight record is reclaimed after is the APP's `requestTimeoutMs`, and the
  // app declares it (`configureHttp`, at module scope) AFTER this boot built the store — so it is
  // read per reservation. A number restated in the store disagreed with a 5s app for 25 seconds.
  test(
    'the installed store reclaims on the request deadline the app configured, declared after boot',
    async () => {
      const queue = await bootQueue();
      // Reserved inside a transaction and never settled: the record a dead request leaves.
      await withTransaction(async () => {
        expect((await queue.idempotency?.reserve('k', 'hash'))?.created).toBe(true);
      });
      await queue.db.execute(
        raw("update x_idempotency set created_at = created_at - interval '10 seconds'"),
      );

      // Ten seconds old, under the 30s default: still somebody's.
      expect((await queue.idempotency?.reserve('k', 'hash'))?.created).toBe(false);
      configureHttp({ requestTimeoutMs: 5_000 });
      expect((await queue.idempotency?.reserve('k', 'hash'))?.created).toBe(true);
    },
    BOOT_TIMEOUT_MS,
  );

  // Asked of the DATABASE, never of the constant list `applySchema` iterates — a list this test
  // restated would pass on the day the boot stopped applying one of them. `x_rate_limit` is the
  // one that was missing: `postgresRateLimitStore` was installable through
  // `runtime.rateLimitStore` while nothing had ever created its relation, so the FIRST request a
  // shared-limit deployment served was the thing that discovered it. The auth pair is the same
  // failure one door along: `defineAuth` builds its limiter when the APP's modules import, which
  // is after this boot, so the first failed sign-in would be what found the missing relation.
  test(
    'applies every framework table the boot owns, x_rate_limit and the auth pair included',
    async () => {
      const queue = await bootQueue();

      const rows = await queue.db.query<{ readonly table_name: string }>(
        raw("select table_name from information_schema.tables where table_schema = 'public'"),
      );
      const tables = rows.map((row) => row.table_name);

      expect(tables).toContain('x_jobs');
      expect(tables).toContain('x_idempotency');
      expect(tables).toContain('x_rate_limit');
      expect(tables).toContain('x_auth_lockouts');
      // `postgresAuditSink` is installed by no boot on purpose — there is no default sink, so
      // X_AUDIT_SINK_MISSING keeps firing — but its relation has to exist before the first app
      // that DOES install one writes, or `audit: true` fails with `relation "x_audit" does not
      // exist` wrapped as X_AUDIT_SINK_FAILED.
      expect(tables).toContain('x_audit');
    },
    BOOT_TIMEOUT_MS,
  );
});

/**
 * The queue's database half reads an environment, and until 2026-09 it read the WRONG one:
 * `startQueue` called `startDb(services)` and let the parameter fall back to `process.env`, while
 * the middleware that opens the replica scope is decided from the boot's own `options.env`
 * (`cmd-dev.ts`, `serve.ts`). A container whose env reached the process one way and the boot the
 * other got a routed client with no scope, or a scope with no standby — and both halves report
 * nothing at all, because a replica that is never read looks exactly like one that is not there.
 *
 * No `db.ping()` here and no database: `postgresClient` connects on the first statement, so
 * this asks only which URL the pair was built from.
 */
describe('unit · which environment the boot builds its client from', () => {
  const EXTERNAL = { DATABASE_URL: 'postgres://localhost:5432/app' } as const;
  const STANDBY = 'postgres://standby:5432/app';

  const withProcessReplica = <T>(value: string | undefined, body: () => T): T => {
    const before = process.env[REPLICA_URL_ENV];
    if (value === undefined) delete process.env[REPLICA_URL_ENV];
    else process.env[REPLICA_URL_ENV] = value;
    try {
      return body();
    } finally {
      if (before === undefined) delete process.env[REPLICA_URL_ENV];
      else process.env[REPLICA_URL_ENV] = before;
    }
  };

  test('the standby comes from the env the boot was HANDED, not from process.env', () => {
    const services = resolveServices(ROOT, EXTERNAL);
    // The dangerous direction first: the process says there is a standby and the boot's own env
    // does not, which is what a `x jobs` run inside a shell with a stale variable looks like.
    const ignored = withProcessReplica(STANDBY, () => startDb(services, { ...EXTERNAL }, false));
    expect(ignored.replica).toBeUndefined();

    const attached = withProcessReplica(undefined, () =>
      startDb(services, { ...EXTERNAL, [REPLICA_URL_ENV]: STANDBY }, false),
    );
    expect(attached.replica).toBeDefined();
    // And the ambient client is the PAIR, which is the object a repository reads through.
    expect(attached.client).not.toBe(attached.replica);
  });

  // The served roles install this client, so `defaultClient()` never runs and `DATABASE_POOL_MAX`
  // had no other reader: a fleet capped at 4 per web pod ran 20, and its first roll was refused
  // `53300 too many connections for role`.
  test('DATABASE_POOL_MAX from the boot env caps the primary and the standby', () => {
    const services = resolveServices(ROOT, EXTERNAL);
    const started = startDb(
      services,
      { ...EXTERNAL, [POOL_MAX_ENV]: '4', [REPLICA_URL_ENV]: STANDBY },
      false,
    );
    expect('profile' in started.client && started.client.profile.max).toBe(4);
    expect(started.replica?.profile.max).toBe(4);
  });

  // The primary is built before the standby is attached: an attach that throws (a replica URL
  // refused at construction) used to leave that pool open with nothing holding it to close.
  test('an attach that throws closes the primary it was handed, installs nothing, and rethrows', async () => {
    setDbClient(undefined);
    const services = resolveServices(ROOT, EXTERNAL);
    const failure = dbUnavailable('replica');
    let closing: Promise<void> | undefined;
    const attach = (client: DbClient): never => {
      // The primary `startDb` built: a pool, so it has a `close` to observe.
      const primary = client as DbClient & { close(): Promise<void> };
      const close = primary.close.bind(primary);
      primary.close = () => {
        closing = close();
        return closing;
      };
      throw failure;
    };
    expect(() => startDb(services, { ...EXTERNAL }, false, attach)).toThrow(failure);
    expect(closing).toBeDefined();
    await closing;
    expect(dbClientInstalled()).toBe(false);
  });

  // `startQueue` sizes a worker from its job slots (`bootPoolProfile`) and hands the number here:
  // the primary and the standby both take it, never `DATABASE_POOL_MAX`'s absence.
  test('a sized pool from the boot reaches the primary and the standby', () => {
    const services = resolveServices(ROOT, EXTERNAL);
    const env = { ...EXTERNAL, ROLE: 'worker', [REPLICA_URL_ENV]: STANDBY };
    const started = startDb(services, env, false, undefined, { max: 7 });
    expect('profile' in started.client && started.client.profile.max).toBe(7);
    expect(started.replica?.profile.max).toBe(7);
  });

  test('an unset DATABASE_POOL_MAX keeps the role default', () => {
    const services = resolveServices(ROOT, EXTERNAL);
    const started = startDb(services, { ...EXTERNAL }, false);
    expect('profile' in started.client && started.client.profile.max).toBeGreaterThan(4);
  });
});

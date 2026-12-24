// An index somebody builds or repairs while the migrate step runs. Postgres hides from one role
// WHICH index another builds, so a build read as a dead INVALID index: the step tried to drop it
// until its retries ran out and the deploy failed, or dropped the one just repaired. Every statement
// that builds an index is held half way here; an autovacuum's lock must not pass for a build.
//
// Skips unless `TEST_DATABASE_URL` is set — never `DATABASE_URL`: this file creates and drops a
// database and a role.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { postgresClient, raw } from '@ultimat3/db';
import { applyLockedSchema } from './framework-schema-apply';

const url = Bun.env['TEST_DATABASE_URL'];
const describeLive = url === undefined ? describe.skip : describe;
const PROBE_DB = probeDatabaseName('x_schema_building_probe');
const MIGRATE_ROLE = `${PROBE_DB}_migrate`;
const TIMEOUT_MS = 60_000;
const INDEX = 'x_accounts_user_id_idx';
const BUILD = `create index concurrently ${INDEX} on x_accounts (user_id)`;

const probeUrl = (role?: string): string => {
  const parsed = new URL(url ?? 'postgres://unset');
  parsed.pathname = `/${PROBE_DB}`;
  if (role !== undefined) {
    parsed.username = role;
    parsed.password = 'probe';
  }
  return parsed.href;
};

const admin = async <R = unknown>(
  statement: string,
  values: readonly unknown[] = [],
): Promise<readonly R[]> => {
  const sql = new Bun.SQL(url ?? '', { max: 1 });
  try {
    return [...(await sql.unsafe(statement, [...values]))] as R[];
  } finally {
    await sql.end();
  }
};

const dropProbe = async (): Promise<void> => {
  await admin(`drop database if exists ${PROBE_DB} with (force)`);
  await admin(`drop role if exists ${MIGRATE_ROLE}`);
};

let migrate: PostgresClient | undefined;
/** The migrate step's client: a role that owns the tables and may read nobody else's sessions. */
const db = (): PostgresClient => migrate as PostgresClient;

/** The operator, a role of their own: one pinned connection each, closed after the test. */
interface Session {
  readonly run: (statement: string) => Promise<unknown>;
  readonly end: () => Promise<void>;
}
const open: Session[] = [];
async function operator(role?: string): Promise<Session> {
  const pool = new Bun.SQL(probeUrl(role), { max: 1 });
  const pinned = await pool.reserve();
  const session: Session = {
    run: (statement) => pinned.unsafe(statement, []),
    end: async () => {
      await pinned.unsafe('rollback', []).catch(() => undefined);
      pinned.release();
      await pool.end();
    },
  };
  open.push(session);
  return session;
}

const validity = async (name = INDEX): Promise<boolean | undefined> =>
  (
    await db().query<{ readonly valid: boolean }>(
      raw(`select indisvalid as valid from pg_index where indexrelid = to_regclass('${name}')`),
    )
  )[0]?.valid;

const oidOf = async (name: string): Promise<number | undefined> =>
  (
    await db().query<{ readonly oid: number }>(
      raw(`select to_regclass('${name}')::oid::int as oid`),
    )
  )[0]?.oid;

/** The locks on `x_accounts` that others hold, or wait for: what a dead index is told apart by. */
const locksOn = async (which: 'l.granted' | 'not l.granted'): Promise<readonly string[]> =>
  (
    await db().query<{ readonly mode: string }>(
      raw(
        `select distinct l.mode from pg_locks l where l.relation = 'x_accounts'::regclass and ${which} and l.pid <> pg_backend_pid() order by 1`,
      ),
    )
  ).map(({ mode }) => mode);

/** Some backend of this database is inside `hold()`: a build that has begun and cannot end. */
const waitsAtTheGate = async (): Promise<boolean> =>
  (
    await db().query(
      raw(
        "select 1 from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())",
      ),
    )
  ).length > 0;

const until = async (met: () => Promise<boolean>): Promise<void> => {
  const deadline = performance.now() + 10_000;
  while (!(await met())) {
    expect(performance.now()).toBeLessThan(deadline);
    await Bun.sleep(20); // real-clock: a statement inside Postgres, which no fake timer moves
  }
};

/** Starts `statement` behind an open write, which holds it at its first wait: index made, INVALID. */
async function heldBuild(statement: string, name: string) {
  const writer = await operator();
  const builder = await operator();
  await writer.run('begin');
  await writer.run(`lock table x_accounts in row exclusive mode`);
  // `then`, or the driver never sends it: its query runs once somebody waits for it.
  const building = builder.run(statement).then(() => 'built');
  await until(async () => (await validity(name)) !== undefined);
  return async (): Promise<string> => {
    await writer.run('commit');
    return building;
  };
}

/** What a concurrent build that failed leaves: the index there, INVALID, and nobody building it. */
async function leaveInvalid(): Promise<void> {
  const session = await operator();
  await session.run("insert into x_users (id, email) values (gen_random_uuid(), 'a@example.test')");
  await session.run(
    "insert into x_accounts (id, user_id, provider, provider_account_id) select gen_random_uuid(), id, 'p', '1' from x_users",
  );
  const failed = await session
    .run(BUILD.replace('(user_id)', '((1 / (length(provider) - 1)))'))
    .then(
      () => 'built',
      () => 'failed',
    );
  expect([failed, await validity()]).toEqual(['failed', false]);
}

const applied = (retries: number): Promise<string> =>
  applyLockedSchema(db(), { retries }).then(
    () => 'applied',
    (error: unknown) => String((error as { readonly code?: unknown }).code),
  );

const createProbe = async (): Promise<void> => {
  await dropProbe();
  await sweepProbeDatabases({ query: admin }, PROBE_DB);
  await admin(`create role ${MIGRATE_ROLE} login password 'probe'`);
  await admin(`create database ${PROBE_DB} owner ${MIGRATE_ROLE}`);
  migrate = postgresClient({ url: probeUrl(MIGRATE_ROLE) });
  await applyLockedSchema(db());
  await db().execute(raw(`drop index ${INDEX}`));
};

const endSessions = async (): Promise<void> => {
  for (const session of open.splice(0)) await session.end();
};

const removeProbe = async (): Promise<void> => {
  await endSessions();
  await migrate?.close();
  migrate = undefined;
  await dropProbe();
};

describeLive('live · an index built by another role than the one that migrates', () => {
  beforeEach(createProbe, TIMEOUT_MS);
  afterEach(removeProbe, TIMEOUT_MS);

  test(
    'while it is being built it is left alone, and the step goes on',
    async () => {
      const finish = await heldBuild(BUILD, INDEX);
      expect(await applied(0)).toBe('applied');
      expect(await finish()).toBe('built');
      expect(await validity()).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    'left INVALID under a vacuum it is no build: refused while the lock is held, built after',
    async () => {
      await leaveInvalid();
      const vacuum = await operator();
      await vacuum.run('begin');
      // The one lock a VACUUM and a concurrent build both hold on their table.
      await vacuum.run('lock table x_accounts in share update exclusive mode');
      expect(await applied(0)).toBe('X_FRAMEWORK_SCHEMA_FAILED');
      expect(await validity()).toBe(false);
      await vacuum.run('commit');
      expect(await applied(0)).toBe('applied');
      expect(await validity()).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    'left INVALID beside another build on its table, it waits for the next migrate step',
    async () => {
      await leaveInvalid();
      const finish = await heldBuild(
        'create index concurrently app_own_idx on x_accounts (provider)',
        'app_own_idx',
      );
      // Nothing could drop it now: the build holds the table until it ends.
      expect(await applied(0)).toBe('applied');
      expect(await validity()).toBe(false);
      expect(await finish()).toBe('built');
      expect(await applied(0)).toBe('applied');
      expect(await validity()).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    'repaired while the drop waits for the table, it is kept',
    async () => {
      await leaveInvalid();
      const before = await oidOf(INDEX);
      const repair = await operator();
      await repair.run('begin');
      await repair.run('lock table x_accounts in share update exclusive mode');
      // What a build that ends between the step's look and its drop has done by then.
      await repair.run(
        `update pg_index set indisvalid = true where indexrelid = '${INDEX}'::regclass`,
      );
      const applying = applied(0);
      await until(async () => (await locksOn('not l.granted')).length > 0);
      await repair.run('commit');
      expect(await applying).toBe('applied');
      expect([await validity(), await oidOf(INDEX)]).toEqual([true, before]);
    },
    TIMEOUT_MS,
  );
});

const SHARE = 'ShareLock';
const CONCURRENT = 'ShareUpdateExclusiveLock';
const REWRITE = 'AccessExclusiveLock,ShareLock';

/**
 * Every statement that builds an index; the locks it holds on the table half way through, and what
 * it leaves of an INVALID index that was there before it. Each build evaluates `hold()`, which
 * waits for the lock the test took: no clock decides whether it is still running.
 */
const BUILDS: readonly (readonly [string, string, 'repaired' | 'left INVALID'])[] = [
  ['create index app_new_idx on x_accounts (hold(provider))', SHARE, 'left INVALID'],
  [
    'create index concurrently app_new_idx on x_accounts (hold(provider))',
    CONCURRENT,
    'left INVALID',
  ],
  [`reindex index ${INDEX}`, SHARE, 'repaired'],
  ['reindex table x_accounts', SHARE, 'repaired'],
  [`reindex index concurrently ${INDEX}`, CONCURRENT, 'repaired'],
  ['reindex table concurrently x_accounts', CONCURRENT, 'left INVALID'],
  ['vacuum full x_accounts', REWRITE, 'repaired'],
  ['cluster x_accounts using app_plain_idx', REWRITE, 'repaired'],
  // Sorted by `hold()`, so it waits while it copies the rows: no index is being built yet.
  ['cluster x_accounts using app_held_idx', 'AccessExclusiveLock', 'repaired'],
  [
    'alter table x_accounts drop constraint x_accounts_pkey, add primary key (held)',
    REWRITE,
    'left INVALID',
  ],
  // Reported in no progress view: its lock is all there is to see.
  ['alter table x_accounts set unlogged', REWRITE, 'repaired'],
];

describeLive('live · each statement that builds an index, half way through', () => {
  beforeAll(async () => {
    await createProbe();
    const root = await operator();
    const hold = 'immutable language plpgsql as $$ begin perform pg_advisory_xact_lock_shared(1);';
    for (const statement of [
      `create function hold(v text) returns text ${hold} return v; end $$`,
      `create function hold_cmp(a text, b text) returns int ${hold} return bttextcmp(a, b); end $$`,
      // The one way to hold a primary key's build: a column whose type compares through `hold_cmp`.
      'create operator class hold_ops for type text using btree as operator 1 <, operator 2 <=, operator 3 =, operator 4 >=, operator 5 >, function 1 hold_cmp(text, text)',
      'create type held as range (subtype = text, subtype_opclass = hold_ops)',
      "insert into x_users (id, email) values (gen_random_uuid(), 'a@example.test')",
      "insert into x_accounts (id, user_id, provider, provider_account_id) select gen_random_uuid(), id, 'p', n from x_users, unnest(array['1', '2', '3']) n",
      'alter table x_accounts add column held held',
      'update x_accounts set held = held(provider_account_id, null)',
      'create index app_held_idx on x_accounts (hold(provider))',
      'create index app_plain_idx on x_accounts (id)',
    ]) {
      await root.run(statement);
    }
  }, TIMEOUT_MS);
  afterEach(endSessions, TIMEOUT_MS);
  afterAll(removeProbe, TIMEOUT_MS);

  describe.each([
    ['another role', undefined],
    ['the migrate role itself', MIGRATE_ROLE],
  ])('by %s', (_who, role) => {
    test.each(BUILDS)(
      '%s',
      async (statement, locks, outcome) => {
        const gate = await operator();
        await gate.run(`drop index if exists app_new_idx, ${INDEX}`);
        await gate.run('alter table x_accounts set logged');
        await gate.run('select pg_advisory_lock(1)');
        const failing = await operator(MIGRATE_ROLE);
        await failing.run("set statement_timeout = '100ms'");
        await failing
          .run(`create index concurrently ${INDEX} on x_accounts (hold(provider))`)
          .catch(() => undefined);
        expect(await validity()).toBe(false);
        const dead = await oidOf(INDEX);

        const builder = await operator(role);
        // `cluster` sorts where it may not walk the index.
        await builder.run('set enable_indexscan = off');
        const building = builder.run(statement).then(() => 'built');
        await until(waitsAtTheGate);
        expect((await locksOn('l.granted')).join()).toBe(locks);
        expect(await applied(0)).toBe('applied');
        expect([await validity(), await oidOf(INDEX)]).toEqual([false, dead]);

        await gate.run('select pg_advisory_unlock(1)');
        expect(await building).toBe('built');
        expect(await validity()).toBe(outcome === 'repaired');
        const left = await oidOf(INDEX);
        expect(await applied(0)).toBe('applied');
        expect(await validity()).toBe(true);
        // Repaired by the statement, it is the index that stays; dead, it is a new one.
        expect((await oidOf(INDEX)) === left).toBe(outcome === 'repaired');
      },
      TIMEOUT_MS,
    );
  });
});

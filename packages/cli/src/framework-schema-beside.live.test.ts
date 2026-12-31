// An index of a framework table that is large: the migrate step builds it while the table is written
// to, where a plain build stops every write until it is done. Held half way here by an open write, so
// no clock decides whether it is still building; the table is large, and nothing analyzed it since.
//
// Skips unless `TEST_DATABASE_URL` is set — never `DATABASE_URL`: this file creates and drops a
// database.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PostgresClient, PostgresClientOptions } from '@ultimat3/db';
import { postgresClient, raw } from '@ultimat3/db';
import { applyLockedSchema } from './framework-schema-apply';
import { LARGE_TABLE_BYTES } from './framework-schema-plan';

const url = Bun.env['TEST_DATABASE_URL'];
const describeLive = url === undefined ? describe.skip : describe;
const PROBE_DB = probeDatabaseName('x_schema_beside_probe');
const TIMEOUT_MS = 60_000;
const TABLE = 'x_users';
const INDEX = 'x_users_org_id_idx';
const UNIQUE = 'x_users_external_id_key';

const probeUrl = (): string => {
  const parsed = new URL(url ?? 'postgres://unset');
  parsed.pathname = `/${PROBE_DB}`;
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

const open: PostgresClient[] = [];
const connect = (profile: PostgresClientOptions['profile'] = {}): PostgresClient => {
  const client = postgresClient({ url: probeUrl(), profile });
  open.push(client);
  return client;
};
let db: PostgresClient;

/** Rows past the size on disk, which the catalog's own count, as old as the last analyze, denies. */
const fill = async (): Promise<void> => {
  await db.execute(
    raw(
      `insert into ${TABLE} (id, email)
       select gen_random_uuid(), repeat('x', 900) || n || '@example.test' from generate_series(1, 10000) n`,
    ),
  );
  await db.execute(raw(`update pg_class set relpages = 0 where relname = '${TABLE}'`));
  const [size] = await db.query<{ readonly bytes: number }>(
    raw(`select pg_relation_size('${TABLE}')::int as bytes`),
  );
  expect(size?.bytes ?? 0).toBeGreaterThan(LARGE_TABLE_BYTES);
};

beforeEach(async () => {
  await admin(`drop database if exists ${PROBE_DB} with (force)`);
  await sweepProbeDatabases({ query: admin }, PROBE_DB);
  await admin(`create database ${PROBE_DB}`);
  db = connect();
  await applyLockedSchema(db);
  await db.execute(raw(`drop index ${INDEX}`));
  await fill();
}, TIMEOUT_MS);

afterEach(async () => {
  for (const client of open.splice(0)) await client.close();
}, TIMEOUT_MS);

afterAll(async () => {
  if (url !== undefined) await admin(`drop database if exists ${PROBE_DB} with (force)`);
}, TIMEOUT_MS);

const indexed = async (name = INDEX) =>
  (
    await db.query<{ readonly oid: number; readonly valid: boolean }>(
      raw(
        `select indexrelid::int as oid, indisvalid as valid from pg_index where indexrelid = to_regclass('${name}')`,
      ),
    )
  )[0];

const addUser = (n: number, externalId = `e${n}`) =>
  db.execute(
    raw(
      `insert into x_users (id, email, external_id) values (gen_random_uuid(), 'u${n}@example.test', '${externalId}')`,
    ),
  );

const applied = (client: PostgresClient, retries = 1): Promise<string> =>
  applyLockedSchema(client, { retries }).then(
    () => 'applied',
    (error: unknown) => String((error as { readonly code?: unknown }).code),
  );

/** An open write on the table, which a concurrent build waits for once its index is there, INVALID. */
async function heldApply(client: PostgresClient) {
  const writer = await connect().reserve();
  await writer.execute(raw('begin'));
  await writer.execute(raw(`lock table ${TABLE} in row exclusive mode`));
  const applying = applied(client);
  const deadline = performance.now() + 10_000;
  while ((await indexed()) === undefined) {
    expect(performance.now()).toBeLessThan(deadline);
    await Bun.sleep(20); // real-clock: a build inside Postgres, which no fake timer moves
  }
  return {
    applying,
    letGo: async () => {
      await writer.execute(raw('commit'));
      writer.release();
    },
  };
}

describeLive('live · an index of a large framework table', () => {
  test(
    'is built while the table is written to, however long it takes, and the role’s own bound is back after it',
    async () => {
      // Held past what this role may run a statement for. One connection, so what it is asked after
      // the build is asked where the build ran.
      const hurried = connect({ max: 1, statementTimeoutMs: 300 });
      const { applying, letGo } = await heldApply(hurried);
      expect(await indexed()).toMatchObject({ valid: false });
      await addUser(1);
      await Bun.sleep(600); // real-clock: the server's own statement_timeout, twice over
      await letGo();
      expect(await applying).toBe('applied');
      expect(await indexed()).toMatchObject({ valid: true });
      expect(await hurried.query(raw('show statement_timeout'))).toEqual([
        { statement_timeout: '300ms' },
      ]);
    },
    TIMEOUT_MS,
  );

  // Set by an operator for the app's sake. The build waits for older transactions by a lock, so it cut the
  // build off where a plain one had gone through, and the deploy with it.
  test(
    'a lock_timeout of the role or the database does not cut it off, and is back after it',
    async () => {
      await admin(`alter database ${PROBE_DB} set lock_timeout = '200ms'`);
      const bounded = connect({ max: 1 });
      expect(await bounded.query(raw('show lock_timeout'))).toEqual([{ lock_timeout: '200ms' }]);
      // Not on the table at all, as a dump that has not come to it yet.
      const dump = await connect().reserve();
      await dump.execute(raw('begin isolation level repeatable read read only'));
      await dump.execute(raw('select count(*) from x_jobs'));
      // No second try: one after the dump ends would pass whatever cut the first.
      const applying = applied(bounded, 0);
      const deadline = performance.now() + 10_000;
      while ((await indexed()) === undefined) {
        expect(performance.now()).toBeLessThan(deadline);
        await Bun.sleep(20); // real-clock: a build inside Postgres, which no fake timer moves
      }
      await Bun.sleep(600); // real-clock: the server's own lock_timeout, three times over
      expect(await indexed()).toMatchObject({ valid: false });
      await dump.execute(raw('commit'));
      dump.release();
      expect(await applying).toBe('applied');
      expect(await indexed()).toMatchObject({ valid: true });
      expect(await bounded.query(raw('show lock_timeout'))).toEqual([{ lock_timeout: '200ms' }]);
    },
    TIMEOUT_MS,
  );

  test(
    'a second migrate step waits for it, and neither is the other’s deadlock',
    async () => {
      // Something else to do, or the second step finds the one index in hand and needs no lock.
      await db.execute(raw('drop index x_failures_at_idx'));
      const { applying, letGo } = await heldApply(db);
      const first = await indexed();
      const second = applied(connect());
      await Bun.sleep(300); // real-clock: time for the second to ask for the lock the first holds
      await letGo();
      expect([await applying, await second]).toEqual(['applied', 'applied']);
      // The very index the first began: a build that lost a deadlock starts over with another.
      expect(await indexed()).toEqual({ oid: first?.oid ?? 0, valid: true });
      expect(await indexed('x_failures_at_idx')).toMatchObject({ valid: true });
    },
    TIMEOUT_MS,
  );

  test(
    'a build that was cut off is dropped by the next step and built again',
    async () => {
      const { applying, letGo } = await heldApply(db);
      const cut = await indexed();
      await admin(
        `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${PROBE_DB}' and query like 'create index concurrently%'`,
      );
      expect(await applying).not.toBe('applied');
      await letGo();
      expect(await indexed()).toEqual({ oid: cut?.oid ?? 0, valid: false });
      expect(await applied(db)).toBe('applied');
      expect(await indexed()).toMatchObject({ valid: true });
    },
    TIMEOUT_MS,
  );

  test(
    'a unique one the rows refuse leaves nothing behind that would refuse a write',
    async () => {
      expect(await applied(db)).toBe('applied');
      await db.execute(raw(`alter table ${TABLE} drop constraint ${UNIQUE}`));
      await addUser(1, 'same');
      await addUser(2, 'same');
      expect(await applied(db)).toBe('X_FRAMEWORK_SCHEMA_FAILED');
      expect(await indexed(UNIQUE)).toBeUndefined();
      await addUser(3, 'same');
      // The rows put right, the same command goes on.
      await db.execute(raw('update x_users set external_id = email'));
      expect(await applied(db)).toBe('applied');
      expect(await indexed(UNIQUE)).toMatchObject({ valid: true });
    },
    TIMEOUT_MS,
  );
});

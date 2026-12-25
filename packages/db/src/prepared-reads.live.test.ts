// A framed read in one flush, on Postgres as a role policies bind and through the handle an app
// uses. The values that end a literal go in bound, a refusal leaves no tenant behind, a migration
// under a warm connection is not seen, and the server never holds more connections than `max`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { DbStatementEvent } from '@ultimat3/core';
import { probeDatabaseName, subscribe } from '@ultimat3/core';
import { type BunSqlDriver, bunSqlFactory } from './bun-sql';
import { db, type PostgresClient, postgresClient, setDbClient } from './client';
import { trackPool } from './pool-gauge';
import { poolProfileFor } from './pool-profile';
import { preparedReads, WARM_READS_PER_CONNECTION } from './prepared-reads';
import { rowSecureClient } from './row-secure-client';
import { enableRowSecuritySql } from './row-security';
import { raw, type SqlFragment, sql } from './sql';
import { sqlState } from './sqlstate';
import { rowsOf } from './statement-funnel';
import { withTransaction } from './transaction';
import { setTransactionSettings } from './transaction-settings';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const DATABASE = probeDatabaseName('x_pread');
const ROLE = `${DATABASE}_app`;
/** The smallest pool that is split: two of the eight are kept for these reads. */
const MAX = 8;
const KEPT = 2;
const PLAIN = 'acme';
const HOSTILE = `a'b\\c;d"e --`;

const inDatabase = (role?: string): string => {
  const next = new URL(url ?? '');
  next.pathname = `/${DATABASE}`;
  if (role !== undefined) {
    next.username = role;
    next.password = role;
  }
  return next.toString();
};

let tenant: string | undefined;

/** Every statement `run` sent. */
async function sent<T>(run: () => Promise<T>): Promise<{ texts: readonly string[]; value: T }> {
  const seen: DbStatementEvent[] = [];
  const off = subscribe('db.statement', (event) => void seen.push(event.payload));
  try {
    const value = await run();
    return { texts: seen.map((one) => one.text.replace(/\s+/g, ' ').trim()), value };
  } finally {
    off();
  }
}

/** Reads until each connection kept for it has the text prepared. */
async function warm(read: SqlFragment): Promise<void> {
  const turns = WARM_READS_PER_CONNECTION * KEPT;
  for (let turn = 0; turn < turns; turn += 1) await db().query(read);
  for (let turn = 0; turn < 3; turn += 1) {
    await Promise.all(Array.from({ length: KEPT }, () => db().query(read)));
  }
}

describe.skipIf(!hasPostgres)('live · postgres · a framed read in one flush', () => {
  let server: PostgresClient;
  let admin: PostgresClient;
  let app: PostgresClient;

  beforeAll(async () => {
    server = postgresClient({ url: url ?? '', role: 'migrate', profile: { max: 1 } });
    await server.execute(raw(`drop database if exists ${DATABASE} with (force)`));
    await server.execute(raw(`drop role if exists ${ROLE}`));
    await server.execute(raw(`create database ${DATABASE}`));
    await server.execute(
      raw(`create role ${ROLE} login password '${ROLE}' nosuperuser nobypassrls`),
    );
    admin = postgresClient({ url: inDatabase(), role: 'migrate', profile: { max: 1 } });
    await admin.execute(raw('create table x_pread (id int primary key, org text, name text)'));
    for (const statement of enableRowSecuritySql('x_pread', 'org', 'text')) {
      await admin.execute(raw(statement));
    }
    await admin.execute(raw(`grant select on x_pread to ${ROLE}`));
    await admin.execute(
      sql`insert into x_pread values (1, ${PLAIN}, 'one'), (2, ${HOSTILE}, ${HOSTILE})`,
    );
    app = postgresClient({ url: inDatabase(ROLE), role: 'web', profile: { max: MAX } });
    expect(app.keepForFramedReads()).toBe(true);
    setDbClient(rowSecureClient(app));
    setTransactionSettings(() => (tenant === undefined ? undefined : { 'x.tenant': tenant }));
  });

  afterAll(async () => {
    setTransactionSettings(undefined);
    setDbClient(undefined);
    try {
      await app?.close();
      await admin?.close();
    } finally {
      await server.execute(raw(`drop database if exists ${DATABASE} with (force)`));
      await server.execute(raw(`drop role if exists ${ROLE}`));
      await server.close();
    }
  });

  test('a warm read is one statement, and the guard binds it', async () => {
    const read = sql`select id from x_pread order by id`;
    tenant = PLAIN;
    expect((await sent(() => db().query(read))).texts).toHaveLength(3);
    await warm(read);
    const own = await sent(() => db().query<{ id: number }>(read));
    expect(own.texts).toEqual(['select id from x_pread order by id']);
    expect(own.value).toEqual([{ id: 1 }]);
    tenant = 'nobody';
    expect(await db().query(read)).toEqual([]);
    expect(await db().one(read)).toBeNull();
  });

  test('a tenant and an argument with quotes, a backslash and a semicolon stay what they are', async () => {
    const read = (said: string) =>
      sql`select id, org, ${said}::text as said from x_pread where name = ${said}`;
    tenant = HOSTILE;
    await warm(read(HOSTILE));
    const { texts, value } = await sent(() => db().query(read(HOSTILE)));
    expect(texts).toHaveLength(1);
    expect(value).toEqual([{ id: 2, org: HOSTILE, said: HOSTILE }]);
    tenant = PLAIN;
    expect(await db().query(read(HOSTILE))).toEqual([]);
  });

  test('a read refused in the middle is that error, and the next tenant reads its own rows', async () => {
    const divided = (by: number) => sql`select id, 1 / ${by}::int as part from x_pread`;
    const read = sql`select id, current_setting('x.tenant') as tenant from x_pread`;
    tenant = PLAIN;
    await warm(divided(1));
    await warm(read);
    for (let turn = 0; turn < 6; turn += 1) {
      tenant = PLAIN;
      const { texts, value } = await sent(() =>
        db()
          .query(divided(0))
          .catch((error: unknown) => error),
      );
      expect(texts).toHaveLength(1);
      expect(sqlState(value)).toBe('22012');
      tenant = HOSTILE;
      expect(await db().query(read)).toEqual([{ id: 2, tenant: HOSTILE }]);
    }
  });

  test('a migration under a warm connection: every read answers, with the new column', async () => {
    const read = sql`select * from x_pread where id = ${1}`;
    tenant = PLAIN;
    await warm(read);
    await admin.execute(raw('alter table x_pread add column extra text'));
    let repeated = 0;
    for (let turn = 0; turn < 8; turn += 1) {
      const { texts, value } = await sent(() => db().query(read));
      expect(value).toEqual([{ id: 1, org: PLAIN, name: 'one', extra: null }]);
      // The refused flush, then today's three messages: once for each connection that had the plan.
      if (texts.length > 1) repeated += 1;
    }
    expect(repeated).toBeGreaterThan(0);
    expect(repeated).toBeLessThanOrEqual(KEPT);
  });

  test('each read is planned for its own values, however often it ran', async () => {
    const read = sql`select name from x_pread where id = ${1}`;
    const plans = sql`select generic_plans::int as generic, custom_plans::int as custom
      from pg_prepared_statements where statement = ${read.text}`;
    tenant = PLAIN;
    await warm(plans);
    // Past the five after which Postgres may keep one plan for every value.
    for (let turn = 0; turn < 40; turn += 1) await db().query(read);
    const rows = await db().query<{ generic: number; custom: number }>(plans);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.generic).toBe(0);
    expect(rows[0]?.custom).toBeGreaterThan(5);
  });

  test('every type a column may have answers the same as in three messages', async () => {
    const read = sql`select 1::int2 a, 2147483647::int4 b, 9223372036854775807::int8 c,
      1.5::float4 d, 0.1::float8 e, 12345678901234567890.123456789::numeric f, true g, 'v'::text h,
      '2026-01-02'::date i, '2026-01-02 03:04:05.678901'::timestamp j,
      '2026-01-02 03:04:05.678+02'::timestamptz k, '1 day 02:03:04'::interval l,
      '{"a":[1,null,"b"]}'::jsonb m, '\\xdeadbeef'::bytea n, array[1,2,null]::int4[] o,
      array['a','b,c','d"e',null]::text[] p, null::text q, 'infinity'::timestamptz r,
      array[1.5,2.5]::numeric[] s, array[true,false] t, '1.2.3.4'::inet u,
      ${new Date('2026-01-02T03:04:05.678Z')}::timestamptz v, ${7}::int w, ${null}::text x,
      ${new Uint8Array([222, 173])}::bytea y, ${true}::boolean z, ${9007199254740993n}::bigint aa`;
    tenant = PLAIN;
    const inThree = await sent(() => db().query(read));
    expect(inThree.texts).toHaveLength(3);
    await warm(read);
    const inOne = await sent(() => db().query(read));
    expect(inOne.texts).toHaveLength(1);
    expect(inOne.value).toEqual(inThree.value);
  });

  test('the server never holds more connections than max, and nobody waits for a kept one', async () => {
    const read = sql`select id, pg_sleep(0.02)::text as slept from x_pread`;
    tenant = PLAIN;
    await warm(read);
    let most = 0;
    const load = Promise.all([
      ...Array.from({ length: 60 }, () => db().query(read)),
      ...Array.from({ length: 20 }, () => withTransaction(() => db().query(read))),
    ]);
    let done = false;
    void load.finally(() => {
      done = true;
    });
    while (!done) {
      const row = await admin.one<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity where usename = ${ROLE}`,
      );
      most = Math.max(most, row?.n ?? 0);
    }
    expect((await load).every((rows) => rows.length === 1)).toBe(true);
    expect(most).toBeGreaterThan(MAX - KEPT);
    expect(most).toBeLessThanOrEqual(MAX);
  });

  test('a pool too small to split answers as before', async () => {
    const small = postgresClient({ url: inDatabase(ROLE), role: 'web', profile: { max: 2 } });
    try {
      expect(small.keepForFramedReads()).toBe(false);
      const handle = rowSecureClient(small);
      const read = sql`select id from x_pread`;
      tenant = PLAIN;
      const all = await Promise.all(Array.from({ length: 12 }, () => handle.query(read)));
      expect(all).toEqual(Array.from({ length: 12 }, () => [{ id: 1 }]));
    } finally {
      await small.close();
    }
  });

  test('the connection keeps no tenant, whether the read answered or not', async () => {
    let pool: BunSqlDriver | undefined;
    const reads = preparedReads({
      connections: 1,
      open: () => {
        pool = new (bunSqlFactory())(inDatabase(ROLE), { max: 1, prepare: true });
        return pool;
      },
      demand: trackPool(1),
      profile: poolProfileFor('web'),
      deadlineMs: 0,
    });
    /** The tenant and the transaction the one connection still has, and what it may read so. */
    const left = async () => {
      const rows = await pool?.unsafe(
        `select coalesce(current_setting('x.tenant', true), '') as tenant, now() = statement_timestamp() as fresh, (select count(*)::int from x_pread) as rows`,
      );
      return rowsOf<object>(rows)[0];
    };
    const nothing = { tenant: '', fresh: true, rows: 0 };
    const divided = (by: number) => sql`select id, 1 / ${by}::int as part from x_pread`;
    const ask = (by: number, settings: Readonly<Record<string, string>> = { 'x.tenant': PLAIN }) =>
      reads.readFramed<unknown>(settings, divided(by), async () => ['in three']);
    try {
      for (let turn = 0; turn < WARM_READS_PER_CONNECTION; turn += 1) await ask(1);
      expect(await ask(1)).toEqual([{ id: 1, part: 1 }]);
      expect(await left()).toEqual(nothing);
      expect(sqlState(await ask(0).catch((error: unknown) => error))).toBe('22012');
      expect(await left()).toEqual(nothing);
      // The settings themselves refused: their error, and never the rows of a read without them.
      const refused = await ask(1, { 'not a setting': PLAIN }).catch((error: unknown) => error);
      expect(sqlState(refused)).toBe('42704');
      expect(await left()).toEqual(nothing);
    } finally {
      await reads.close();
    }
  });
});

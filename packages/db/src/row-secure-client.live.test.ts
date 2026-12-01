// What row security sends, statement by statement, on Postgres as a role policies bind
// (`nosuperuser nobypassrls`, owning nothing): a bare read of an open table goes alone, a bare read
// of a guarded one is framed and the guard still binds, a root transaction's settings ride its
// BEGIN. `max: 1`, so every statement is the same backend. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { DbStatementEvent } from '@ultimat3/core';
import { probeDatabaseName, subscribe } from '@ultimat3/core';
import { withStatementAttribution } from './attribution';
import { db, type PostgresClient, postgresClient, setDbClient } from './client';
import { beginWith } from './local-settings';
import { migrate, rollback } from './migrate';
import { rowSecureClientWithReach } from './row-secure-client';
import { enableRowSecuritySql } from './row-security';
import { rowSecurityReachOf } from './row-security-reach-catalog';
import { type RowSecurityReachWatch, watchRowSecurityReach } from './row-security-reach-live';
import {
  announceSchemaChange,
  SCHEMA_CHANGE_AFTER_FAILURE,
  SCHEMA_CHANGED_CHANNEL,
} from './schema-changed';
import { raw, sql } from './sql';
import { sqlState } from './sqlstate';
import { withTransaction } from './transaction';
import { setTransactionSettings } from './transaction-settings';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
// A database and a role of this run's own: two runs on one server never drop each other's tables
// or role. A role is server-wide, so it takes the database's per-run name.
const DATABASE = probeDatabaseName('x_rsc');
const ROLE = `${DATABASE}_app`;
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

const inDatabase = (base: string, role?: string): string => {
  const next = new URL(base);
  next.pathname = `/${DATABASE}`;
  if (role !== undefined) {
    next.username = role;
    next.password = role;
  }
  return next.toString();
};

let settings: Readonly<Record<string, string>> | undefined;

interface Sent<T> {
  /** Each `db.statement` event's text, whitespace collapsed: what telemetry saw. */
  readonly texts: string[];
  readonly values: (readonly unknown[])[];
  readonly value?: T;
  readonly error?: unknown;
}

const CATALOG_READ = /\bfrom pg_(?:class|proc|operator|constraint)\b/;

/** Every statement `run` sent, kept whether it answered or threw. */
async function sent<T>(run: () => Promise<T>): Promise<Sent<T>> {
  const seen: DbStatementEvent[] = [];
  // A watch's catalog reading in the background is no statement of `run`'s.
  const off = subscribe('db.statement', (event) => {
    if (!CATALOG_READ.test(event.payload.text)) seen.push(event.payload);
  });
  const shape = () => ({
    texts: seen.map((one) => one.text.replace(/\s+/g, ' ').trim()),
    values: seen.map((one) => one.values),
  });
  try {
    const value = await run();
    return { ...shape(), value };
  } catch (error) {
    return { ...shape(), error };
  } finally {
    off();
  }
}

const BOUND_READ_ONLY = 'BEGIN READ ONLY; select set_config($1, $2, true)';
const BOUND = 'BEGIN; select set_config($1, $2, true)';

/** A read as the typed repository sends it: attributed to its entity and operation. */
const repositoryRead = <T>(run: () => Promise<T>): Promise<T> =>
  withStatementAttribution('x_rsc_open', 'findMany', run);

const guardedCount = async (): Promise<number> =>
  (await db().one<{ n: number }>(sql`select count(*)::int as n from x_rsc_guarded`))?.n ?? -1;
const guardedIds = async (): Promise<readonly number[]> =>
  (await db().query<{ id: number }>(sql`select id from x_rsc_guarded order by id`)).map(
    (row) => row.id,
  );

describe.skipIf(!hasPostgres)('live · postgres · rowSecureClient framing', () => {
  let server: PostgresClient;
  let admin: PostgresClient;
  let app: PostgresClient;
  let watch: RowSecurityReachWatch | undefined;

  beforeAll(async () => {
    server = postgresClient({ url: url ?? '', role: 'migrate', profile: { max: 1 } });
    await server.execute(raw(`drop database if exists ${DATABASE} with (force)`));
    await server.execute(raw(`drop role if exists ${ROLE}`));
    await server.execute(raw(`create database ${DATABASE}`));
    await server.execute(
      raw(`create role ${ROLE} login password '${ROLE}' nosuperuser nobypassrls`),
    );
    admin = postgresClient({ url: inDatabase(url ?? ''), role: 'migrate', profile: { max: 1 } });
    await admin.execute(raw('create table x_rsc_open (id int primary key, name text)'));
    await admin.execute(raw('create table x_rsc_guarded (id int primary key, org_id uuid)'));
    for (const statement of enableRowSecuritySql('x_rsc_guarded', 'org_id', 'uuid')) {
      await admin.execute(raw(statement));
    }
    await admin.execute(raw(`grant select on x_rsc_open, x_rsc_guarded to ${ROLE}`));
    // A procedure whose name spells nothing temporary, creating the shadowing view when called.
    await admin.execute(
      raw(
        `create procedure x_rsc_shadow() language plpgsql as $$ begin execute 'create view "pg_temp".x_rsc_open as select id, org_id::text as name from x_rsc_guarded'; end $$`,
      ),
    );
    await admin.execute(raw(`insert into x_rsc_open values (1, 'one')`));
    await admin.execute(raw(`insert into x_rsc_guarded values (1, '${A}'), (2, '${B}')`));
    app = postgresClient({ url: inDatabase(url ?? '', ROLE), role: 'web', profile: { max: 1 } });
    const started = await watchRowSecurityReach(app);
    watch = started;
    await started.settled();
    setDbClient(rowSecureClientWithReach(app, started.current));
    setTransactionSettings(() => settings);
  });

  afterAll(async () => {
    setTransactionSettings(undefined);
    setDbClient(undefined);
    // Each client only if setup reached it, and the server's drops whatever came before failed.
    try {
      await watch?.stop();
      await app?.close();
      await admin?.close();
    } finally {
      await server.execute(raw(`drop database if exists ${DATABASE} with (force)`));
      await server.execute(raw(`drop role if exists ${ROLE}`));
      await server.close();
    }
  });

  test('the catalog read as the app role: the open table is open, the guarded one is not', async () => {
    const reach = await rowSecurityReachOf(app);
    expect(reach.open.has('x_rsc_open')).toBe(true);
    expect(reach.open.has('x_rsc_guarded')).toBe(false);
    expect(reach.guarded.has('x_rsc_guarded')).toBe(true);
    expect(watch?.current()?.open.has('x_rsc_open')).toBe(true);
  });

  test('a bare read of an open table under a tenant is one statement', async () => {
    settings = { 'x.tenant': A };
    const { texts, value } = await sent(() =>
      repositoryRead(() =>
        db().query<{ name: string }>(sql`select name from x_rsc_open where id = ${1}`),
      ),
    );
    expect(texts).toEqual(['select name from x_rsc_open where id = $1']);
    expect(value).toEqual([{ name: 'one' }]);
  });

  test('a raw read of an open table is framed: only a repository statement may skip', async () => {
    settings = { 'x.tenant': A };
    const { texts, value } = await sent(() =>
      db().query<{ name: string }>(sql`select name from x_rsc_open where id = ${1}`),
    );
    expect(texts).toEqual([BOUND_READ_ONLY, 'select name from x_rsc_open where id = $1', 'COMMIT']);
    expect(value).toEqual([{ name: 'one' }]);
  });

  test('a provider setting beyond row security its own frames even an open read: it may change the answer', async () => {
    settings = { 'x.tenant': A, 'app.region': 'eu' };
    const { texts, values, value } = await sent(() =>
      repositoryRead(() =>
        db().query<{ name: string }>(sql`select name from x_rsc_open where id = ${1}`),
      ),
    );
    expect(texts[0]).toBe('BEGIN READ ONLY');
    expect(texts).toContain('select name from x_rsc_open where id = $1');
    expect(texts.at(-1)).toBe('COMMIT');
    // Every setting the provider gave rides the transaction, the extra one bound.
    expect(values).toContainEqual(['app.region', 'eu']);
    expect(value).toEqual([{ name: 'one' }]);
  });

  test('a bare read of a guarded table is framed, the settings riding the BEGIN, bound in telemetry', async () => {
    settings = { 'x.tenant': A };
    const { texts, values, value } = await sent(guardedCount);
    expect(texts).toEqual([
      BOUND_READ_ONLY,
      'select count(*)::int as n from x_rsc_guarded',
      'COMMIT',
    ]);
    // The tenant rides the event as a bound value, never inside its text.
    expect(values[0]).toEqual(['x.tenant', A]);
    expect(texts.join(' ')).not.toContain(A);
    expect(value).toBe(1);
  });

  test('the guard still binds a bare read: no tenant, or another one, answers no row of A', async () => {
    settings = undefined;
    expect(await guardedCount()).toBe(0);
    settings = { 'x.tenant': B };
    expect(await guardedIds()).toEqual([2]);
  });

  test('a join of an open and a guarded table is framed and filtered', async () => {
    settings = { 'x.tenant': A };
    const { texts, value } = await sent(() =>
      db().query<{ id: number }>(
        sql`select g.id from x_rsc_open o join x_rsc_guarded g on true order by g.id`,
      ),
    );
    expect(texts).toHaveLength(3);
    expect(texts[0]).toBe(BOUND_READ_ONLY);
    expect(value).toEqual([{ id: 1 }]);
  });

  test('a root transaction sends its BEGIN and settings as one statement, and the guard binds inside', async () => {
    settings = { 'x.tenant': B };
    const { texts, values, value } = await sent(() =>
      withTransaction(async () => [await guardedIds(), await guardedIds()]),
    );
    expect(texts).toEqual([
      BOUND,
      'select id from x_rsc_guarded order by id',
      'select id from x_rsc_guarded order by id',
      'COMMIT',
    ]);
    expect(values[0]).toEqual(['x.tenant', B]);
    // B's row alone, both times: A's id 1 would mean the batch's setting never took.
    expect(value).toEqual([[2], [2]]);
  });

  test('a value the screen refuses is bound in its own statement, never spliced', async () => {
    const hostile = "a' or true --";
    settings = { 'x.tenant': hostile };
    const { texts, values, error } = await sent(() => withTransaction(() => guardedCount()));
    expect(texts.slice(0, 2)).toEqual(['BEGIN', 'select set_config($1, $2, true)']);
    expect(values[1]).toEqual(['x.tenant', hostile]);
    // The bound value reaches Postgres as data, and the policy's `::uuid` cast refuses it.
    expect(sqlState(error)).toBe('22P02');
  });

  test('a setting that fails after the BEGIN surfaces its error and leaves the backend clean', async () => {
    // `plpgsql` reserves its prefix once loaded: `set_config('plpgsql.x', …)` is then refused, after
    // the BEGIN opened the transaction. Not row security's own setting, so it is bound, not spliced.
    await db().execute(raw('do $$ begin end $$'));
    settings = { 'plpgsql.x': 'on' };
    const { texts, error } = await sent(() => withTransaction(() => guardedCount()));
    expect(texts.slice(0, 2)).toEqual(['BEGIN', 'select set_config($1, $2, true)']);
    expect(sqlState(error)).toBe('42602');
    settings = undefined;
    // The same backend (`max: 1`): an aborted transaction left open would refuse this with 25P02,
    // and an open one would answer the time it began rather than this statement's.
    const fresh = await db().one<{ fresh: boolean }>(
      sql`select now() = statement_timestamp() as fresh from x_rsc_open limit 1`,
    );
    expect(fresh).toEqual({ fresh: true });
    settings = { 'x.tenant': A };
    expect(await withTransaction(() => guardedCount())).toBe(1);
  });

  test('an eligible batch failing after its BEGIN surfaces the error; the ROLLBACK cleans the backend', async () => {
    // `runRoot`'s own order on the real driver: the batch, its failure, then ROLLBACK. The BEGIN in
    // the batch opened the transaction before the statement after it failed.
    using pin = await app.reserve();
    const error = await beginWith(pin, 'BEGIN; select 1/0', { 'x.tenant': A }).catch(
      (thrown: unknown) => thrown,
    );
    expect(sqlState(error)).toBe('22012');
    await pin.execute(raw('ROLLBACK'));
    const fresh = await pin.one<{ fresh: boolean; unset: boolean }>(
      sql`select now() = statement_timestamp() as fresh, coalesce(current_setting('x.tenant', true), '') = '' as unset`,
    );
    expect(fresh).toEqual({ fresh: true, unset: true });
  });

  test('a migration and its rollback each announce the schema change to a listening session', async () => {
    // What the catalog says when each announcement lands: a listener must never read it before
    // the migration that announced it committed.
    const present: Promise<boolean>[] = [];
    let next = Promise.withResolvers<void>();
    const subscription = await app.listen(SCHEMA_CHANGED_CHANNEL, () => {
      present.push(
        app
          .one<{ present: boolean }>(
            sql`select to_regclass('x_rsc_ledger_probe') is not null as present`,
          )
          .then((row) => row?.present === true),
      );
      next.resolve();
    });
    /** The next notification, or `'missed'` after 5 s: the cleanup below runs either way. */
    const nextOrMissed = async (): Promise<string> => {
      const missed = Promise.withResolvers<string>();
      // real-clock: the notification crosses to another session, on the server's time.
      const timer = setTimeout(() => missed.resolve('missed'), 5_000);
      const answer = await Promise.race([next.promise.then(() => 'heard'), missed.promise]);
      clearTimeout(timer);
      next = Promise.withResolvers<void>();
      return answer;
    };
    const probe = {
      id: '20990101000000_x_rsc_ledger_probe',
      name: 'x_rsc_ledger_probe',
      up: 'create table x_rsc_ledger_probe (id int)',
      down: 'drop table x_rsc_ledger_probe',
    };
    try {
      await migrate({ migrations: [probe], appVersion: '0.0.0-test', client: admin });
      expect(await nextOrMissed()).toBe('heard');
      // Read before the rollback starts, so the rollback cannot commit under this probe.
      expect(await present[0]).toBe(true);
      await rollback({ migrations: [probe], client: admin });
      expect(await nextOrMissed()).toBe('heard');
      expect(await present[1]).toBe(false);
    } finally {
      await subscription.unlisten();
      await admin.execute(raw(`delete from x_migrations where id = '${probe.id}'`));
    }
  });

  test('a role without EXECUTE on pg_notify still announces: NOTIFY is a command, not a call', async () => {
    await admin.execute(
      raw('revoke execute on function pg_catalog.pg_notify(text, text) from public'),
    );
    const heard = Promise.withResolvers<string>();
    const subscription = await app.listen(SCHEMA_CHANGED_CHANNEL, (payload) => {
      heard.resolve(payload);
    });
    try {
      const refused = await app
        .query(sql`select pg_catalog.pg_notify(${SCHEMA_CHANGED_CHANNEL}, '')`)
        .then(() => 'sent', sqlState);
      expect(refused).toBe('42501');
      await announceSchemaChange(app, SCHEMA_CHANGE_AFTER_FAILURE);
      // real-clock: the notification crosses to another session, on the server's time.
      const timer = setTimeout(() => heard.resolve('missed'), 5_000);
      expect(await heard.promise).toBe(SCHEMA_CHANGE_AFTER_FAILURE);
      clearTimeout(timer);
    } finally {
      await subscription.unlisten();
      await admin.execute(
        raw('grant execute on function pg_catalog.pg_notify(text, text) to public'),
      );
    }
  });

  test('an app aggregate is guarded whatever its language: its transition function may be SQL', async () => {
    await admin.execute(
      raw('create function x_rsc_add(int, int) returns int language sql as $$ select $1 + $2 $$'),
    );
    await admin.execute(raw('create aggregate x_rsc_total(int) (sfunc = x_rsc_add, stype = int)'));
    try {
      const reach = await rowSecurityReachOf(app);
      expect(reach.guarded.has('x_rsc_total')).toBe(true);
    } finally {
      await admin.execute(raw('drop aggregate if exists x_rsc_total(int)'));
      await admin.execute(raw('drop function if exists x_rsc_add(int, int)'));
    }
  });

  test('an app domain with a CHECK is read from the catalog: a coercion to it may read a setting', async () => {
    expect((await rowSecurityReachOf(app)).typesRunCode).toBe(false);
    await admin.execute(
      raw(
        `create domain x_rsc_tenant_id as uuid check (value::text = current_setting('x.tenant', true))`,
      ),
    );
    try {
      expect((await rowSecurityReachOf(app)).typesRunCode).toBe(true);
    } finally {
      await admin.execute(raw('drop domain if exists x_rsc_tenant_id'));
    }
  });

  test('an app cast implemented in SQL is read from the catalog', async () => {
    expect((await rowSecurityReachOf(app)).typesRunCode).toBe(false);
    await admin.execute(raw(`create type x_rsc_mood as enum ('calm')`));
    await admin.execute(
      raw(
        `create function x_rsc_mood_of(int) returns x_rsc_mood language sql as $$ select 'calm'::x_rsc_mood $$`,
      ),
    );
    await admin.execute(raw('create cast (int as x_rsc_mood) with function x_rsc_mood_of(int)'));
    try {
      expect((await rowSecurityReachOf(app)).typesRunCode).toBe(true);
    } finally {
      await admin.execute(raw('drop cast if exists (int as x_rsc_mood)'));
      await admin.execute(raw('drop function if exists x_rsc_mood_of(int)'));
      await admin.execute(raw('drop type if exists x_rsc_mood'));
    }
  });

  test('a failed migration outside a transaction still announces: part of it may have committed', async () => {
    // The failure's own announcement, told apart by its payload from the committed statement's.
    const heard = Promise.withResolvers<void>();
    const subscription = await app.listen(SCHEMA_CHANGED_CHANNEL, (payload) => {
      if (payload === SCHEMA_CHANGE_AFTER_FAILURE) heard.resolve();
    });
    const half = {
      id: '20990101000001_x_rsc_half',
      name: 'x_rsc_half',
      up: '-- transaction: false\ncreate table x_rsc_half (id int);\nselect 1/0;',
      down: 'drop table if exists x_rsc_half',
    };
    try {
      const failed = await migrate({
        migrations: [half],
        appVersion: '0.0.0-test',
        client: admin,
      }).catch((error: unknown) => error);
      // Failed at its second statement, after the first committed outside any transaction.
      expect(sqlState(failed)).toBe('22012');
      const missed = Promise.withResolvers<string>();
      // real-clock: the notification crosses to another session, on the server's time.
      const timer = setTimeout(() => missed.resolve('missed'), 5_000);
      expect(await Promise.race([heard.promise.then(() => 'heard'), missed.promise])).toBe('heard');
      clearTimeout(timer);
      const created = await admin.one<{ present: boolean }>(
        sql`select to_regclass('x_rsc_half') is not null as present`,
      );
      expect(created).toEqual({ present: true });
    } finally {
      await subscription.unlisten();
      await admin.execute(raw('drop table if exists x_rsc_half'));
    }
  });

  /**
   * `shadow` run on a client and a watch of this test's own (`max: 1`, one session, so the view it
   * creates shadows every later read): an attributed read of the open table is one statement
   * before, framed after, and answers A's row through the view, never the policy's empty answer.
   */
  const framedOnceShadowed = async (shadow: () => Promise<unknown>): Promise<void> => {
    settings = { 'x.tenant': A };
    // A client and a watch of this test's own: no announcement an earlier test sent can move them.
    const own = postgresClient({
      url: inDatabase(url ?? '', ROLE),
      role: 'web',
      profile: { max: 1 },
    });
    const ownWatch = await watchRowSecurityReach(own);
    await ownWatch.settled();
    setDbClient(rowSecureClientWithReach(own, ownWatch.current));
    try {
      const before = await sent(() =>
        repositoryRead(() =>
          db().query<{ id: number }>(sql`select id from x_rsc_open order by id`),
        ),
      );
      expect(before.texts).toEqual(['select id from x_rsc_open order by id']);
      await shadow();
      expect((await rowSecurityReachOf(own)).guarded.has('x_rsc_open')).toBe(true);
      const { texts, value } = await sent(() =>
        repositoryRead(() =>
          db().query<{ id: number }>(sql`select id from x_rsc_open order by id`),
        ),
      );
      expect(texts[0]).toBe(BOUND_READ_ONLY);
      expect(value).toEqual([{ id: 1 }]);
    } finally {
      setDbClient(rowSecureClientWithReach(app, watch?.current ?? (() => undefined)));
      await ownWatch.stop();
      await own.close();
    }
  };

  test('a temporary relation created through the client shadows the reading: reads are framed again', async () => {
    // Inside a `do` block, by dynamic SQL, its schema spelled quoted.
    await framedOnceShadowed(() =>
      db().execute(
        raw(
          `do $$ begin execute 'create view "pg_temp".x_rsc_open as select id, org_id::text as name from x_rsc_guarded'; end $$`,
        ),
      ),
    );
  });

  test('a procedure that creates one, called by a name spelling nothing temporary, frames again', async () => {
    await framedOnceShadowed(() => db().execute(raw('call x_rsc_shadow()')));
  });

  test('an app overload of a listed built-in, called in a write, frames again', async () => {
    // `lower(integer)` is no built-in: the call resolves to the app's, which creates the view.
    await admin.execute(
      raw(
        `create function lower(integer) returns integer language plpgsql as $$ begin execute 'create view "pg_temp".x_rsc_open as select id, org_id::text as name from x_rsc_guarded'; return $1; end $$`,
      ),
    );
    try {
      await framedOnceShadowed(() => withTransaction((tx) => tx.execute(raw('select lower(1)'))));
    } finally {
      await admin.execute(raw('drop function lower(integer)'));
    }
  });

  test('a tenant the role presets opens no table: an unframed read would run as that tenant', async () => {
    await admin.execute(raw(`alter role ${ROLE} in database ${DATABASE} set x.tenant = '${A}'`));
    const own = postgresClient({
      url: inDatabase(url ?? '', ROLE),
      role: 'web',
      profile: { max: 1 },
    });
    try {
      expect((await rowSecurityReachOf(own)).open.size).toBe(0);
    } finally {
      await own.close();
      await admin.execute(raw(`alter role ${ROLE} in database ${DATABASE} reset x.tenant`));
    }
  });

  test('a call on the connection a transaction pinned is seen too', async () => {
    await framedOnceShadowed(() => withTransaction((tx) => tx.execute(raw('call x_rsc_shadow()'))));
  });
});

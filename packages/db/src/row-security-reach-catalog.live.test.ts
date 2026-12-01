// What the catalog reading (`rowSecurityReachOf`) reads on Postgres, as a role policies bind: an
// app aggregate, a domain with a CHECK, a cast in SQL, and a tenant the role presets each keep a
// bare statement framed. What the client then sends is row-secure-client.live.test.ts's.
// Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import { type PostgresClient, postgresClient } from './client';
import { enableRowSecuritySql } from './row-security';
import { rowSecurityReachOf } from './row-security-reach-catalog';
import { raw } from './sql';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
// A database and a role of this run's own, the role named after the database: roles are server-wide.
const DATABASE = probeDatabaseName('x_rrc');
const ROLE = `${DATABASE}_app`;
const A = '00000000-0000-4000-8000-00000000000a';

const inDatabase = (base: string, role?: string): string => {
  const next = new URL(base);
  next.pathname = `/${DATABASE}`;
  if (role !== undefined) {
    next.username = role;
    next.password = role;
  }
  return next.toString();
};

describe.skipIf(!hasPostgres)('live · postgres · the row security catalog reading', () => {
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
    admin = postgresClient({ url: inDatabase(url ?? ''), role: 'migrate', profile: { max: 1 } });
    await admin.execute(raw('create table x_rsc_open (id int primary key, name text)'));
    await admin.execute(raw('create table x_rsc_guarded (id int primary key, org_id uuid)'));
    for (const statement of enableRowSecuritySql('x_rsc_guarded', 'org_id', 'uuid')) {
      await admin.execute(raw(statement));
    }
    await admin.execute(raw(`grant select on x_rsc_open, x_rsc_guarded to ${ROLE}`));
    app = postgresClient({ url: inDatabase(url ?? '', ROLE), role: 'web', profile: { max: 1 } });
  });

  afterAll(async () => {
    try {
      await app?.close();
      await admin?.close();
    } finally {
      await server.execute(raw(`drop database if exists ${DATABASE} with (force)`));
      await server.execute(raw(`drop role if exists ${ROLE}`));
      await server.close();
    }
  });

  test('the open table is open, the guarded one is not', async () => {
    const reach = await rowSecurityReachOf(app);
    expect(reach.open.has('x_rsc_open')).toBe(true);
    expect(reach.guarded.has('x_rsc_guarded')).toBe(true);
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
});

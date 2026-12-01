// What a repository read sends with row security armed, connected as a role the policy applies
// to: a read of a table without row security is its one statement, a read of a policied table is
// framed in the BEGIN that sets the tenant. The framing decision itself is
// `@ultimat3/db`'s row-secure-client.live.test.ts; this file proves the generator's output skips.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { subscribe } from '@ultimat3/core';
import {
  enableRowSecuritySql,
  type PostgresClient,
  postgresClient,
  raw,
  rowSecureClientWithReach,
  rowSecurityReachOf,
  setDbClient,
  setTransactionSettings,
} from '@ultimat3/db';
import { integer, text, uuid } from './columns';
import { entity } from './entity';
import { postgresRepo } from './pg-driver';
import { clearRegistry } from './registry';

const adminUrl = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof adminUrl === 'string' && adminUrl.length > 0;

const OPEN = 'pg_rsf_plans';
const GUARDED = 'pg_rsf_notes';
const ROLE = 'x_rsf_app';
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

const plans = entity(OPEN, { columns: { id: integer().primaryKey(), label: text() } });
const notes = entity(GUARDED, {
  columns: { id: integer().primaryKey(), orgId: uuid(), label: text() },
});

const asRole = (base: string): string => {
  const next = new URL(base);
  next.username = ROLE;
  next.password = ROLE;
  return next.toString();
};

/** Every statement `work` sent, in order, as Postgres saw its text. */
const sent = async <T>(work: () => Promise<T>): Promise<{ texts: string[]; value: T }> => {
  const texts: string[] = [];
  const off = subscribe('db.statement', ({ payload }) => {
    texts.push(payload.text);
  });
  try {
    return { texts, value: await work() };
  } finally {
    off();
  }
};

afterAll(() => {
  clearRegistry();
});

describe.skipIf(!hasPostgres)('live · postgres · repository reads under row security', () => {
  let admin: PostgresClient;
  let app: PostgresClient;

  beforeAll(async () => {
    admin = postgresClient({ url: adminUrl ?? '', role: 'migrate', profile: { max: 1 } });
    await admin.execute(raw(`drop table if exists "${OPEN}", "${GUARDED}"`));
    await admin.execute(raw(`drop role if exists ${ROLE}`));
    await admin.execute(
      raw(`create role ${ROLE} login password '${ROLE}' nosuperuser nobypassrls`),
    );
    await admin.execute(
      raw(`create table "${OPEN}" (id integer primary key, label text not null)`),
    );
    await admin.execute(
      raw(
        `create table "${GUARDED}" (id integer primary key, org_id uuid not null, label text not null)`,
      ),
    );
    for (const statement of enableRowSecuritySql(GUARDED, 'org_id', 'uuid')) {
      await admin.execute(raw(statement));
    }
    await admin.execute(raw(`insert into "${OPEN}" values (1, 'team')`));
    await admin.execute(raw(`insert into "${GUARDED}" values (1, '${A}', 'a'), (2, '${B}', 'b')`));
    await admin.execute(raw(`grant select on "${OPEN}", "${GUARDED}" to ${ROLE}`));
    app = postgresClient({ url: asRole(adminUrl ?? ''), role: 'web', profile: { max: 2 } });
    const reach = await rowSecurityReachOf(app);
    setDbClient(rowSecureClientWithReach(app, () => reach));
    setTransactionSettings(() => ({ 'x.tenant': A }));
  });

  afterAll(async () => {
    setTransactionSettings(undefined);
    setDbClient(undefined);
    await app.close();
    await admin.execute(raw(`drop table if exists "${OPEN}", "${GUARDED}"`));
    await admin.execute(raw(`drop role if exists ${ROLE}`));
    await admin.close();
  });

  test('findMany on a table without row security sends its one statement', async () => {
    const { texts, value } = await sent(() => postgresRepo(plans).findMany({}));
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(`from "${OPEN}"`);
    expect(value.rows.map((row) => row.label)).toEqual(['team']);
  });

  test('findMany on a policied table is framed, and the policy answers the tenant only', async () => {
    const own = await sent(() => postgresRepo(notes).findMany({ orgId: A }));
    expect(own.texts).toHaveLength(3);
    expect(own.texts[0]).toBe('BEGIN READ ONLY; select set_config($1, $2, true)');
    expect(own.texts[1]).toContain(`from "${GUARDED}"`);
    expect(own.texts[2]).toBe('COMMIT');
    expect(own.value.rows.map((row) => row.label)).toEqual(['a']);
    // Another org named in the predicate, the tenant still A: the policy, not the predicate, empties it.
    const other = await sent(() => postgresRepo(notes).findMany({ orgId: B }));
    expect(other.texts).toHaveLength(3);
    expect(other.value.rows).toEqual([]);
  });
});

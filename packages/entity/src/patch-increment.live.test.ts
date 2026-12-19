// The atomic counter patch on a real server: the cases the memory driver runs
// (`patch-increment-fixture.ts`) — where the concurrent increments race on separate backends — and
// the same write framed under row security, connected as a role the policy applies to. Skips
// unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { subscribe } from '@ultimat3/core';
import {
  enableRowSecuritySql,
  generateMigration,
  type PostgresClient,
  postgresClient,
  raw,
  rowSecureClientWithReach,
  rowSecurityReachOf,
  setDbClient,
  setTransactionSettings,
  statementsOf,
} from '@ultimat3/db';
import { database } from './database';
import { increment } from './patch-increment';
import {
  asOrg,
  type CountedDb,
  counted,
  incrementCases,
  lockedCounted,
  ORG_A,
  ORG_B,
} from './patch-increment-fixture';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';

const adminUrl = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof adminUrl === 'string' && adminUrl.length > 0;
const TABLES = 'patch_increment_hooks, patch_increment_locked';
const DROP = raw(`drop table if exists ${TABLES} cascade`);
const ROLE = 'x_increment_app';

afterAll(() => {
  clearRegistry();
});

describe.skipIf(!hasPostgres)('live · postgres · increment()', () => {
  let client: PostgresClient;
  const db = (): CountedDb =>
    database({ hooks: counted, locked: lockedCounted }, { driver: postgresDriver() });

  beforeAll(async () => {
    // Several connections, so the concurrent case races on separate backends.
    client = postgresClient({ url: adminUrl as string, profile: { max: 8 } });
    setDbClient(client);
    await client.execute(DROP);
    const { up } = generateMigration({
      entities: [counted.$describe(), lockedCounted.$describe()],
      name: 'increment',
    });
    for (const statement of statementsOf(up)) await client.execute(raw(statement));
  });

  afterAll(async () => {
    await client.execute(DROP);
    setDbClient(undefined);
    await client.close();
  });

  incrementCases(db, 1000);

  describe('under row security', () => {
    let app: PostgresClient;
    const texts: string[] = [];

    beforeAll(async () => {
      for (const statement of enableRowSecuritySql('patch_increment_hooks', 'org_id', 'uuid')) {
        await client.execute(raw(statement));
      }
      await client.execute(raw(`drop role if exists ${ROLE}`));
      await client.execute(
        raw(`create role ${ROLE} login password '${ROLE}' nosuperuser nobypassrls`),
      );
      await client.execute(raw(`grant select, insert, update on patch_increment_hooks to ${ROLE}`));
      const url = new URL(adminUrl as string);
      url.username = ROLE;
      url.password = ROLE;
      app = postgresClient({ url: url.toString(), role: 'web', profile: { max: 2 } });
      const reach = await rowSecurityReachOf(app);
      setDbClient(rowSecureClientWithReach(app, () => reach));
    });

    afterAll(async () => {
      setTransactionSettings(undefined);
      setDbClient(client);
      await app.close();
      await client.execute(raw(`drop owned by ${ROLE}`));
      await client.execute(raw(`drop role if exists ${ROLE}`));
    });

    test('the increment is framed in the tenant BEGIN, and the policy admits the moved row', async () => {
      const mine = '00000000-0000-7000-8000-000000009001';
      const theirs = '00000000-0000-7000-8000-000000009002';
      await client.execute(
        raw(
          `insert into patch_increment_hooks (id, org_id, label, state, failures) values ('${mine}', '${ORG_A}', 'rls', 'active', 1), ('${theirs}', '${ORG_B}', 'rls', 'active', 1)`,
        ),
      );
      setTransactionSettings(() => ({ 'x.tenant': ORG_A }));
      const off = subscribe('db.statement', ({ payload }) => {
        texts.push(payload.text);
      });
      try {
        const rows = await asOrg(ORG_A, () =>
          db().hooks.updateWhereReturning({ label: 'rls' }, { failures: increment(2) }),
        );
        expect(rows.map((row) => row.failures)).toEqual([3]);
      } finally {
        off();
      }
      expect(texts.some((text) => text.startsWith('BEGIN') && text.includes('set_config'))).toBe(
        true,
      );
      expect(texts.some((text) => /"failures" = "failures" \+ \$\d+/.test(text))).toBe(true);
      const after = await client.query<{ failures: number }>(
        raw(
          `select failures from patch_increment_hooks where id in ('${mine}', '${theirs}') order by id`,
        ),
      );
      expect(after.map((row) => row.failures)).toEqual([3, 1]);
    });
  });
});

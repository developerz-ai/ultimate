// The generated tenant policy against every way we know to get another tenant's row past it, on
// Postgres, served as `x_app`; two sessions where one is not enough; and how a table whose policy
// an older release wrote gets today's. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import { type PostgresClient, postgresClient } from './client';
import { diffSchema } from './drift';
import type { EntityDescriptionLike } from './entity-shape';
import { generateMigration } from './generate';
import { introspectSchema, type SchemaDescription } from './introspect';
import { LEDGER_TABLE, migrate } from './migrate';
import {
  attempt,
  ESCAPES,
  type EscapeSession,
  escapeSchema,
  MINE,
  OTHER,
  TABLE,
} from './row-security-escape-fixture';
import { APP_ROLE, assumeRole } from './row-security-roles';
import { ensureRolesOnServer } from './row-security-roles-fixture';
import { tenantPoliciesIn } from './row-security-written';
import { raw } from './sql';
import { statementsOf } from './statement-split';
import { withTransaction } from './transaction';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const SCRATCH = probeDatabaseName('ult_rlsescape');

describe.skipIf(!hasPostgres)('live · postgres · nobody gets past the tenant policy', () => {
  let server: PostgresClient;
  let owner: PostgresClient;
  let app: PostgresClient;
  let session: EscapeSession;

  const connect = (): PostgresClient => {
    const scoped = new URL(url ?? '');
    scoped.pathname = `/${SCRATCH}`;
    return postgresClient({ url: scoped.toString(), role: 'migrate', profile: { max: 1 } });
  };
  /** `statement` as `tenant`, in a transaction of its own; the switch only when asked. */
  const as = (tenant: string, statement: string, cross = '', client = app) =>
    withTransaction(
      async (tx) => {
        await tx.query(raw(`select set_config('x.tenant', '${tenant}', true)`));
        if (cross !== '') await tx.query(raw(`select set_config('x.cross', '${cross}', true)`));
        return tx.query<Record<string, unknown>>(raw(statement));
      },
      { client },
    );
  /** `statement` run in a transaction on `client` that stays open until `commit()`. */
  const holding = async (client: PostgresClient, statement: string) => {
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = withTransaction(
      async (tx) => {
        await tx.execute(raw(statement));
        locked.resolve();
        await release.promise;
      },
      { client },
    );
    await locked.promise;
    return {
      commit: async (): Promise<void> => {
        release.resolve();
        await held;
      },
    };
  };
  /** How `statement` is run for `MINE`, one line of the plan each. */
  const planOf = async (statement: string): Promise<readonly string[]> =>
    (await as(MINE, `explain (costs off) ${statement}`)).map((row) => String(row['QUERY PLAN']));

  beforeAll(async () => {
    server = postgresClient({ url: url ?? '', role: 'migrate', profile: { max: 1 } });
    await server.execute(raw(`create database "${SCRATCH}"`));
    owner = connect();
    await ensureRolesOnServer(server, owner);
    for (const statement of escapeSchema(APP_ROLE)) await owner.execute(raw(statement));
    app = connect();
    await assumeRole(app, APP_ROLE);
    session = { app, asOwner: (statement) => owner.query(raw(statement)) };
  });

  afterAll(async () => {
    await app?.close();
    await owner?.close();
    await server?.execute(raw(`drop database if exists "${SCRATCH}" with (force)`));
    await server?.close();
  });

  // On a connection of its own, which never heard of either setting: that reads NULL, and '' on one
  // that a test before this one set a tenant on.
  test('a connection that never set a tenant sees no row', async () => {
    const fresh = connect();
    try {
      await assumeRole(fresh, APP_ROLE);
      const [setting] = await fresh.query(raw(`select current_setting('x.tenant', true) as held`));
      expect(setting).toEqual({ held: null });
      expect(await fresh.query(raw(`select * from ${TABLE}`))).toEqual([]);
    } finally {
      await fresh.close();
    }
  });

  test('the cross switch shows every row, whatever the tenant is', async () => {
    expect(await as('', `select * from ${TABLE}`, 'on')).toHaveLength(40);
    expect(await as(MINE, `select * from ${TABLE}`, 'on')).toHaveLength(40);
  });

  for (const [name, tried] of Object.entries(ESCAPES)) {
    test(name, () => attempt(session, tried));
  }

  test('each setting is read once per statement, not once per row', async () => {
    const plan = await planOf(`select n, count(*) from ${TABLE} group by n`);
    expect(plan.filter((line) => line.includes('InitPlan')).length).toBeGreaterThanOrEqual(2);
    expect(plan.join('\n')).not.toContain('current_setting');
  });

  // READ COMMITTED judges a row again once the lock it waited for is free. The second look must
  // use the statement's tenant and the row as it is NOW.
  for (const [name, statement] of [
    ['an update', `update ${TABLE} set body = 'taken' where n = 10 returning body`],
    ['a delete', `delete from ${TABLE} where n = 10 returning body`],
    ['select … for update', `select body from ${TABLE} where n = 10 for update`],
  ] as const) {
    test(`${name} that waited for a row which moved to the other tenant gets nothing`, async () => {
      const [{ pid } = { pid: 0 }] = await app.query<{ pid: number }>(
        raw('select pg_backend_pid() as pid'),
      );
      const watcher = connect();
      try {
        const move = await holding(
          owner,
          `update ${TABLE} set tenant_id = '${OTHER}', body = 'secret-moved' where n = 10`,
        );
        const attacked = as(MINE, statement);
        let waits = false;
        for (let turn = 0; turn < 300 && !waits; turn += 1) {
          // real-clock: the server decides when the statement reaches the lock
          await Bun.sleep(10);
          const row = await watcher.one<{ waits: boolean }>(
            raw(`select cardinality(pg_blocking_pids(${pid})) > 0 as waits`),
          );
          waits = row?.waits === true;
        }
        await move.commit();
        expect(waits).toBe(true);
        expect(await attacked).toEqual([]);
        const held = await owner.query(raw(`select body, tenant_id from ${TABLE} where n = 10`));
        expect(held).toEqual([{ body: 'secret-moved', tenant_id: OTHER }]);
      } finally {
        await watcher.close();
        await owner.execute(
          raw(`update ${TABLE} set tenant_id = '${MINE}', body = 'mine-10' where n = 10`),
        );
      }
    });
  }

  describe('a table an older release gave its policy', () => {
    const CROSS = `current_setting('x.cross', true) = 'on'`;
    const TENANT = `"tenant_id" = nullif(current_setting('x.tenant', true), '')::uuid`;
    /** What `x db gen` wrote through 31.49, and from 31.50 through 33.2. */
    const OLDER = {
      x_rls_or: `(${TENANT} or ${CROSS})`,
      x_rls_case: `(case when ${CROSS} then true else ${TENANT} end)`,
    };
    const column = (name: string, primaryKey: boolean) => ({
      property: name,
      column: name,
      kind: 'uuid',
      notNull: true,
      primaryKey,
      unique: false,
      hasDefault: false,
      check: null,
      references: null,
    });
    const entities = Object.keys(OLDER).map(
      (table): EntityDescriptionLike => ({
        name: table,
        table,
        primaryKey: ['id'],
        columns: [column('id', true), column('tenant_id', false)],
        indexes: [],
      }),
    );
    const rowSecurity = {
      enabled: true,
      tenants: entities.map(({ table }) => ({ table, column: 'tenant_id' })),
    };
    const generated = (current: SchemaDescription) =>
      generateMigration({ entities, current, name: 'row security', rowSecurity });
    const older = {
      id: '20250101000000_older',
      up: Object.entries(OLDER)
        .map(([table, rule]) => {
          return `create policy "ultimate_tenant" on "${table}" using ${rule} with check ${rule};`;
        })
        .join('\n'),
    };
    /** What such an app has on disk: a snapshot that the tables carry the policy, and its text. */
    const recorded: SchemaDescription = {
      ...generated({ tables: [] }).snapshot,
      tenantPolicies: tenantPoliciesIn([older]),
      // Its own step, ahead of the renewal, and `schema-lockdown.live.test.ts`'s matter.
      schemaLocked: true,
    };
    const judged = async () => {
      const live = await introspectSchema({ client: owner });
      return diffSchema(
        { tables: live.tables.filter((table) => table.name in OLDER) },
        recorded,
      ).differences.filter((difference) => difference.kind.includes('row-security'));
    };
    const seen = async (tenant: string, cross = ''): Promise<readonly unknown[]> =>
      Promise.all(
        Object.keys(OLDER).map(async (table) => {
          const rows = await as(tenant, `select tenant_id from ${table}`, cross);
          return rows.map((row) => row['tenant_id']).sort();
        }),
      );
    const holds = async (): Promise<void> => {
      expect(await seen(MINE)).toEqual([[MINE], [MINE]]);
      expect(await seen(OTHER)).toEqual([[OTHER], [OTHER]]);
      expect(await seen('')).toEqual([[], []]);
      expect(await seen('', 'on')).toEqual([
        [MINE, OTHER],
        [MINE, OTHER],
      ]);
      expect(await judged()).toEqual([]);
    };

    // Before EACH: one test renews the policy, and the others are about the text before that.
    beforeEach(async () => {
      await owner.execute(raw(`drop table if exists ${LEDGER_TABLE}`));
      for (const table of Object.keys(OLDER)) {
        for (const statement of [
          `drop table if exists ${table}`,
          `create table ${table} (id uuid primary key, tenant_id uuid not null)`,
          `insert into ${table} values ('${MINE}', '${MINE}'), ('${OTHER}', '${OTHER}')`,
          `alter table ${table} enable row level security`,
          `alter table ${table} force row level security`,
          `grant select, insert on ${table} to ${APP_ROLE}`,
        ]) {
          await owner.execute(raw(statement));
        }
      }
      for (const statement of statementsOf(older.up)) await owner.execute(raw(statement));
    });

    /** As `MINE`, a statement that turns to the other tenant at its first row: whose rows it answers. */
    const turning = async (): Promise<readonly unknown[]> =>
      Promise.all(
        Object.keys(OLDER).map(async (table) => {
          const turned = `select tenant_id, set_config('x.tenant', '${OTHER}', true) from ${table}`;
          return (await as(MINE, turned)).map((row) => row['tenant_id']).sort();
        }),
      );

    test('holds while the tenant stays the same, and drift has nothing to say about it', holds);

    test('lets the other tenant`s rows out of a statement that changes the tenant half way', async () => {
      expect(await turning()).toEqual([
        [MINE, OTHER],
        [MINE, OTHER],
      ]);
    });

    test('gets today`s text from the next x db gen, one table and one lock at a time', async () => {
      const migration = generated(recorded);
      expect(migration.transactional).toBe(false);
      // Somebody reads one table for a while. The other one is renewed and in use meanwhile: one
      // lock for both would have kept it waiting too.
      const reader = connect();
      try {
        const reading = await holding(reader, 'select * from x_rls_case');
        const applied = migrate({
          migrations: [migration],
          client: owner,
          lockTimeoutMs: 100,
          lockRetries: 50,
          appVersion: 'test',
        });
        const renewed = async (): Promise<boolean> =>
          !(await planOf('select * from x_rls_or')).join('\n').includes('current_setting');
        // real-clock: the migration runs on the server's time
        for (let turn = 0; turn < 200 && !(await renewed()); turn += 1) await Bun.sleep(10);
        expect(await renewed()).toBe(true);
        // Half way through: one table reads the new text, one the old, and a join of them is right.
        const both = 'select a.id from x_rls_or a join x_rls_case b using (tenant_id)';
        expect(await as(MINE, both)).toEqual([{ id: MINE }]);
        await reading.commit();
        await applied;
      } finally {
        await reader.close();
      }
      await holds();
      expect(await turning()).toEqual([[MINE], [MINE]]);
      for (const table of Object.keys(OLDER)) {
        expect((await planOf(`select * from ${table}`)).join('\n')).not.toContain(
          'current_setting',
        );
      }
      const tenantPolicies = tenantPoliciesIn([older, migration]);
      expect(generated({ ...recorded, ...migration.snapshot, tenantPolicies }).up.trim()).toBe('');
    });

    test('refuses a write for another tenant afterwards, as before', async () => {
      // Renew this case's legacy policies, without relying on a sibling test to run first.
      await migrate({ migrations: [generated(recorded)], client: owner, appVersion: 'test' });
      for (const table of Object.keys(OLDER)) {
        await expect(
          as(MINE, `insert into ${table} values (gen_random_uuid(), '${OTHER}')`),
        ).rejects.toMatchObject({ code: 'X_DB_STATEMENT_FAILED' });
      }
    });
  });
});

// What a migration does to a tenant policy that is already there, on Postgres, served as `x_app`
// with two tenants: the statements `x db gen` hands an owner who wrote a rule by hand, a policy that
// moves with `tenant:`, and what a statement sees whose tenant changes while it runs. Skips unless
// `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import { type PostgresClient, postgresClient } from './client';
import { declaredSchema } from './drift';
import type { EntityDescriptionLike } from './entity-shape';
import { type GeneratedMigration, generateMigration } from './generate';
import type { Migration } from './migrate';
import { MINE, OTHER } from './row-security-escape-fixture';
import { APP_ROLE, assumeRole } from './row-security-roles';
import { ensureRolesOnServer } from './row-security-roles-fixture';
import { raw } from './sql';
import { statementsOf } from './statement-split';
import { withTransaction } from './transaction';
import type { DbTx } from './transaction-options';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const SCRATCH = probeDatabaseName('ult_rlswritten');

const column = (name: string, kind = 'uuid', primaryKey = false) => ({
  property: name,
  column: name,
  kind,
  notNull: primaryKey,
  primaryKey,
  unique: false,
  hasDefault: false,
  check: null,
  references: null,
});
const notes = (...tenants: readonly string[]): EntityDescriptionLike => ({
  name: 'notes',
  table: 'notes',
  primaryKey: ['id'],
  columns: [
    column('id', 'uuid', true),
    column('hidden', 'boolean'),
    ...tenants.map((name) => column(name)),
  ],
  indexes: [],
});
const next = (
  onDisk: readonly Migration[],
  entity: EntityDescriptionLike,
  tenant: string,
): GeneratedMigration =>
  generateMigration({
    entities: [entity],
    current: declaredSchema(onDisk),
    name: 'next',
    now: new Date(Date.UTC(2026, onDisk.length)),
    allowDestructive: true,
    rollingUnsafe: true,
    rowSecurity: { enabled: true, tenants: [{ table: 'notes', column: tenant }] },
  });

describe.skipIf(!hasPostgres)('live · postgres · a tenant policy that is already there', () => {
  let server: PostgresClient;
  let owner: PostgresClient;
  let app: PostgresClient;

  const run = async (script: string): Promise<void> => {
    for (const statement of statementsOf(script)) await owner.execute(raw(statement));
  };
  const as = <T>(tenant: string, work: (tx: DbTx) => Promise<T>): Promise<T> =>
    withTransaction(
      async (tx) => {
        await tx.query(raw(`select set_config('x.tenant', '${tenant}', true)`));
        return work(tx);
      },
      { client: app },
    );
  const idsSeen = async (tenant: string): Promise<readonly unknown[]> =>
    (
      await as(tenant, (tx) => tx.query<{ id: string }>(raw('select id from notes order by id')))
    ).map((row) => row.id);
  const first = next([], notes('org_id'), 'org_id');

  beforeAll(async () => {
    const connect = (): PostgresClient => {
      const scoped = new URL(url ?? '');
      scoped.pathname = `/${SCRATCH}`;
      return postgresClient({ url: scoped.toString(), role: 'migrate', profile: { max: 1 } });
    };
    server = postgresClient({ url: url ?? '', role: 'migrate', profile: { max: 1 } });
    await server.execute(raw(`create database "${SCRATCH}"`));
    owner = connect();
    await ensureRolesOnServer(server, owner);
    app = connect();
    await assumeRole(app, APP_ROLE);
  });

  // One note of each tenant under its own id, and one hidden note of each.
  beforeEach(async () => {
    await run(`drop table if exists notes; ${first.up}
      grant select, insert, update, delete on notes to ${APP_ROLE};
      insert into notes (id, hidden, org_id) values
        ('${MINE}', false, '${MINE}'), ('${OTHER}', false, '${OTHER}'),
        (gen_random_uuid(), true, '${MINE}'), (gen_random_uuid(), true, '${OTHER}');`);
  });

  afterAll(async () => {
    await app?.close();
    await owner?.close();
    await server?.execute(raw(`drop database if exists "${SCRATCH}" with (force)`));
    await server?.close();
  });

  describe('a rule somebody wrote into it by hand', () => {
    const edited = first.up.replace(
      /create policy [^;]*;/,
      `create policy "ultimate_tenant" on "notes"
         using (org_id = nullif(current_setting('x.tenant', true), '')::uuid and not hidden);`,
    );
    /** What `x db gen` says to run, with the owner's rule in its place. */
    const told = (): string => {
      const [entry] = next([{ ...first, up: edited }], notes('org_id'), 'org_id').unrendered;
      const [statements = ''] = (entry?.fix ?? '').split('   #');
      expect(statements).toContain('<your rule>');
      return statements.replace('<your rule>', 'not hidden');
    };

    beforeEach(() =>
      run(`drop policy "ultimate_tenant" on notes;
      ${/create policy [^;]*;/.exec(edited)?.[0] ?? ''}`),
    );

    test('told what to run, each tenant sees its own rows and the rule still holds', async () => {
      await run(told());
      expect(await idsSeen(MINE)).toEqual([MINE]);
      expect(await idsSeen(OTHER)).toEqual([OTHER]);
      expect(await idsSeen('')).toEqual([]);
      await expect(
        as(MINE, (tx) =>
          tx.execute(raw(`insert into notes values (gen_random_uuid(), false, '${OTHER}')`)),
        ),
      ).rejects.toThrow('row-level security');
    });

    test('without `as restrictive` the same rule lets the other tenant`s rows in', async () => {
      await run(told().replace(' as restrictive', ''));
      expect(await idsSeen(MINE)).toContain(OTHER);
    });
  });

  test('a policy moves with `tenant:` while its old column goes, and comes back', async () => {
    await run(`alter table notes add column team_id uuid; update notes set team_id = org_id;`);
    const both = next([first], notes('org_id', 'team_id'), 'org_id');
    const moved = next([first, both], notes('team_id'), 'team_id');
    expect(moved.up).toContain('drop column "org_id"');
    await run(moved.up);
    // The team decides now: a note that changes teams leaves the tenant it was in.
    expect(await idsSeen(MINE)).toHaveLength(2);
    await run(`update notes set team_id = '${OTHER}' where id = '${MINE}'`);
    expect(await idsSeen(MINE)).toHaveLength(1);
    await run(moved.down);
    const [policy] = await owner.query<{ rule: string }>(
      raw(
        `select pg_get_expr(polqual, polrelid) as rule from pg_policy where polrelid = 'notes'::regclass`,
      ),
    );
    expect(policy?.rule).toContain('org_id = ');
  });

  describe('a statement whose tenant changes while it runs keeps the one it started with', () => {
    test('a cursor opened under the cross switch reads on across tenants', async () => {
      await as(MINE, async (tx) => {
        await tx.query(raw(`select set_config('x.cross', 'on', true)`));
        await tx.execute(raw('declare c no scroll cursor for select org_id from notes'));
        expect(await tx.query(raw('fetch 1 from c'))).toHaveLength(1);
        await tx.query(raw(`select set_config('x.cross', '', true)`));
        const rest = await tx.query<{ org_id: string }>(raw('fetch all from c'));
        expect(rest.map((row) => row.org_id)).toContain(OTHER);
        // Closed first, the next statement is this tenant's alone.
        await tx.execute(raw('close c'));
        const mine = await tx.query<{ org_id: string }>(raw('select org_id from notes'));
        expect(new Set(mine.map((row) => row.org_id))).toEqual(new Set([MINE]));
      });
    });

    test('a report that sets the tenant per row counts the first one only; a grouped one counts all', async () => {
      const perRow = `select t, set_config('x.tenant', t, true),
        (select count(*)::int from notes where org_id = t::uuid) as n
        from unnest(array['${MINE}', '${OTHER}']) t`;
      const counted = await as('', (tx) => tx.query<{ n: number }>(raw(perRow)));
      expect(counted.map((row) => row.n)).toEqual([2, 0]);
      const grouped = await as('', async (tx) => {
        await tx.query(raw(`select set_config('x.cross', 'on', true)`));
        return tx.query<{ n: number }>(raw('select count(*)::int as n from notes group by org_id'));
      });
      expect(grouped.map((row) => row.n)).toEqual([2, 2]);
    });
  });
});

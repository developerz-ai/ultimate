// `x db gen` over a view, end to end on the embedded PGlite: the first migration creates the view
// after its table, a changed query rebuilds it AND the view reading it, a retype under a view is
// applied rather than refused (`0A000`), `down` puts every step back, and an unchanged view writes
// nothing. The statements are applied as `migrate()` applies them, one at a time.

import { afterAll, describe, expect, test } from 'bun:test';
import type { DbClient } from './client';
import { rowSecurityDifferences } from './drift-row-security';
import type { ColumnDescriptionLike, EntityDescriptionLike } from './entity-shape';
import { generateMigration } from './generate';
import { viewSourceTouched } from './generate-view';
import type { SchemaDescription } from './introspect';
import { applyMigrationStep } from './migration-step';
import { pgliteClient } from './pglite';
import { parseSnapshot } from './snapshot-parse';
import { raw } from './sql';
import { statementsOf } from './statement-split';
import { withTransaction } from './transaction';
import { ungeneratableStatements } from './ungeneratable';

const PGLITE_BOOT_MS = 30_000;

const column = (
  name: string,
  over: Partial<ColumnDescriptionLike> = {},
): ColumnDescriptionLike => ({
  property: name,
  column: name,
  kind: 'text',
  notNull: true,
  primaryKey: false,
  unique: false,
  hasDefault: false,
  check: null,
  references: null,
  ...over,
});

const likes = (rankKind = 'integer'): EntityDescriptionLike => ({
  name: 'gv_likes',
  table: 'gv_likes',
  primaryKey: ['id'],
  columns: [
    column('id', { kind: 'uuid', primaryKey: true }),
    column('post_id', { kind: 'uuid' }),
    column('rank', { kind: rankKind }),
  ],
  indexes: [],
});

const view = (
  name: string,
  sql: string,
  materialized = false,
  indexes: EntityDescriptionLike['indexes'] = [],
): EntityDescriptionLike => ({
  name,
  table: name,
  primaryKey: ['post_id'],
  columns: [
    column('post_id', { kind: 'uuid', primaryKey: true }),
    column('total', { kind: 'bigint' }),
  ],
  indexes,
  view: { sql, ...(materialized ? { materialized: true as const } : {}) },
});

const COUNTS = 'select post_id, sum(rank) as total from gv_likes group by post_id';
const TOTALS = view('gv_totals', COUNTS, true, [
  { name: 'gv_totals_post_id_key', columns: ['post_id'], unique: true, where: null, order: null },
]);
const TOP = view('gv_top', 'select post_id, total from gv_totals where total > 1;');

describe('embedded · pglite · x db gen emits views', () => {
  const client = pgliteClient();
  afterAll(async () => {
    await client.close();
  });

  const each = async (script: string, on: DbClient = client): Promise<void> => {
    for (const statement of statementsOf(script)) await on.execute(raw(statement));
  };
  const apply = (script: string): Promise<void> =>
    withTransaction((tx) => each(script, tx), { client });
  const read = (name: string) =>
    client.query<{ post_id: string; total: unknown }>(
      raw(`select post_id, total::int as total from ${name} order by post_id`),
    );
  const step = (entities: readonly EntityDescriptionLike[], current?: SchemaDescription) =>
    generateMigration({ entities, current, name: 'views', now: new Date('2026-11-06T00:00:00Z') });

  test(
    'create, rebuild with a dependent, retype underneath, and back down',
    async () => {
      const first = step([likes(), TOTALS, TOP]);
      // Tables before views, and a view after the view it reads — each present first, since a
      // missing needle's -1 would pass the less-than receiver vacuously.
      expect(first.up).toContain('create table');
      expect(first.up).toContain('create materialized view');
      expect(first.up).toContain('"gv_totals" as');
      expect(first.up).toContain('"gv_top" as');
      expect(first.up.indexOf('create table')).toBeLessThan(
        first.up.indexOf('create materialized view'),
      );
      expect(first.up.indexOf('"gv_totals" as')).toBeLessThan(first.up.indexOf('"gv_top" as'));
      // The snapshot survives the sidecar round trip, or the next diff rebuilds forever.
      const recorded = parseSnapshot(JSON.parse(JSON.stringify(first.snapshot)));
      expect(recorded?.views?.map((each) => each.name)).toEqual(['gv_totals', 'gv_top']);
      expect(recorded?.tables.map((table) => table.name)).toEqual(['gv_likes']);
      await apply(first.up);
      const post = '00000000-0000-7000-8000-000000000001';
      await client.execute(
        raw(
          `insert into gv_likes values (gen_random_uuid(), '${post}', 1), (gen_random_uuid(), '${post}', 2)`,
        ),
      );
      await client.execute(raw('refresh materialized view concurrently gv_totals'));
      expect(await read('gv_top')).toEqual([{ post_id: post, total: 3 }]);

      // Nothing moved: nothing written.
      expect(step([likes(), TOTALS, TOP], recorded).up.trim()).toBe('');

      // The materialized view's query changes: it AND the view reading it are rebuilt.
      const changed = view('gv_totals', `${COUNTS} having count(*) > 0`, true, TOTALS.indexes);
      const second = step([likes(), changed, TOP], recorded);
      expect(second.up).toContain('drop view if exists "gv_top";');
      expect(second.up.indexOf('drop view if exists "gv_top"')).toBeLessThan(
        second.up.indexOf('drop materialized view if exists "gv_totals"'),
      );
      await apply(second.up);
      expect(await read('gv_top')).toEqual([{ post_id: post, total: 3 }]);

      // A retype under both views: dropped first, the ALTER, created after — never `0A000`.
      const third = step([likes('bigint'), changed, TOP], second.snapshot);
      expect(third.up).toContain('alter column "rank" type bigint');
      await apply(third.up);
      expect(await read('gv_top')).toEqual([{ post_id: post, total: 3 }]);

      // Every `down` in reverse puts the database back to nothing, views first.
      await apply(third.down);
      await apply(second.down);
      expect(await read('gv_top')).toEqual([{ post_id: post, total: 3 }]);
      await apply(first.down);
      const left = await client.query<{ relname: string }>(
        raw("select relname from pg_class where relname like 'gv_%' and relkind in ('r','v','m')"),
      );
      expect(left).toEqual([]);
    },
    PGLITE_BOOT_MS,
  );

  test(
    'a view that reads nothing this migration touches stays, and what was granted on it',
    async () => {
      const other: EntityDescriptionLike = { ...likes(), name: 'gv_other', table: 'gv_other' };
      const calm = view('gv_calm', 'select id from gv_other');
      const first = step([likes(), other, TOTALS, TOP, calm]);
      await apply(first.up);
      await client.execute(raw('create role gv_reader'));
      await client.execute(raw('grant select on gv_calm to gv_reader'));
      const second = step([likes('bigint'), other, TOTALS, TOP, calm], first.snapshot);
      expect(second.up).toContain('drop view if exists "gv_top";');
      expect(second.up).not.toContain('gv_calm');
      expect(second.down).not.toContain('gv_calm');
      await apply(second.up);
      const [held] = await client.query(
        raw(`select has_table_privilege('gv_reader', 'gv_calm', 'select') as reads`),
      );
      expect(held).toEqual({ reads: true });
      await apply(second.down);
      await client.execute(raw('drop owned by gv_reader'));
      await client.execute(raw('drop role gv_reader'));
      // Declared the other way round, every one is built again: which reads which may have turned.
      expect(step([likes(), other, calm, TOTALS, TOP], first.snapshot).up).toContain('gv_calm');
      await apply(first.down);
    },
    PGLITE_BOOT_MS,
  );

  test(
    'what was granted on a rebuilt view is on the new one, in both directions, and nothing else',
    async () => {
      const first = step([likes(), TOTALS, TOP]);
      await apply(first.up);
      const grants = async (): Promise<readonly unknown[]> =>
        client.query(
          raw(`select c.relname || '.' || coalesce(t.attname, '*') as at, case when a.grantee = 0 then 'public' else pg_get_userbyid(a.grantee) end || ' ' || a.privilege_type || case when a.is_grantable then '+' else '' end as may
            from pg_class c left join pg_attribute t on false, aclexplode(c.relacl) a where c.relname in ('gv_totals', 'gv_top')
            union all select c.relname || '.' || t.attname, pg_get_userbyid(a.grantee) || ' ' || a.privilege_type from pg_class c
            join pg_attribute t on t.attrelid = c.oid, aclexplode(t.attacl) a where c.relname in ('gv_totals', 'gv_top') order by 1, 2`),
        );
      for (const statement of [
        'create role gv_reader',
        'create role "gv Column"',
        'create role gv_default',
        'grant select on gv_top to gv_reader with grant option',
        'grant select on gv_totals to public',
        'grant select (total) on gv_top to "gv Column"',
        // Given to every new relation from here on, and to neither of these two.
        'alter default privileges grant select on tables to gv_default',
      ]) {
        await client.execute(raw(statement));
      }
      // What the owner took from itself stays taken, too.
      await client.execute(raw('revoke insert on gv_top from current_user'));
      const before = await grants();
      const listed = JSON.stringify(before);
      for (const each of ['gv_reader SELECT+', 'public SELECT', 'gv Column SELECT', ' INSERT']) {
        expect(listed).toContain(each);
      }
      expect(listed).not.toContain('gv_default');
      expect(before.filter((each) => /gv_top.* INSERT/.test(JSON.stringify(each)))).toEqual([]);
      // A renamed column: the view's own SQL names it, so the view is another one.
      const scored = {
        ...likes(),
        columns: [...likes().columns.slice(0, 2), column('score', { kind: 'integer' })],
      };
      const second = generateMigration({
        entities: [
          scored,
          view('gv_totals', COUNTS.replace('rank', 'score'), true, TOTALS.indexes),
          TOP,
        ],
        current: first.snapshot,
        name: 'rename rank to score',
        rollingUnsafe: true,
      });
      expect(ungeneratableStatements(second.up)).toEqual([]);
      expect(ungeneratableStatements(second.down)).toEqual([]);
      await apply(second.up);
      expect(await grants()).toEqual(before);
      await apply(second.down);
      expect(await grants()).toEqual(before);

      // A column with a grant of its own that the new view has not: refused, with everything as it was.
      const other = view('gv_top', 'select post_id, total as likes from gv_totals');
      const third = step([likes(), TOTALS, other], first.snapshot);
      await expect(apply(third.up)).rejects.toMatchObject({
        cause: expect.stringContaining('view gv_top has no column total any more'),
      });
      expect(await grants()).toEqual(before);
      await client.execute(raw('revoke select (total) on gv_top from "gv Column"'));
      await apply(third.up);
      expect(await grants()).toEqual(
        before.filter((each) => !JSON.stringify(each).includes('Column')),
      );
      await apply(third.down);
      // Statement by statement, the runner still sends the rebuild as one transaction.
      const now = await grants();
      await applyMigrationStep(client, {
        id: '20261227120000_views',
        up: '-- transaction: false',
        script: second.up,
        lockTimeoutMs: 0,
        record: async () => {},
      });
      expect(await grants()).toEqual(now);
      // A session that did not read them says so.
      await client.execute(raw('reset ultimate.view_grants'));
      const give = statementsOf(second.up).at(-1) ?? '';
      await expect(each(give)).rejects.toMatchObject({ meta: { sqlState: '25000' } });
      await client.execute(raw('drop view gv_top'));
      await client.execute(raw('drop materialized view gv_totals'));
      await client.execute(raw('drop table gv_likes'));
      for (const role of ['gv_reader', '"gv Column"', 'gv_default']) {
        await client.execute(raw(`drop owned by ${role}`));
        await client.execute(raw(`drop role ${role}`));
      }
    },
    PGLITE_BOOT_MS,
  );

  test(
    'an index that the new rows refuse leaves the view as it was, in a file outside a transaction too',
    async () => {
      const first = step([likes(), TOTALS]);
      await apply(first.up);
      const row = (id: number) =>
        `insert into gv_likes values ('00000000-0000-7000-8000-00000000000${id}', '00000000-0000-7000-8000-000000000009', 2)`;
      await each(`${row(1)}; ${row(2)}; refresh materialized view gv_totals`);
      const held = await read('gv_totals');
      expect(held.map(({ total }) => total)).toEqual([4]);
      // A row for each like, and the index allows one for each post.
      const twice = view(
        'gv_totals',
        'select post_id, rank as total from gv_likes',
        true,
        TOTALS.indexes,
      );
      const second = step([likes(), twice], first.snapshot);
      const outside = applyMigrationStep(client, {
        id: '20261227120000_views',
        up: '-- transaction: false',
        script: second.up,
        lockTimeoutMs: 0,
        record: async () => {},
      });
      await expect(outside).rejects.toMatchObject({ meta: { sqlState: '23505' } });
      expect(await read('gv_totals')).toEqual(held);
      await apply(first.down);
    },
    PGLITE_BOOT_MS,
  );

  test('a view that names its table in escapes is rebuilt with it, like any other', () => {
    for (const spelled of ['U&"gv_l\\0069kes"', `u&"gv!+00005flikes" /* so */ uescape '!'`]) {
      const escaped = view('gv_escaped', `select * from ${spelled}`);
      const second = step([likes('bigint'), escaped], step([likes(), escaped]).snapshot);
      expect([spelled, second.up.includes('drop view if exists "gv_escaped";')]).toEqual([
        spelled,
        true,
      ]);
    }
  });

  test('a new default is no new type: the views over the table stay', () => {
    const noted = (value: string): EntityDescriptionLike => ({
      ...likes(),
      columns: [
        ...likes().columns,
        column('note', { hasDefault: true, default: { kind: 'value', value } }),
      ],
    });
    const second = step([noted('type'), TOTALS], step([noted('kind'), TOTALS]).snapshot);
    expect(second.up).toContain(`set default 'type'`);
    expect(second.up).not.toContain('gv_totals');
  });

  test('a view removed from the entities is dropped, and no table arm ever sees one', () => {
    const recorded = step([likes(), TOTALS]).snapshot;
    const gone = step([likes()], recorded);
    expect(gone.up).toContain('drop materialized view if exists "gv_totals";');
    expect(gone.down).toContain('-- what was granted on "gv_totals" by hand is not restored');
    expect(gone.snapshot.views).toBeUndefined();
    expect(gone.up).not.toContain('drop table');
  });
});

describe('viewSourceTouched', () => {
  test.each([
    ['alter table "t" alter column "c" type bigint using "c"::bigint;', 't'],
    ['-- a marker\nalter table "t" drop column "c";', 't'],
    ['alter table "a ""b"" c" rename column "c" to "d";', 'a "b" c'],
    ['drop table "t";', 't'],
    ['alter table "t" alter column "c" set data type bigint;', 't'],
    ['alter table "t" alter column "c" set default 0, drop column if exists "d";', 't'],
    ['drop table if exists "a"" b";', 'a" b'],
    // A word in a literal, in a name or in a comment is no operation.
    [`alter table "t" alter column "c" set default 'type';`, undefined],
    [`alter table "t" alter column "c" set default 'drop column';`, undefined],
    ['alter table "t" alter column "type" set not null;', undefined],
    ['alter table "t" add constraint "drop column" check (true); -- rename column', undefined],
    [`comment on table "t" is '\nalter table "u" drop column "c"';`, undefined],
    ['alter table "t" add column "c" text;', undefined],
    ['create index "i" on "t" ("c");', undefined],
  ])('%s → %p', (statement, table) => {
    expect(viewSourceTouched(statement)).toBe(table);
  });
});

describe('a tenant view is not a tenant table', () => {
  test('row security asks no policy of it, in x db gen or in drift', () => {
    const tenantView: EntityDescriptionLike = {
      ...view('gv_tenant_view', 'select org_id from gv_likes'),
      columns: [column('org_id', { kind: 'uuid', primaryKey: true })],
      primaryKey: ['org_id'],
    };
    const option = { enabled: true, tenants: [{ table: 'gv_tenant_view', column: 'org_id' }] };
    const migration = generateMigration({
      entities: [likes(), tenantView],
      name: 'tenant view',
      rowSecurity: option,
    });
    expect(migration.up).not.toContain('row level security');
    expect(rowSecurityDifferences([likes(), tenantView], migration.snapshot, option)).toEqual([]);
  });
});

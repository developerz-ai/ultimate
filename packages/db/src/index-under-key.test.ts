// A unique index that foreign keys stand on, given another shape in one migration. Each case runs what
// `x db gen` writes as `x db migrate` runs it, on a real engine: forwards, back and forwards again. After
// each the keys stand on the index that is declared, validated, and both rules still refuse a bad row.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { checkDrift } from './drift';
import type { EntityDescriptionLike, IndexDescriptionLike } from './entity-shape';
import { type GeneratedMigration, generateMigration, snapshotOf } from './generate';
import { keysUnderIndexes } from './index-under-key';
import { stagingNameFor } from './key-swap';
import { LEDGER_TABLE, type Migration, migrate, rollback } from './migrate';
import { pgliteClient } from './pglite';
import { tableOf, textColumn } from './rolling-fixture';
import { raw } from './sql';
import { sqlState } from './sqlstate';
import { statementsOf } from './statement-split';

const PGLITE_BOOT_MS = 60_000;

const unique = (
  name: string,
  columns: readonly string[],
  more: Partial<IndexDescriptionLike> = {},
): IndexDescriptionLike => ({ name, columns, unique: true, where: null, order: null, ...more });

const OLD = unique('posts_a_key', ['a']);
const WIDE = unique('posts_a_wide_key', ['a'], { include: ['z'] });

const posts = (...indexes: readonly IndexDescriptionLike[]): EntityDescriptionLike =>
  tableOf('posts', [textColumn('a'), textColumn('b'), textColumn('z')], { indexes });
/** Its column points at `posts.a`, which only a unique index there makes a key. */
const tags = tableOf('tags', [{ ...textColumn('c'), references: 'posts.a' }]);
const notes = tableOf('notes', [
  { ...textColumn('d'), references: 'posts.a', onDelete: 'cascade' },
]);

const stepsOf = (migration: GeneratedMigration): Migration[] => [
  migration,
  ...(migration.followUp === undefined ? [] : [migration.followUp]),
];

const gen = (
  after: readonly EntityDescriptionLike[],
  before: readonly EntityDescriptionLike[] | undefined,
  minute: number,
): GeneratedMigration =>
  generateMigration({
    entities: after,
    ...(before === undefined ? {} : { current: snapshotOf(before) }),
    name: 'posts',
    now: new Date(Date.UTC(2026, 11, 27, 0, minute)),
  });

describe('embedded · a unique index under a foreign key', () => {
  const client = pgliteClient();
  afterAll(() => client.close());

  let shipped: Migration[] = [];
  const apply = async (migration: GeneratedMigration): Promise<void> => {
    shipped.push(...stepsOf(migration));
    await migrate({ migrations: shipped, appVersion: 'test', client });
  };

  /** Every unique index of `posts` but its key, valid ones, with its columns: a name says no shape. */
  const uniques = async (): Promise<readonly string[]> =>
    (
      await client.query<{ name: string }>(
        raw(
          `select regexp_replace(pg_get_indexdef(indexrelid), '^.* INDEX (\\S+) .* btree ', '\\1 ') as name from pg_index where indrelid = 'posts'::regclass and indisunique and indisvalid and not indisprimary order by 1`,
        ),
      )
    ).map((row) => row.name);

  /** Each foreign key onto `posts`: where it is, what it stands on, and whether it is validated. */
  const keys = async (): Promise<readonly string[]> =>
    (
      await client.query<{ line: string }>(
        raw(
          `select conrelid::regclass || ' on ' || conindid::regclass || case when convalidated then '' else ' NOT VALID' end as line from pg_constraint where confrelid = 'posts'::regclass and contype = 'f' order by 1`,
        ),
      )
    ).map((row) => row.line);

  const refusal = (statement: string): Promise<string | undefined> =>
    client.execute(raw(statement)).then(
      () => 'taken',
      (error: unknown) => sqlState(error),
    );

  const holds = async (indexes: readonly string[], owned: readonly string[]): Promise<void> => {
    expect(await uniques()).toEqual(indexes);
    expect(await keys()).toEqual(owned);
    expect(await refusal(`insert into posts (id, a) values (gen_random_uuid(), 'x')`)).toBe(
      '23505',
    );
    expect(await refusal(`insert into tags (id, c) values (gen_random_uuid(), 'nobody')`)).toBe(
      '23503',
    );
  };

  beforeEach(async () => {
    await client.execute(raw(`drop table if exists tags, notes, posts, ${LEDGER_TABLE}`));
    shipped = [];
  }, PGLITE_BOOT_MS);

  interface Case {
    readonly name: string;
    readonly before: readonly EntityDescriptionLike[];
    readonly after: readonly EntityDescriptionLike[];
    readonly was: readonly string[];
    readonly is: readonly string[];
    readonly keysWere: readonly string[];
    readonly keysAre: readonly string[];
  }

  const CASES: readonly Case[] = [
    {
      name: 'under another name: the key goes over to the new one',
      before: [posts(OLD), tags],
      after: [posts(WIDE), tags],
      was: ['posts_a_key (a)'],
      is: ['posts_a_wide_key (a) INCLUDE (z)'],
      keysWere: ['tags on posts_a_key'],
      keysAre: ['tags on posts_a_wide_key'],
    },
    {
      name: 'under its own name',
      before: [posts(OLD), tags],
      after: [posts({ ...OLD, include: ['z'] }), tags],
      was: ['posts_a_key (a)'],
      is: ['posts_a_key (a) INCLUDE (z)'],
      keysWere: ['tags on posts_a_key'],
      keysAre: ['tags on posts_a_key'],
    },
    {
      name: 'that Postgres made for a `unique` column, a constraint and no plain index',
      before: [
        tableOf('posts', [textColumn('a', { unique: true }), textColumn('b'), textColumn('z')], {
          indexes: [OLD],
        }),
        tags,
      ],
      after: [posts(WIDE), tags],
      was: ['posts_a_key (a)'],
      is: ['posts_a_wide_key (a) INCLUDE (z)'],
      keysWere: ['tags on posts_a_key'],
      keysAre: ['tags on posts_a_wide_key'],
    },
    {
      name: 'under the keys of two tables, one of them made by the same migration',
      before: [posts(OLD), tags],
      after: [posts(WIDE), tags, notes],
      was: ['posts_a_key (a)'],
      is: ['posts_a_wide_key (a) INCLUDE (z)'],
      keysWere: ['tags on posts_a_key'],
      keysAre: ['notes on posts_a_wide_key', 'tags on posts_a_wide_key'],
    },
    {
      name: 'whose replacement is declared `concurrently: false`',
      before: [posts(OLD), tags],
      after: [posts({ ...WIDE, concurrently: false }), tags],
      was: ['posts_a_key (a)'],
      is: ['posts_a_wide_key (a) INCLUDE (z)'],
      keysWere: ['tags on posts_a_key'],
      keysAre: ['tags on posts_a_wide_key'],
    },
  ];

  for (const each of CASES) {
    test(
      `a unique index changes ${each.name}, and back`,
      async () => {
        await apply(gen(each.before, undefined, 0));
        await client.execute(raw(`insert into posts (id, a) values (gen_random_uuid(), 'x')`));
        await client.execute(raw(`insert into tags (id, c) values (gen_random_uuid(), 'x')`));
        await holds(each.was, each.keysWere);

        const change = gen(each.after, each.before, 1);
        await apply(change);
        await holds(each.is, each.keysAre);
        // The recorded schema and the live one agree, so the next `x db gen` writes nothing.
        expect((await checkDrift({ migrations: shipped, client })).differences).toEqual([]);

        await rollback({ migrations: shipped, client, steps: stepsOf(change).length });
        await holds(each.was, each.keysWere);

        await migrate({ migrations: shipped, appVersion: 'test', client });
        await holds(each.is, each.keysAre);
      },
      PGLITE_BOOT_MS,
    );
  }

  /** The same change, and what stands on `posts` after it and once it is taken back. */
  const movesAndBack = async (
    change: GeneratedMigration,
    is: readonly string[],
    was: readonly string[],
  ): Promise<void> => {
    await apply(change);
    expect(await keys()).toEqual(is);
    await rollback({ migrations: shipped, client, steps: stepsOf(change).length });
    expect(await keys()).toEqual(was);
    await migrate({ migrations: shipped, appVersion: 'test', client });
    expect(await keys()).toEqual(is);
  };

  test(
    'a key moves under whatever name the database has for it, and keeps the name',
    async () => {
      // A name a hand gave it, which no snapshot after the next `x db gen` records.
      await apply(gen([posts(OLD), tags], undefined, 0));
      await client.execute(raw('alter table tags rename constraint tags_c_fkey to fk_legacy'));
      const change = gen([posts(WIDE), tags], [posts(OLD), tags], 1);
      await movesAndBack(change, ['tags on posts_a_wide_key'], ['tags on posts_a_key']);
      const names = await client.query<{ readonly name: string }>(
        raw(`select conname as name from pg_constraint where contype = 'f'`),
      );
      expect(names).toEqual([{ name: 'fk_legacy' }]);
    },
    PGLITE_BOOT_MS,
  );

  test(
    'a key on the unique index moves where the column became the primary key after it',
    async () => {
      await apply(gen([posts(OLD), tags], undefined, 0));
      // Postgres puts a key on the older of two, and this one was there before the primary key was.
      await client.execute(
        raw(
          'alter table posts drop constraint posts_pkey, add constraint posts_pkey primary key (a)',
        ),
      );
      expect(await keys()).toEqual(['tags on posts_a_key']);
      const keyed = (index: IndexDescriptionLike) => ({ ...posts(index), primaryKey: ['a'] });
      const change = gen([keyed(WIDE), tags], [keyed(OLD), tags], 1);
      // Off the old index, it takes the older of what is left, and stays there on the way back.
      await movesAndBack(change, ['tags on posts_pkey'], ['tags on posts_pkey']);
      expect(await uniques()).toEqual(['posts_a_wide_key (a) INCLUDE (z)']);
    },
    PGLITE_BOOT_MS,
  );

  test(
    'a key on another index of the table is left alone, and one nobody validated stays so',
    async () => {
      const B = unique('posts_b_key', ['b']);
      const onB = tableOf('notes', [{ ...textColumn('d'), references: 'posts.b' }]);
      await apply(gen([posts(OLD, B), tags, onB], undefined, 0));
      await client.execute(
        raw(
          `alter table notes add constraint notes_by_hand foreign key (d) references posts (b) not valid`,
        ),
      );
      const others = () =>
        client.query(
          raw(
            `select oid::int, convalidated from pg_constraint where conrelid = 'notes'::regclass and contype = 'f' order by oid`,
          ),
        );
      const before = await others();
      expect(before).toHaveLength(2);
      await apply(gen([posts(WIDE, B), tags, onB], [posts(OLD, B), tags, onB], 1));
      expect(await others()).toEqual(before);
      expect(await keys()).toContain('tags on posts_a_wide_key');
    },
    PGLITE_BOOT_MS,
  );

  /** What stands on `posts.a` before a migration, or after it. */
  const B_KEY = unique('posts_b_key', ['b']);
  const HELD: Readonly<Record<string, readonly EntityDescriptionLike[]>> = {
    'no key': [tableOf('tags', [textColumn('c')])],
    'a key': [tags],
    'a key with another rule': [
      tableOf('tags', [{ ...textColumn('c'), references: 'posts.a', onDelete: 'cascade' }]),
    ],
    'the key repointed': [tableOf('tags', [{ ...textColumn('c'), references: 'posts.b' }])],
    'two keys': [tags, notes],
    'a second table without one': [tags, tableOf('notes', [textColumn('d')])],
    'the second table’s key alone': [tableOf('tags', [textColumn('c')]), notes],
  };
  const SHAPES: readonly (readonly [string, IndexDescriptionLike])[] = [
    ['another name', WIDE],
    ['another name, not concurrently', { ...WIDE, concurrently: false }],
    ['its own name', { ...OLD, include: ['z'] }],
  ];

  test.each(SHAPES)(
    'a rollback restores every key, whatever the migration did to it: %s',
    async (_name, shape) => {
      const wrong: string[] = [];
      for (const [was, before] of Object.entries(HELD)) {
        for (const [is, after] of Object.entries(HELD)) {
          // A table less is a migration that cannot be reversed, and says so.
          if (after.length < before.length) continue;
          await client.execute(raw(`drop table if exists tags, notes, posts, ${LEDGER_TABLE}`));
          shipped = [];
          try {
            const old = [posts(OLD, B_KEY), ...before];
            await apply(gen(old, undefined, 0));
            const first = await keys();
            const change = gen([posts(shape, B_KEY), ...after], old, 1);
            await apply(change);
            const second = await keys();
            await rollback({ migrations: shipped, client, steps: stepsOf(change).length });
            expect([await keys(), await uniques()]).toEqual([
              first,
              ['posts_a_key (a)', 'posts_b_key (b)'],
            ]);
            await migrate({ migrations: shipped, appVersion: 'test', client });
            expect(await keys()).toEqual(second);
          } catch (error) {
            wrong.push(`${was} -> ${is}: ${sqlState(error) ?? 'the keys differ'}`);
          }
        }
      }
      expect(wrong).toEqual([]);
    },
    PGLITE_BOOT_MS * 2,
  );

  test(
    'the name it is built under is nobody’s: not an index’s, not a table’s, not one that leaves',
    async () => {
      const changed = { ...OLD, include: ['b'] };
      const name = stagingNameFor(changed, new Set());
      const next = unique(name, ['z']);
      const table = tableOf(name, [textColumn('e')]);
      const cases = [
        { before: [posts(OLD, next), tags], after: [posts(changed, next), tags] },
        { before: [posts(OLD, next), tags], after: [posts(changed), tags] },
        { before: [posts(OLD), tags, table], after: [posts(changed), tags, table] },
      ];
      for (const { before, after } of cases) {
        await client.execute(raw(`drop table if exists tags, posts, ${LEDGER_TABLE}`));
        shipped = [];
        await apply(gen(before, undefined, 0));
        const change = gen(after, before, 1);
        await apply(change);
        expect(await keys()).toEqual(['tags on posts_a_key']);
        expect(await uniques()).toContain('posts_a_key (a) INCLUDE (b)');
        expect((await checkDrift({ migrations: shipped, client })).differences).toEqual([]);
        await rollback({ migrations: shipped, client, steps: stepsOf(change).length });
        expect(await keys()).toEqual(['tags on posts_a_key']);
        expect(await uniques()).toContain('posts_a_key (a)');
      }
      await client.execute(raw(`drop table if exists ${name}`));
    },
    PGLITE_BOOT_MS,
  );

  test(
    'nor a view’s, there already, new beside it or leaving: the build was skipped and the view renamed',
    async () => {
      const changed = { ...OLD, include: ['b'] };
      const name = stagingNameFor(changed, new Set());
      const view: EntityDescriptionLike = {
        ...tableOf(name, [textColumn('e')]),
        view: { sql: `select gen_random_uuid() as id, 'x'::text as e` },
      };
      const [without, beside] = [[tags], [tags, view]];
      for (const [was, is] of [
        [beside, beside],
        [without, beside],
        [beside, without],
      ] as const) {
        const before = [posts(OLD), ...was];
        await client.execute(raw(`drop view if exists ${name}`));
        await client.execute(raw(`drop table if exists tags, posts, ${LEDGER_TABLE}`));
        shipped = [];
        await apply(gen(before, undefined, 0));
        const change = gen([posts(changed), ...is], before, 1);
        await apply(change);
        expect(await keys()).toEqual(['tags on posts_a_key']);
        expect(await uniques()).toEqual(['posts_a_key (a) INCLUDE (b)']);
        await rollback({ migrations: shipped, client, steps: stepsOf(change).length });
        expect(await uniques()).toEqual(['posts_a_key (a)']);
      }
      await client.execute(raw(`drop view if exists ${name}`));
    },
    PGLITE_BOOT_MS,
  );

  test(
    'a step that stopped after the swap goes on, whichever name the index has',
    async () => {
      for (const after of [WIDE, { ...OLD, include: ['z'] }]) {
        await client.execute(raw(`drop table if exists tags, posts, ${LEDGER_TABLE}`));
        shipped = [];
        await apply(gen([posts(OLD), tags], undefined, 0));
        await client.execute(raw(`insert into posts (id, a) values (gen_random_uuid(), 'x')`));
        const change = gen([posts(after), tags], [posts(OLD), tags], 1);
        // The step without its last statement, the validate: what a killed migrator leaves behind.
        const [last = '', ...sent] = [...statementsOf(change.up)].reverse();
        expect(last).toContain('validate constraint');
        for (const one of sent.reverse()) await client.execute(raw(one));
        expect(await keys()).toEqual([`tags on ${after.name} NOT VALID`]);
        await apply(change);
        expect(await keys()).toEqual([`tags on ${after.name}`]);
        expect(await uniques()).toHaveLength(1);
      }
    },
    PGLITE_BOOT_MS,
  );

  test(
    'a new index declared beside the old one leaves the foreign key where it is',
    async () => {
      await apply(gen([posts(OLD), tags], undefined, 0));
      await apply(gen([posts(OLD, WIDE), tags], [posts(OLD), tags], 1));
      expect(await uniques()).toEqual(['posts_a_key (a)', 'posts_a_wide_key (a) INCLUDE (z)']);
      expect(await keys()).toEqual(['tags on posts_a_key']);
    },
    PGLITE_BOOT_MS,
  );
});

describe('where a key may have to move', () => {
  const held = (after: readonly EntityDescriptionLike[], before = [posts(OLD), tags]) =>
    keysUnderIndexes(after, snapshotOf(before)).held('posts', ['a']);
  const bare = tableOf('tags', [textColumn('c')]);

  test('nowhere the index stays, or nothing else holds the same uniqueness', () => {
    expect(held([posts(OLD), tags])).toBe(false);
    expect(held([posts(OLD, WIDE), tags])).toBe(false);
    expect(held([posts(unique('posts_a_b_key', ['a', 'b'])), tags])).toBe(false);
    // Unique over some rows is no key: Postgres refuses a foreign key onto it (42830).
    expect(held([posts({ ...WIDE, where: 'z is not null' }), tags])).toBe(false);
    expect(held([posts(WIDE), bare], [posts(OLD), bare])).toBe(false);
  });

  test('where a key points at it on either side, a retired column’s too', () => {
    expect(held([posts(WIDE), tags])).toBe(true);
    expect(held([posts(WIDE), bare])).toBe(true);
    expect(held([posts(WIDE), tags], [posts(OLD), bare])).toBe(true);
    expect(held([posts(WIDE), tableOf('tags', [], { retired: ['c'] })])).toBe(true);
  });
});

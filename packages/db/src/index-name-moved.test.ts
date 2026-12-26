// An index name that goes from one table to another in one diff, applied on the embedded engine: the
// table that takes it has the index after `up`, the one that lost it has it back after `down`.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { DbClient } from './client';
import type { EntityDescriptionLike } from './entity-shape';
import { type GeneratedMigration, generateMigration, snapshotOf } from './generate';
import { lockHeavyStatements } from './migration-lock-lint';
import { pgliteClient } from './pglite';
import { tableOf, textColumn } from './rolling-fixture';
import { raw } from './sql';
import { statementsOf } from './statement-split';
import { withTransaction } from './transaction';
import { ungeneratableStatements } from './ungeneratable';

const PGLITE_BOOT_MS = 60_000;

/** A table of text columns with one index, `shared_idx` or another name, over the last of them. */
const indexed = (
  table: string,
  columns: readonly string[],
  name?: string,
  more: { readonly unique?: boolean; readonly concurrently?: false } = {},
): EntityDescriptionLike =>
  tableOf(
    table,
    columns.map((column) => textColumn(column)),
    {
      indexes:
        name === undefined
          ? []
          : [
              {
                name,
                columns: columns.slice(-1),
                unique: false,
                where: null,
                order: null,
                ...more,
              },
            ],
    },
  );

/** A table whose one column points at `posts.a`, which only the unique index there makes a key. */
const pointing = (table: string, column: string): EntityDescriptionLike =>
  tableOf(table, [{ ...textColumn(column), references: 'posts.a' }]);

describe('embedded · an index name that moves to another table', () => {
  const client = pgliteClient();
  afterAll(() => client.close());
  beforeEach(async () => {
    for (const table of ['posts', 'notes', 'tags']) {
      await client.execute(raw(`drop table if exists ${table} cascade`));
    }
  });

  const send = async (script: string, on: DbClient): Promise<void> => {
    for (const statement of statementsOf(script)) await on.execute(raw(statement));
  };
  const inOne = (script: string): Promise<void> =>
    withTransaction((tx) => send(script, tx), { client });
  const indexes = async (): Promise<readonly string[]> =>
    (
      await client.query<{ at: string }>(
        raw(
          `select tablename || ' ' || indexname as at from pg_indexes where tablename in ('posts', 'notes', 'tags') and indexname not like '%pkey' order by 1`,
        ),
      )
    ).map((row) => row.at);

  /** The ones that refuse a second row, whatever they are called. */
  const uniques = async (): Promise<readonly string[]> =>
    (
      await client.query<{ at: string }>(
        raw(
          `select indrelid::regclass || ' ' || indexrelid::regclass as at from pg_index where indisunique and indisvalid and not indisprimary and indrelid::regclass::text in ('posts', 'notes', 'tags') order by 1`,
        ),
      )
    ).map((row) => row.at);

  const cases: Readonly<
    Record<
      string,
      {
        readonly before: readonly EntityDescriptionLike[];
        readonly after: readonly EntityDescriptionLike[];
        readonly name?: string;
        readonly had: readonly string[];
        readonly has: readonly string[];
      }
    >
  > = {
    'to an index a rename moves': {
      before: [indexed('posts', ['title'], 'old_idx'), indexed('notes', ['b'], 'shared_idx')],
      after: [indexed('posts', ['headline'], 'shared_idx'), indexed('notes', ['b'])],
      name: 'rename title to headline',
      had: ['notes shared_idx', 'posts old_idx'],
      has: ['posts shared_idx'],
    },
    'from a table whose own column is renamed': {
      before: [indexed('posts', ['a']), indexed('notes', ['title'], 'shared_idx')],
      after: [indexed('posts', ['a'], 'shared_idx'), indexed('notes', ['headline'])],
      name: 'rename title to headline',
      had: ['notes shared_idx'],
      has: ['posts shared_idx'],
    },
    'to a build in the concurrent step': {
      before: [indexed('posts', ['a']), indexed('notes', ['b'], 'shared_idx')],
      after: [indexed('posts', ['a'], 'shared_idx'), indexed('notes', ['b'])],
      had: ['notes shared_idx'],
      has: ['posts shared_idx'],
    },
    'to a build in the transaction': {
      before: [indexed('posts', ['a']), indexed('notes', ['b'], 'shared_idx')],
      after: [
        indexed('posts', ['a'], 'shared_idx', { concurrently: false }),
        indexed('notes', ['b']),
      ],
      had: ['notes shared_idx'],
      has: ['posts shared_idx'],
    },
    'to a new table, off a unique one': {
      before: [indexed('notes', ['b'], 'shared_key', { unique: true })],
      after: [indexed('notes', ['b']), indexed('tags', ['c'], 'shared_key', { unique: true })],
      had: ['notes shared_key'],
      has: ['tags shared_key'],
    },
    'off a key that stays unique under another name': {
      before: [indexed('posts', ['a'], 'shared_key', { unique: true }), indexed('notes', ['b'])],
      after: [
        indexed('posts', ['a'], 'posts_a_key', { unique: true }),
        indexed('notes', ['b'], 'shared_key', { unique: true }),
      ],
      had: ['posts shared_key'],
      has: ['notes shared_key', 'posts posts_a_key'],
    },
    'off a key that stays unique by another shape, built beside it first': {
      before: [
        indexed('posts', ['a', 'z'], 'shared_key', { unique: true }),
        indexed('notes', ['b']),
      ],
      after: [
        tableOf('posts', [textColumn('a'), textColumn('z')], {
          indexes: [
            { name: 'posts_a_z_key', columns: ['a', 'z'], unique: true, where: null, order: null },
          ],
        }),
        indexed('notes', ['b'], 'shared_key', { unique: true }),
      ],
      had: ['posts shared_key'],
      has: ['notes shared_key', 'posts posts_a_z_key'],
    },
    'off a key another table points at, which goes with it': {
      before: [indexed('posts', ['a'], 'shared_key', { unique: true }), pointing('tags', 'c')],
      after: [
        indexed('posts', ['a']),
        indexed('notes', ['b'], 'shared_key', { unique: true }),
        tableOf('tags', [textColumn('c')]),
      ],
      had: ['posts shared_key'],
      has: ['notes shared_key'],
    },
    'off a key another table goes on pointing at': {
      before: [indexed('posts', ['a'], 'shared_key', { unique: true }), pointing('tags', 'c')],
      after: [
        indexed('posts', ['a'], 'posts_a_key', { unique: true }),
        indexed('notes', ['b'], 'shared_key', { unique: true }),
        pointing('tags', 'c'),
      ],
      had: ['posts shared_key'],
      has: ['notes shared_key', 'posts posts_a_key'],
    },
    'in an exchange': {
      before: [indexed('posts', ['a'], 'one_idx'), indexed('notes', ['b'], 'two_idx')],
      after: [indexed('posts', ['a'], 'two_idx'), indexed('notes', ['b'], 'one_idx')],
      had: ['notes two_idx', 'posts one_idx'],
      has: ['notes one_idx', 'posts two_idx'],
    },
  };

  test.each(Object.entries(cases))(
    '%s',
    async (_, { before, after, name = 'move', had, has }) => {
      await inOne(generateMigration({ entities: before, name: 'first' }).up);
      expect(await indexes()).toEqual(had);
      const step: GeneratedMigration = generateMigration({
        entities: after,
        current: snapshotOf(before),
        name,
        rollingUnsafe: true,
      });
      expect(lockHeavyStatements(step.up)).toEqual([]);
      expect(ungeneratableStatements(`-- by us\n${step.up}`)).toEqual([]);
      await inOne(step.up);
      // Between the two steps the uniqueness is as it was: nothing of it goes with the name.
      expect((await uniques()).filter((each) => each.startsWith('posts '))).toHaveLength(
        had.filter((each) => /^posts .*key/.test(each)).length,
      );
      await send(step.followUp?.up ?? '', client);
      expect(await indexes()).toEqual(has);
      expect(await uniques()).toEqual(has.filter((each) => each.includes('_key')));
      await send(step.followUp?.down ?? '', client);
      await inOne(step.down);
      expect(await indexes()).toEqual(had);
      // What it records is what a second run finds nothing in.
      const again = generateMigration({
        entities: after,
        current: step.followUp?.snapshot ?? step.snapshot,
        name: 'again',
      });
      expect(again.up).toBe('');
    },
    PGLITE_BOOT_MS,
  );

  // The index of a constraint renames that too, and a table has each constraint name once.
  test.each([
    [
      'that another table takes the name of',
      'a',
      'shared_key',
      [
        indexed('posts', ['a'], 'posts_a_key', { unique: true }),
        indexed('notes', ['b'], 'shared_key', { unique: true }),
        pointing('tags', 'c'),
      ],
      'move',
    ],
    [
      'of a column that is renamed',
      'old',
      'posts_old_key',
      [
        indexed('posts', ['a'], 'posts_a_key', { unique: true }),
        indexed('notes', ['b']),
        pointing('tags', 'c'),
      ],
      'rename old to a',
    ],
  ] as const)(
    'a UNIQUE %s gets its new name off the CHECK that has it, which is gone',
    async (_, column, unique, after, name) => {
      const key = `posts.${column}`;
      const before = [
        indexed('posts', [column], unique, { unique: true }),
        indexed('notes', ['b']),
        tableOf('tags', [{ ...textColumn('c'), references: key }]),
      ];
      const plain = [
        indexed('posts', [column]),
        indexed('notes', ['b']),
        tableOf('tags', [textColumn('c')]),
      ];
      await inOne(generateMigration({ entities: plain, name: 'first' }).up);
      const expression = `${column} <> ''`;
      await send(
        `alter table posts add constraint ${unique} unique (${column});
         alter table posts add constraint posts_a_key check (${expression});
         alter table tags add constraint tags_c_fkey foreign key (c) references posts (${column});`,
        client,
      );
      const constraints = async (): Promise<readonly string[]> =>
        (
          await client.query<{ at: string }>(
            raw(
              `select conrelid::regclass || ' ' || conname || ' ' || contype::text as at from pg_constraint where conrelid::regclass::text in ('posts', 'notes', 'tags') and contype in ('u', 'c', 'f') order by 1`,
            ),
          )
        ).map((row) => row.at);
      const had = await constraints();
      expect(had).toContain(`posts ${unique} u`);
      const recorded = snapshotOf(before);
      const step = generateMigration({
        entities: after,
        current: {
          ...recorded,
          tables: recorded.tables.map((table) =>
            table.name === 'posts'
              ? { ...table, checks: [{ name: 'posts_a_key', expression }] }
              : table,
          ),
        },
        name,
        rollingUnsafe: true,
      });
      expect(step.up).toContain('rename constraint "posts_a_key" to "posts_a_key_was"');
      expect(ungeneratableStatements(step.up)).toEqual([]);
      await inOne(step.up);
      await send(step.followUp?.up ?? '', client);
      expect((await constraints()).filter((each) => each.startsWith('posts'))).toEqual([
        'posts posts_a_key u',
      ]);
      await send(step.followUp?.down ?? '', client);
      await inOne(step.down);
      expect(await constraints()).toEqual(had);
    },
    PGLITE_BOOT_MS,
  );
});

// Tables, views and indexes share one namespace: `alter index … rename to` onto any of them is `42P07`.
test('unit · db · an index is not put aside under a name that a table or a view has', () => {
  const before = [
    indexed('notes', ['id', 'title'], 'shared_idx'),
    indexed('posts', ['id', 'title']),
    indexed('shared_idx_was', ['id']),
  ];
  const { up } = generateMigration({
    entities: [
      indexed('notes', ['id', 'title']),
      indexed('posts', ['id', 'title'], 'shared_idx'),
      indexed('shared_idx_was', ['id']),
      indexed('shared_idx_was2', ['id']),
    ],
    current: {
      ...snapshotOf(before),
      views: [{ name: 'shared_idx_was3', create: ['create view "shared_idx_was3" as select 1;'] }],
    },
    name: 'move the index',
    allowDestructive: true,
  });
  expect(up).toContain('alter index "shared_idx" rename to "shared_idx_was4";');
});

test('unit · db · nor under the name of a materialized view`s index, recorded or new', () => {
  const totals = (table: string, index: string): EntityDescriptionLike => ({
    ...indexed(table, ['id', 'title'], index),
    view: { sql: 'select id, title from notes', materialized: true },
  });
  const before = [
    indexed('notes', ['id', 'title'], 'shared_idx'),
    indexed('posts', ['id', 'title']),
    totals('totals', 'shared_idx_was'),
  ];
  const { up } = generateMigration({
    entities: [
      indexed('notes', ['id', 'title']),
      indexed('posts', ['id', 'title'], 'shared_idx'),
      totals('totals', 'shared_idx_was'),
      totals('counts', 'shared_idx_was2'),
      totals('shared_idx_was3', 'shared_idx_was4'),
    ],
    current: snapshotOf(before),
    name: 'move the index',
  });
  expect(up).toContain('alter index "shared_idx" rename to "shared_idx_was5";');
});

test('unit · db · an index whose name a new materialized view`s index takes goes aside too', () => {
  const { up } = generateMigration({
    entities: [
      indexed('notes', ['id', 'title']),
      {
        ...indexed('totals', ['id', 'title'], 'shared_idx'),
        view: { sql: 'select id, title from notes', materialized: true },
      },
    ],
    current: snapshotOf([indexed('notes', ['id', 'title'], 'shared_idx')]),
    name: 'move the index',
  });
  const aside = up.indexOf('alter index "shared_idx" rename to "shared_idx_was";');
  expect(aside).toBeGreaterThanOrEqual(0);
  expect(up.indexOf('create index "shared_idx" on "totals"')).toBeGreaterThan(aside);
});

// `identifier()` refuses such a name, so no entity has one: a snapshot written by hand can.
test('unit · db · a quote in the name of a view`s index is read as Postgres reads it', () => {
  const { up } = generateMigration({
    entities: [
      indexed('notes', ['id', 'title']),
      indexed('posts', ['id', 'title'], 'shared_idx'),
      { ...indexed('totals', ['id']), view: { sql: 'select id from notes', materialized: true } },
    ],
    current: {
      ...snapshotOf([indexed('notes', ['id', 'title'], 'shared_idx'), indexed('posts', ['id'])]),
      views: [
        {
          name: 'totals',
          materialized: true,
          create: [
            'create materialized view "totals" as select id from notes;',
            'CREATE UNIQUE INDEX shared_idx_WAS on "totals" ("id");',
            'create index "shared_idx""_was" on "totals" ("id");',
          ],
        },
      ],
    },
    name: 'move the index',
  });
  expect(up).toContain('alter index "shared_idx" rename to "shared_idx_was2";');
});

// The index of a UNIQUE constraint renames that too, and a constraint's name is one per table.
test('unit · db · an index is not put aside under a name that a constraint of its table has', () => {
  const recorded = snapshotOf([
    indexed('posts', ['a'], 'shared_key', { unique: true }),
    indexed('notes', ['b']),
  ]);
  const checks = [{ name: 'shared_key_was', expression: `a <> ''` }];
  const { up } = generateMigration({
    entities: [indexed('posts', ['a']), indexed('notes', ['b'], 'shared_key', { unique: true })],
    current: {
      ...recorded,
      tables: recorded.tables.map((table) =>
        table.name === 'posts' ? { ...table, checks } : table,
      ),
    },
    name: 'move',
  });
  expect(up).toContain('alter index "shared_key" rename to "shared_key_was2";');
});

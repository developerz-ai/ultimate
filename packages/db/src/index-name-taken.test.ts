// A name that is taken where the renames of a migration run: no index is renamed onto it, and one that
// has a name something new takes is put aside first. The embedded engine has the last word.

import { expect, test } from 'bun:test';
import type { EntityDescriptionLike } from './entity-shape';
import { generateMigration, snapshotOf } from './generate';
import { pgliteClient } from './pglite';
import { indexed, textColumn, uuidColumn } from './rolling-fixture';
import { raw } from './sql';
import { statementsOf } from './statement-split';
import { withTransaction } from './transaction';

const PGLITE_BOOT_MS = 60_000;

// Dropped later in the same migration, a table has its name still where the index would take it.
test.each(['headline_idx', 'headline_idx_was'])(
  'embedded · an index named after a renamed column is built where a table that goes had its name: %s',
  async (taken) => {
    const client = pgliteClient();
    try {
      const send = async (script: string): Promise<void> => {
        for (const statement of statementsOf(script)) await client.execute(raw(statement));
      };
      const names = async (): Promise<readonly string[]> =>
        (
          await client.query<{ name: string }>(
            raw(
              "select relname::text as name from pg_class where relnamespace = 'public'::regnamespace and relname !~ '_pkey$' and relname !~ '^x_' order by 1",
            ),
          )
        ).map((row) => row.name);
      const before = [
        indexed('posts', ['title'], 'title_idx'),
        indexed('tags', ['a'], 'tags_idx'),
        indexed(taken, ['b']),
      ];
      const after = [
        indexed('posts', ['headline'], 'headline_idx'),
        // Its own index has the name of the other one, so that goes aside too.
        indexed('tags', ['a'], 'title_idx'),
      ];
      await send(generateMigration({ entities: before, name: 'first' }).up);
      await send(`insert into posts (id, title) values (gen_random_uuid(), 'kept')`);
      const step = generateMigration({
        entities: after,
        current: snapshotOf(before),
        name: 'rename title to headline',
        rollingUnsafe: true,
        allowDestructive: true,
      });
      await withTransaction(
        async (tx) => {
          for (const statement of statementsOf(step.up)) await tx.execute(raw(statement));
        },
        { client },
      );
      await send(step.followUp?.up ?? '');
      expect(await names()).toEqual(['headline_idx', 'posts', 'tags', 'title_idx']);
      expect(await client.query(raw('select headline from posts'))).toEqual([{ headline: 'kept' }]);
      await send(step.followUp?.down ?? '');
      await send(step.down);
      expect(await names()).toEqual(['posts', 'tags', 'tags_idx', 'title_idx']);
    } finally {
      await client.close();
    }
  },
  PGLITE_BOOT_MS,
);

test('unit · db · an index is renamed onto no name that a view or another table`s index has', () => {
  for (const [other, views] of [
    [indexed('notes', ['b'], 'headline_idx'), []],
    [
      indexed('notes', ['b']),
      [{ name: 'headline_idx', create: ['create view "headline_idx" as select 1;'] }],
    ],
  ] as const) {
    const before = [indexed('posts', ['title'], 'title_idx'), other];
    const { up, followUp } = generateMigration({
      entities: [indexed('posts', ['headline'], 'headline_idx')],
      current: { ...snapshotOf(before), views },
      name: 'rename title to headline',
      rollingUnsafe: true,
      allowDestructive: true,
    });
    const renames = up.split('\n').filter((line) => line.startsWith('alter index'));
    // The other table`s index is put aside first, and only a name that is free is taken.
    expect(renames).toEqual(
      views.length === 0
        ? [
            'alter index "headline_idx" rename to "headline_idx_was";',
            'alter index "title_idx" rename to "headline_idx";',
          ]
        : [],
    );
    expect(followUp?.up.includes('"headline_idx" on "posts"') ?? false).toBe(views.length > 0);
  }
});

// The unique index may be a constraint's, and a rename onto the key's name is `42710` then.
test('unit · db · an index is renamed onto no name that a foreign key of its table has', () => {
  const unique = { unique: true } as const;
  const recorded = snapshotOf([indexed('posts', ['title'], 'title_key', unique)]);
  const { up, followUp } = generateMigration({
    entities: [indexed('posts', ['headline'], 'headline_key', unique)],
    current: {
      ...recorded,
      tables: recorded.tables.map((table) => ({
        ...table,
        foreignKeys: [
          {
            name: 'headline_key',
            columns: ['title'],
            referencedTable: 'posts',
            referencedColumns: ['title'],
            onDelete: null,
          },
        ],
      })),
    },
    name: 'rename title to headline',
    rollingUnsafe: true,
  });
  expect(up).toContain('drop constraint "headline_key"');
  expect(up).not.toContain('alter index');
  expect(followUp?.up).toContain('"headline_key" on "posts"');
});

// The old UNIQUE would have the CHECK's name when `add constraint` asks for it: `42710`.
test('unit · db · an index is renamed onto no name that a new CHECK of its table takes', () => {
  const unique = { unique: true } as const;
  const checked = (column: string): EntityDescriptionLike => ({
    ...indexed('posts', [column], `posts_${column}_check`, unique),
    columns: [
      uuidColumn('id', { primaryKey: true }),
      textColumn(column, { check: `${column} <> ''` }),
    ],
  });
  const moved = generateMigration({
    entities: [checked('a'), indexed('notes', ['b'], 'shared_key', unique)],
    current: snapshotOf([indexed('posts', ['a'], 'shared_key', unique), indexed('notes', ['b'])]),
    name: 'move',
  });
  expect(moved.up).toContain('alter index "shared_key" rename to "shared_key_was";');
  const renamed = generateMigration({
    entities: [checked('headline')],
    current: snapshotOf([indexed('posts', ['title'], 'title_key', unique)]),
    name: 'rename title to headline',
    rollingUnsafe: true,
  });
  expect(renamed.up).toContain('add constraint "posts_headline_check" check');
  expect(renamed.up).not.toContain('alter index');
});

test('unit · db · two indexes that are one to their table get one new name and one put aside', () => {
  const [one, two] = [indexed('posts', ['a'], 'one_idx'), indexed('posts', ['a'], 'two_idx')];
  const { up } = generateMigration({
    entities: [
      indexed('posts', ['a'], 'posts_a_idx'),
      { ...indexed('notes', ['a']), indexes: [...one.indexes, ...two.indexes] },
    ],
    current: snapshotOf([
      { ...one, indexes: [...one.indexes, ...two.indexes] },
      indexed('notes', ['a']),
    ]),
    name: 'move both',
  });
  expect(up).toContain('alter index "one_idx" rename to "posts_a_idx";');
  expect(up).toContain('alter index "two_idx" rename to "two_idx_was";');
});

// A new table, or a new view, takes a name as an index does: it was `42P07` over the index that had it.
test.each([false, true])(
  'unit · db · an index that leaves gives its name to a new relation (a view: %p)',
  (isView) => {
    const named = {
      ...indexed('shared_idx', ['id']),
      ...(isView ? { view: { sql: 'select id from notes' } } : {}),
    };
    const { up } = generateMigration({
      entities: [indexed('notes', ['id', 'title']), named],
      current: snapshotOf([indexed('notes', ['id', 'title'], 'shared_idx')]),
      name: 'move the name',
    });
    const aside = up.indexOf('alter index "shared_idx" rename to "shared_idx_was";');
    expect(aside).toBeGreaterThanOrEqual(0);
    expect(up.indexOf(`create ${isView ? 'view' : 'table'} "shared_idx"`)).toBeGreaterThan(aside);
  },
);

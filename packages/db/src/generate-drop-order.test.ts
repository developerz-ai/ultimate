// Dropping a table another entity still references: the ORDER the statements come out in.
// Split from `generate.test.ts` at the 500-line ceiling, along the seam it already drew — that
// file asks what `x db gen` writes for one table, this one asks what it writes when two tables
// have to come down in a particular order or not at all.

import { describe, expect, test } from 'bun:test';
import type {
  ColumnDescriptionLike,
  EntityDescriptionLike,
  IndexDescriptionLike,
} from './entity-shape';
import { unrestorableNote } from './foreign-key';
import { generateMigration, snapshotOf } from './generate';
import type { SchemaDescription } from './introspect';
import { tableOf, textColumn } from './rolling-fixture';

const column = (
  name: string,
  overrides: Partial<ColumnDescriptionLike> = {},
): ColumnDescriptionLike => ({
  property: name,
  column: name,
  kind: 'text',
  notNull: false,
  primaryKey: false,
  unique: false,
  hasDefault: false,
  check: null,
  references: null,
  ...overrides,
});

const index = (
  name: string,
  columns: readonly string[],
  overrides: Partial<IndexDescriptionLike> = {},
): IndexDescriptionLike => ({
  name,
  columns,
  unique: false,
  where: null,
  order: null,
  ...overrides,
});

const slugKey = index('posts_slug_key', ['slug'], { unique: true });

const posts = (columns: readonly ColumnDescriptionLike[]): EntityDescriptionLike => ({
  name: 'Post',
  table: 'posts',
  primaryKey: ['id'],
  columns,
  indexes: [slugKey],
});

const at = new Date('2026-07-26T12:00:00.000Z');

// The migration aborted mid-file during the release phase, the ledger recorded nothing, and the
// `down` is `-- cannot be restored` — so there was nothing to reverse either.
describe('dropping a referenced table', () => {
  const authors: EntityDescriptionLike = {
    name: 'Author',
    table: 'authors',
    primaryKey: ['id'],
    columns: [column('id', { kind: 'uuid', primaryKey: true, notNull: true })],
    indexes: [],
  };
  const linked = posts([
    column('id', { kind: 'uuid', primaryKey: true, notNull: true }),
    column('author_id', { kind: 'uuid', references: 'authors.id' }),
  ]);

  test('drops the surviving table constraint BEFORE the table it points at', () => {
    const before = snapshotOf([authors, linked]);
    const migration = generateMigration({
      // `posts` survives and keeps the column, but the `references()` went with the entity.
      entities: [
        posts([
          column('id', { kind: 'uuid', primaryKey: true, notNull: true }),
          column('author_id', { kind: 'uuid' }),
        ]),
      ],
      current: before,
      name: 'drop authors',
      now: at,
      allowDestructive: true,
      rollingUnsafe: true,
    });

    const drop = migration.up.indexOf('drop constraint "posts_author_id_fkey"');
    const table = migration.up.indexOf('drop table "authors";');
    expect(drop).toBeGreaterThanOrEqual(0);
    expect(table).toBeGreaterThanOrEqual(0);
    expect(drop).toBeLessThan(table);
  });

  test('a dropped COLUMN takes its key with it — no drop constraint before the drop table', () => {
    // The column is gone, so `drop column` already removed the constraint: a `drop constraint`
    // after that statement is `42704` on one that no longer exists.
    const migration = generateMigration({
      entities: [posts([column('id', { kind: 'uuid', primaryKey: true, notNull: true })])],
      current: snapshotOf([authors, linked]),
      name: 'drop authors',
      now: at,
      allowDestructive: true,
      rollingUnsafe: true,
    });

    expect(migration.up).not.toContain('drop constraint');
    // Presence first: `indexOf` answers -1 for a needle it never found, and -1 is less than
    // every real index — so a `drop column` that stopped being emitted would read as ordered.
    expect(migration.up).toContain('drop column "author_id"');
    expect(migration.up.indexOf('drop column "author_id"')).toBeLessThan(
      migration.up.indexOf('drop table "authors";'),
    );
  });

  test('drops the referencing table before the referenced one, whatever the alphabet says', () => {
    const before = snapshotOf([authors, linked]);
    const migration = generateMigration({
      entities: [],
      current: before,
      name: 'drop both',
      now: at,
      allowDestructive: true,
      rollingUnsafe: true,
    });

    // "authors" sorts first and is the PARENT: dropped first it is 2BP01.
    // Presence first — a missing child drop is -1, which reads as "ordered first".
    expect(migration.up).toContain('drop table "posts";');
    expect(migration.up.indexOf('drop table "posts";')).toBeLessThan(
      migration.up.indexOf('drop table "authors";'),
    );
  });

  test('a still-declared reference to a dropped table is dropped, never left dangling', () => {
    // The entity still says `references('authors.id')` while the authors entity is gone. The
    // constraint cannot survive the table, so it goes with it — and the `down` says so rather
    // than emitting an `add constraint` against a table no `down` can restore.
    const before = snapshotOf([authors, linked]);
    const migration = generateMigration({
      entities: [linked],
      current: before,
      name: 'drop authors',
      now: at,
      allowDestructive: true,
      rollingUnsafe: true,
    });

    expect(migration.up).toContain('drop constraint "posts_author_id_fkey"');
    expect(migration.up.indexOf('drop constraint "posts_author_id_fkey"')).toBeLessThan(
      migration.up.indexOf('drop table "authors";'),
    );
    expect(migration.down).not.toContain('add constraint "posts_author_id_fkey"');
    // And the note it gets instead is `foreign-key.ts`'s ONE text. `retype-keys.ts` says the
    // same thing about the same failed rollback and used to spell it differently, so an
    // operator read whichever module emitted last.
    expect(migration.down).toContain(unrestorableNote('posts', 'posts_author_id_fkey', 'authors'));
  });

  test('without --allow-destructive it refuses, naming a table and the flag', () => {
    let thrown: unknown;
    try {
      generateMigration({
        entities: [],
        current: snapshotOf([authors, linked]),
        name: 'drop both',
        now: at,
      });
    } catch (error) {
      thrown = error;
    }
    const error = thrown as { code: string; cause: string; fix: string };
    expect(error.code).toBe('X_MIGRATION_IRREVERSIBLE');
    // The child, because the refusal walks the same order the drops would run in.
    expect(error.cause).toBe('dropping table "posts" discards every row and cannot be undone');
    expect(error.fix).toContain('--allow-destructive');
  });

  // The whole name was replaced by `drop posts`, and a column retired before is dropped unasked.
  test('the line that drops a table instead keeps what the name says of every other', () => {
    const posts = tableOf('posts', [textColumn('body')]);
    const retired = generateMigration({
      entities: [posts, tableOf('notes', [], { retired: ['title'] })],
      current: snapshotOf([posts, tableOf('notes', [textColumn('title')])]),
      name: 'retire title',
      now: at,
    }).snapshot;
    const run = (name: string) =>
      generateMigration({
        entities: [
          { ...posts, name: 'articles', table: 'articles' },
          tableOf('notes', [textColumn('headline')]),
        ],
        current: retired,
        name,
        now: at,
        allowDestructive: true,
        rollingUnsafe: true,
      });
    const refusal = (name: string): { cause: string; fix: string } => {
      try {
        run(name);
      } catch (error) {
        return error as { cause: string; fix: string };
      }
      return expect.unreachable('a table the name calls renamed was dropped');
    };
    for (const name of [
      'rename posts to articles, notes.title to headline',
      'rename notes.title to headline, posts to articles',
      // To a table that no entity has: a slip, and no consent to lose the rows.
      'rename notes.title to headline, posts to artcles',
    ]) {
      const { fix } = refusal(name);
      const said = /x db gen "([^"]+)" --allow-destructive --rolling-unsafe/.exec(fix)?.[1] ?? '';
      expect(said).toBe('rename notes.title to headline, drop posts');
      const { up } = run(said);
      expect(up).toContain('alter table "notes" rename column "title" to "headline";');
      expect(up).toContain('drop table "posts";');
      expect(fix).toContain("table: 'posts'");
    }
  });

  // Renaming an entity's table reads as one table gone and one new. The refusal printed only
  // `--allow-destructive`, which deletes every row under the old name.
  test('a table that arrives with the columns of the one that left: the fix that keeps the rows is first', () => {
    const refusalFor = (
      arriving: EntityDescriptionLike,
      current: SchemaDescription = snapshotOf([authors, linked]),
    ): { cause: string; fix: string } => {
      try {
        generateMigration({
          entities: [authors, arriving],
          current,
          name: 'new wording',
          now: at,
        });
      } catch (error) {
        return error as { cause: string; fix: string };
      }
      return expect.unreachable('a dropped table was not refused');
    };
    const renamed = refusalFor({ ...linked, name: 'Article', table: 'articles' });
    expect(renamed.cause).toContain('"articles" is new in the same step with the same columns');
    expect(renamed.fix).toStartWith("table: 'posts'   # in entity('Article', …)");
    expect(renamed.fix).toContain('--allow-destructive');
    // A retired column is still in the database and in no entity: it says nothing about a rename.
    const before = snapshotOf([authors, linked]);
    const retired: SchemaDescription = {
      ...before,
      tables: before.tables.map((table) =>
        table.name === 'posts'
          ? {
              ...table,
              columns: table.columns.map((each, at) =>
                at === table.columns.length - 1 ? { ...each, name: 'legacy', retired: true } : each,
              ),
            }
          : table,
      ),
    };
    expect(refusalFor({ ...linked, name: 'Article', table: 'articles' }, retired).fix).toStartWith(
      "table: 'posts'",
    );
    // A new table of its own is no rename: the plain refusal, as before.
    const other = refusalFor({
      name: 'Tag',
      table: 'tags',
      primaryKey: ['slug'],
      columns: [column('slug', { primaryKey: true, notNull: true })],
      indexes: [],
    });
    expect(other.cause).toBe('dropping table "posts" discards every row and cannot be undone');
    expect(other.fix).toStartWith('x db gen ');
  });

  // `rename a to b` answers for a column. Under the flag the same words dropped the table.
  test('a table the migration`s name calls renamed is refused, --allow-destructive or not', () => {
    const [slug] = linked.columns;
    const articles = {
      ...linked,
      name: 'Article',
      table: 'articles',
      columns: [slug ?? column('id')],
    };
    const generate = (name: string) =>
      generateMigration({
        entities: [authors, { ...articles, indexes: [] }],
        current: snapshotOf([authors, linked]),
        name,
        now: at,
        allowDestructive: true,
      });
    let refused: { code?: string; cause?: string; fix?: string } = {};
    try {
      generate('rename posts to articles');
    } catch (error) {
      refused = error as typeof refused;
    }
    expect(refused.code).toBe('X_MIGRATION_IRREVERSIBLE');
    expect(refused.cause).toContain('the name of this migration calls it a rename');
    expect(refused.fix).toStartWith("table: 'posts'   # in entity('Article', …)");
    expect(refused.fix).toContain('x db gen "drop posts" --allow-destructive');
    // A slip in the new name, or a clause that is not finished, is no consent to lose the rows.
    for (const name of ['rename posts to artcles', 'rename posts articles', 'rename the button']) {
      expect(() => generate(name)).toThrow('asks for a rename, and says no new table');
    }
    // Any other name, the one the fix prints included, is the consent it was.
    for (const name of ['drop posts', 'new wording', 'drop the old table'])
      expect(generate(name).up).toContain('drop table "posts";');
  });

  test('the refusal of a table`s drop keeps the --rolling-unsafe a rename beside it needs', () => {
    const [slug] = linked.columns;
    const lone = { ...linked, columns: [slug ?? column('id')], indexes: [] };
    const named = (name: string) => ({ ...authors, columns: [column('id'), column(name)] });
    const generate = (allowDestructive: boolean, name = 'rename title to headline') =>
      generateMigration({
        entities: [named('headline')],
        current: snapshotOf([named('title'), lone]),
        name,
        now: at,
        rollingUnsafe: true,
        allowDestructive,
      });
    let fix = '';
    try {
      generate(false);
    } catch (error) {
      fix = (error as { fix: string }).fix;
    }
    expect(fix).toStartWith(
      'x db gen "rename title to headline" --allow-destructive --rolling-unsafe',
    );
    expect(generate(true).up).toContain('rename column "title" to "headline";');
  });

  test('a self-referencing table needs no constraint drop of its own', () => {
    const tree: EntityDescriptionLike = {
      name: 'Node',
      table: 'nodes',
      primaryKey: ['id'],
      columns: [
        column('id', { kind: 'uuid', primaryKey: true, notNull: true }),
        column('parent_id', { kind: 'uuid', references: 'nodes.id' }),
      ],
      indexes: [],
    };
    const migration = generateMigration({
      entities: [],
      current: snapshotOf([tree]),
      name: 'drop nodes',
      now: at,
      allowDestructive: true,
      rollingUnsafe: true,
    });

    expect(migration.up).toContain('drop table "nodes";');
    expect(migration.up).not.toContain('drop constraint');
  });
});

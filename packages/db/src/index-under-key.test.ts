// Pins a row of wiki/Known-Gaps.md: a unique index that a foreign key uses cannot change its shape in
// one migration. When the first test here goes red because the gap was closed, that row goes too.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { EntityDescriptionLike, IndexDescriptionLike } from './entity-shape';
import { generateMigration, snapshotOf } from './generate';
import { LEDGER_TABLE, type Migration, migrate } from './migrate';
import { pgliteClient } from './pglite';
import { tableOf, textColumn } from './rolling-fixture';
import { raw } from './sql';

const PGLITE_BOOT_MS = 60_000;

const OLD: IndexDescriptionLike = {
  name: 'posts_a_key',
  columns: ['a'],
  unique: true,
  where: null,
  order: null,
};
const WIDE: IndexDescriptionLike = { ...OLD, name: 'posts_a_wide_key', include: ['z'] };

const BOTH = ['posts_a_key (a)', 'posts_a_wide_key (a) INCLUDE (z)'];

const posts = (...indexes: readonly IndexDescriptionLike[]): EntityDescriptionLike =>
  tableOf('posts', [textColumn('a'), textColumn('z')], { indexes });
/** Its one column points at `posts.a`, which only a unique index there makes a key. */
const tags = tableOf('tags', [{ ...textColumn('c'), references: 'posts.a' }]);

describe('embedded · a unique index under a foreign key', () => {
  const client = pgliteClient();
  afterAll(() => client.close());

  let shipped: Migration[] = [];
  /** What `x db gen` writes for `after`, run as `x db migrate` runs it, the index step apart. */
  const applied = async (after: EntityDescriptionLike, before?: EntityDescriptionLike) => {
    const step = generateMigration({
      entities: [after, tags],
      ...(before === undefined ? {} : { current: snapshotOf([before, tags]) }),
      name: 'posts',
      now: new Date(Date.UTC(2026, 11, 27, shipped.length)),
    });
    shipped.push(step, ...(step.followUp === undefined ? [] : [step.followUp]));
    await migrate({ migrations: shipped, appVersion: 'test', client });
  };
  /** Each with its columns, `include` and all: a name says nothing of the shape. */
  const uniques = async (): Promise<readonly string[]> =>
    (
      await client.query<{ name: string }>(
        raw(
          `select regexp_replace(pg_get_indexdef(indexrelid), '^.* INDEX (\\S+) .* btree ', '\\1 ') as name from pg_index where indrelid = 'posts'::regclass and indisunique and indisvalid and not indisprimary order by 1`,
        ),
      )
    ).map((row) => row.name);
  const usedByTheKey = async (): Promise<string | undefined> =>
    (
      await client.one<{ name: string }>(
        raw(
          `select conindid::regclass::text as name from pg_constraint where conrelid = 'tags'::regclass and contype = 'f'`,
        ),
      )
    )?.name;

  beforeEach(async () => {
    await client.execute(raw(`drop table if exists tags, posts, ${LEDGER_TABLE}`));
    shipped = [];
    await applied(posts(OLD));
  }, PGLITE_BOOT_MS);

  test('a unique index that a foreign key uses keeps its old shape, since its drop is refused', async () => {
    await expect(applied(posts(WIDE), posts(OLD))).rejects.toMatchObject({
      meta: { sqlState: '2BP01' },
    });
    // The new one is built by then, and no migration is recorded that did it.
    expect(await uniques()).toEqual(BOTH);
    expect(await usedByTheKey()).toBe('posts_a_key');
    // So a second run stops there again. With that migration deleted and both indexes declared, the
    // same database goes on.
    await expect(
      migrate({ migrations: shipped, appVersion: 'test', client }),
    ).rejects.toMatchObject({ meta: { sqlState: '2BP01' } });
    shipped = shipped.slice(0, 1);
    await applied(posts(OLD, WIDE), posts(OLD));
    expect(await uniques()).toEqual(BOTH);
    expect(await usedByTheKey()).toBe('posts_a_key');
  });

  test('a new index declared beside the old one goes through, and the foreign key stays', async () => {
    await applied(posts(OLD, WIDE), posts(OLD));
    expect(await uniques()).toEqual(BOTH);
    expect(await usedByTheKey()).toBe('posts_a_key');
  });
});

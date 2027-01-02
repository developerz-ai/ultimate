// The two things a swap of a unique index under foreign keys may not take for its own: an index that
// has the name it builds under, and a key somebody left `not valid`. What `x db gen` writes, run as
// `x db migrate` runs it, on a real engine. The swap itself: `index-under-key.test.ts`.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { EntityDescriptionLike, IndexDescriptionLike } from './entity-shape';
import { type GeneratedMigration, generateMigration, snapshotOf } from './generate';
import { stagingNameFor } from './key-swap';
import { LEDGER_TABLE, type Migration, migrate, rollback } from './migrate';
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
const posts = (index: IndexDescriptionLike): EntityDescriptionLike =>
  tableOf('posts', [textColumn('a'), textColumn('b'), textColumn('z')], { indexes: [index] });
const tags = tableOf('tags', [{ ...textColumn('c'), references: 'posts.a' }]);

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

describe('embedded · what a swap leaves alone', () => {
  const client = pgliteClient();
  afterAll(() => client.close());

  let shipped: Migration[] = [];
  const apply = async (migration: GeneratedMigration): Promise<void> => {
    shipped.push(...stepsOf(migration));
    await migrate({ migrations: shipped, appVersion: 'test', client });
  };

  /** Every unique index of `posts` but its key, with its columns: a name says no shape. */
  const uniques = async (): Promise<readonly string[]> =>
    (
      await client.query<{ name: string }>(
        raw(
          `select regexp_replace(pg_get_indexdef(indexrelid), '^.* INDEX (\\S+) .* btree ', '\\1 ') as name from pg_index where indrelid = 'posts'::regclass and indisunique and not indisprimary order by 1`,
        ),
      )
    ).map((row) => row.name);

  beforeEach(async () => {
    await client.execute(raw(`drop table if exists tags, posts, ${LEDGER_TABLE}`));
    shipped = [];
  }, PGLITE_BOOT_MS);

  test(
    'an index no migration knows is not taken for the one to build, whatever it is over',
    async () => {
      const wide = { ...OLD, include: ['z'] };
      for (const [after, ours] of [
        [wide, 'posts_a_key (a) INCLUDE (z)'],
        [{ ...OLD, include: ['b'] }, 'posts_a_key (a) INCLUDE (b)'],
      ] as const) {
        await client.execute(raw(`drop table if exists tags, posts, ${LEDGER_TABLE}`));
        shipped = [];
        await apply(gen([posts(OLD), tags], undefined, 0));
        // By hand, and what a migration to `wide` that was deleted after it failed has left.
        await client.execute(raw('create unique index posts_a_key_next on posts (a)'));
        const left = stagingNameFor(wide, new Set());
        if (after !== wide) {
          await client.execute(raw(`create unique index ${left} on posts (a) include (z)`));
        }
        const change = gen([posts(after), tags], [posts(OLD), tags], 1);
        await apply(change);
        expect(await uniques()).toContain(ours);
        expect(await uniques()).toContain('posts_a_key_next (a)');
        await rollback({ migrations: shipped, client, steps: stepsOf(change).length });
        expect(await uniques()).toContain('posts_a_key (a)');
      }
    },
    PGLITE_BOOT_MS,
  );

  test.each([
    ['its own name', { ...OLD, include: ['z'] }, 'id'],
    ['its own name, the column being the primary key', { ...OLD, include: ['z'] }, 'a'],
    ['another name', WIDE, 'id'],
    ['another name, the column being the primary key', WIDE, 'a'],
  ])(
    'a key somebody left NOT VALID is not read, though its rows pass: %s',
    async (_name, shape, primary) => {
      const at = (index: IndexDescriptionLike) => ({ ...posts(index), primaryKey: [primary] });
      await apply(gen([at(OLD), tags], undefined, 0));
      await client.execute(raw('create table old_tags (c text)'));
      await client.execute(
        raw(
          'alter table old_tags add constraint legacy foreign key (c) references posts (a) not valid',
        ),
      );
      const validated = async () =>
        Object.fromEntries(
          (
            await client.query<{ name: string; ok: boolean }>(
              raw(
                `select conname as name, convalidated as ok from pg_constraint where confrelid = 'posts'::regclass and contype = 'f'`,
              ),
            )
          ).map(({ name, ok }) => [name, ok]),
        );
      try {
        const change = gen([at(shape), tags], [at(OLD), tags], 1);
        await apply(change);
        expect(await validated()).toEqual({ legacy: false, tags_c_fkey: true });
        await rollback({ migrations: shipped, client, steps: stepsOf(change).length });
        expect(await validated()).toEqual({ legacy: false, tags_c_fkey: true });
      } finally {
        await client.execute(raw('drop table old_tags'));
      }
    },
    PGLITE_BOOT_MS,
  );
});

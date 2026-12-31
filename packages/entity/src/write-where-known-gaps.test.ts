// What `wiki/Known-Gaps.md` says a filtered write still does. Closing the gap turns its test red,
// and the row there is what to edit with it.

import { afterAll, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { text, uuid } from './columns';
import { database, memoryDriver } from './database';
import { entity } from './entity';
import { clearRegistry } from './registry';

const pages = entity('write_where_gap_pages', {
  columns: { id: uuid().primaryKey(), parent: text({ max: 10 }).nullable() },
});

afterAll(() => {
  clearRegistry();
});

const seeded = async () => {
  const db = database({ pages }, { driver: memoryDriver() });
  await db.pages.insert({ id: '00000000-0000-7000-8000-0000000000d1', parent: 'home' });
  await db.pages.insert({ id: '00000000-0000-7000-8000-0000000000d2', parent: null });
  return db;
};

test('known gap: a list holding undefined deletes the rows where the column is empty', async () => {
  const db = await seeded();
  const nobody: string | undefined = undefined;
  expect(
    await db.pages.andWhere('parent', 'in', [nobody] as unknown as readonly string[]).deleteAll(),
  ).toBe(1);
  expect((await db.pages.limit(10).all()).map((row) => row.parent)).toEqual(['home']);
});

test('the same value outside a list is refused, and nothing is deleted', async () => {
  const db = await seeded();
  const refused = await db.pages
    .andWhere('parent', 'eq', undefined as unknown as string)
    .deleteAll()
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(isUltimateError(refused) ? refused.code : refused).toBe('X_WRITE_UNFILTERED');
  expect(await db.pages.limit(10).all()).toHaveLength(2);
});

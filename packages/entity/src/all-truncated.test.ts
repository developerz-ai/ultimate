// `.all()` answers one page. When a next page existed and the chain never said `.limit(n)`, it
// refuses — `X_ENTITY_ALL_TRUNCATED`, in every environment, naming the caller's line and both ways
// out — instead of answering a page that reads like the whole set.

import { afterAll, describe, expect, test } from 'bun:test';
import { assertTruncatedAll } from './all-truncated';
import { text, uuid } from './columns';
import { database, memoryDriver } from './database';
import { entity } from './entity';
import { DEFAULT_PAGE_SIZE } from './plan';
import { clearRegistry } from './registry';

afterAll(() => clearRegistry());

const refusal = (run: () => unknown): { code?: string; cause?: string; fix?: string } => {
  try {
    run();
  } catch (error) {
    return error as { code?: string; cause?: string; fix?: string };
  }
  return expect.unreachable('a dropped cursor must refuse');
};

describe('assertTruncatedAll', () => {
  test('a dropped cursor refuses, naming the entity and both ways out', () => {
    const error = refusal(() => assertTruncatedAll('posts', 'cursor-2', false));
    expect(error.code).toBe('X_ENTITY_ALL_TRUNCATED');
    expect(error.cause).toContain('posts');
    expect(error.cause).toContain('.inBatches(');
    expect(error.cause).toContain(`.limit(${DEFAULT_PAGE_SIZE})`);
    expect(error.fix).toContain('x verify --only boundaries --json');
  });

  test('no next page, or a chain that said .limit(n), answers its page', () => {
    expect(() => assertTruncatedAll('posts', null, false)).not.toThrow();
    expect(() => assertTruncatedAll('posts', 'cursor-2', true)).not.toThrow();
  });
});

describe('.all() on a chain', () => {
  const notes = entity('truncated_notes', {
    columns: { id: uuid().primaryKey(), title: text({ max: 20 }) },
  });
  const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

  test('one row past the default refuses at the caller; .limit(n) and an exact page do not', async () => {
    const db = database({ notes }, { driver: memoryDriver() });
    await db.notes.insertAll(
      Array.from({ length: DEFAULT_PAGE_SIZE }, (_, n) => ({ id: id(n), title: `n${n}` })),
    );
    expect(await db.notes.where({}).all()).toHaveLength(DEFAULT_PAGE_SIZE);
    await db.notes.insert({ id: id(DEFAULT_PAGE_SIZE), title: 'last' });
    let error: { code?: string; cause?: string } = {};
    try {
      await db.notes.where({}).all();
      expect.unreachable('a bare .all() past one page must refuse');
    } catch (thrown) {
      error = thrown as { code?: string; cause?: string };
    }
    expect(error.code).toBe('X_ENTITY_ALL_TRUNCATED');
    // The caller's line — this file — never a frame inside the entity package's own chain.
    expect(error.cause).toMatch(/all-truncated\.test\.ts:\d+:\d+/);
    expect(await db.notes.where({}).limit(10).all()).toHaveLength(10);
  });
});

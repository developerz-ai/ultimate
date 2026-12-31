// A chain's filtered write over a predicate TREE bounds exactly what its read would — never more. An
// empty `and` holds for every row, and so does an `or` with such an arm: neither may be the only
// thing standing between `deleteAll()` and the tenant's whole table. And an `undefined` value is a
// bug at its line wherever it sits in a group, as it is at the top.

import { afterAll, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { text, uuid } from './columns';
import { database, memoryDriver } from './database';
import { entity } from './entity';
import { clearRegistry } from './registry';

const notes = entity('write_where_tree_notes', {
  columns: { id: uuid().primaryKey(), postId: uuid(), kind: text({ max: 10 }) },
});

afterAll(() => {
  clearRegistry();
});

const POST = '00000000-0000-7000-8000-0000000000b1';
const OTHER = '00000000-0000-7000-8000-0000000000b2';

const seeded = async () => {
  const db = database({ notes }, { driver: memoryDriver() });
  await db.notes.insert({ id: '00000000-0000-7000-8000-0000000000c1', postId: POST, kind: 'a' });
  await db.notes.insert({ id: '00000000-0000-7000-8000-0000000000c2', postId: OTHER, kind: 'b' });
  return db;
};

const codeOf = async (work: () => Promise<unknown>): Promise<string> => {
  try {
    await work();
    return 'resolved';
  } catch (error) {
    return isUltimateError(error) ? error.code : `uncoded: ${String(error)}`;
  }
};

describe('a filtered write over a tree refuses one that bounds nothing', () => {
  for (const [name, node] of [
    ['an empty and', { and: [] }],
    ['an or with an empty-and arm', { or: [{ and: [] }] }],
    ['an and of empty groups', { and: [{ and: [] }, { or: [{ and: [] }] }] }],
  ] as const) {
    test(`${name}: deleteAll and updateAll are X_WRITE_UNFILTERED, and nothing moves`, async () => {
      const db = await seeded();
      expect(await codeOf(() => db.notes.andWhereNode(node).deleteAll())).toBe(
        'X_WRITE_UNFILTERED',
      );
      expect(await codeOf(() => db.notes.andWhereNode(node).updateAll({ kind: 'z' }))).toBe(
        'X_WRITE_UNFILTERED',
      );
      expect((await db.notes.limit(10).all()).map((row) => row.kind).sort()).toEqual(['a', 'b']);
    });
  }

  test('an empty or bounds the write to no row — it is allowed, and deletes nothing', async () => {
    const db = await seeded();
    expect(await db.notes.andWhereNode({ or: [] }).deleteAll()).toBe(0);
    expect(await db.notes.limit(10).all()).toHaveLength(2);
  });

  test('a real group still writes exactly its rows', async () => {
    const db = await seeded();
    const node = { or: [{ column: 'postId', op: 'eq', value: POST }] } as const;
    expect(await db.notes.andWhereNode(node).deleteAll()).toBe(1);
  });
});

describe('a filtered write over a none hop is refused, and nothing moves', () => {
  const same = { column: 'id', entity: notes.$name, target: 'id' } as const;
  const none = { none: same, where: [{ column: 'kind', op: 'eq', value: 'a' }] } as const;
  for (const [name, node] of [
    ['alone', none],
    ['with no filter of its own', { none: same, where: [] }],
    ['in an or', { or: [{ column: 'kind', op: 'eq', value: 'b' }, none] }],
    ['in an and', { and: [none] }],
    ['under a via', { via: same, where: [none] }],
    ['in an or under a via', { via: same, where: [{ or: [none] }] }],
  ] as const) {
    test(name, async () => {
      const db = await seeded();
      const chain = () => db.notes.where({ postId: OTHER }).andWhereNode(node);
      expect(await codeOf(() => chain().count())).toBe('resolved');
      expect(await codeOf(() => chain().deleteAll())).toBe('X_WRITE_UNFILTERED');
      expect(await codeOf(() => chain().updateAll({ kind: 'z' }))).toBe('X_WRITE_UNFILTERED');
      expect((await db.notes.limit(10).all()).map((row) => row.kind).sort()).toEqual(['a', 'b']);
    });
  }

  test('the fix reads the refused chain, then writes by key', async () => {
    const db = await seeded();
    const refused: unknown = await db.notes
      .andWhereNode(none)
      .deleteAll()
      .catch((error: unknown) => error);
    const fix = isUltimateError(refused) ? refused.fix : expect.unreachable('it was written');
    expect(fix).toStartWith(`db.${notes.$name}.where(…).inBatches(1000)   # `);
    expect(fix).toContain(`db.${notes.$name}.where({ id }).deleteAll()`);
  });
});

describe('an undefined value inside a group is refused, as at the top', () => {
  test('and: [postId neq undefined] does not update every row', async () => {
    const db = await seeded();
    const node = { and: [{ column: 'postId', op: 'neq', value: undefined }] } as const;
    expect(await codeOf(() => db.notes.andWhereNode(node).updateAll({ kind: 'z' }))).toBe(
      'X_WRITE_UNFILTERED',
    );
    const nested = { or: [{ and: [{ column: 'kind', op: 'eq', value: undefined }] }] } as const;
    expect(await codeOf(() => db.notes.andWhereNode(nested).deleteAll())).toBe(
      'X_WRITE_UNFILTERED',
    );
    expect((await db.notes.limit(10).all()).map((row) => row.kind).sort()).toEqual(['a', 'b']);
  });
});

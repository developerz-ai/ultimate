// A `none` hop on the memory driver, over every generated case: a read answers each, and a write takes
// the few forms whose own values are a row the hop finds. `undefined` is refused in both. Postgres
// beside it: `none-blind.live.test.ts`.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { text, timestamp, uuid } from './columns';
import { database, memoryDriver } from './database';
import { entity } from './entity';
import {
  CASES,
  LEAVES,
  LIKES,
  noneBlindEntities,
  POSTS,
  seed,
  spelledCases,
  spelledEntity,
} from './none-blind-fixture';
import { clearRegistry } from './registry';

const { posts, likes } = noneBlindEntities();
const db = database({ posts, likes }, { driver: memoryDriver() });

beforeEach(() => seed(db));
afterAll(() => clearRegistry());

/** `andWhereNode` refuses on its own line, before there is a promise. */
const refusalOf = async (work: () => Promise<unknown>) => {
  try {
    await work();
    return undefined;
  } catch (error) {
    return isUltimateError(error) ? error : expect.unreachable(String(error));
  }
};

describe('every form of a none hop', () => {
  test.each(CASES.map((one) => [one.name, one] as const))('%s', async (_name, one) => {
    const chain = () => db.posts.andWhereNode(one.node);
    expect((await refusalOf(() => chain().count()))?.code).toBe(one.read);
    expect((await refusalOf(() => chain().updateAll({ title: 'moved' })))?.code).toBe(one.write);
    const deleted = one.write === undefined ? await chain().deleteAll() : undefined;
    // What is answered still leaves a post: the refusal is what stands between a slip and them all.
    if (deleted !== undefined) expect(deleted).toBeLessThan(POSTS.length);
  });

  test('a hop with no filter is the rows with no related row, a write included', async () => {
    const never = { none: { column: 'id', entity: likes.$name, target: 'postId' }, where: [] };
    expect(await db.posts.andWhereNode(never as never).deleteAll()).toBe(0);
    await db.likes.where({ id: LIKES[0]?.id ?? '' }).deleteAll();
    expect(await db.posts.andWhereNode(never as never).deleteAll()).toBe(1);
  });
});

describe('a none hop into an entity the driver was not given', () => {
  const alone = database({ posts }, { driver: memoryDriver() });
  const toLikes = { column: 'id', entity: likes.$name, target: 'postId' };
  const samePost = { column: 'id', entity: posts.$name, target: 'id' };

  test.each([
    ['the hop itself', { none: toLikes, where: [] }],
    [
      'in an or',
      {
        or: [
          { column: 'title', op: 'eq', value: 'x' },
          { none: toLikes, where: [] },
        ],
      },
    ],
  ])('%s: refused in a read and in a write, and no row is touched', async (_name, node) => {
    await alone.posts.andWhere('id', 'is-not-null').deleteAll();
    await alone.posts.insertAll(POSTS);
    const chain = () => alone.posts.andWhereNode(node as never);
    for (const work of [
      () => chain().count(),
      () => chain().updateAll({ title: 'moved' }),
      () => chain().deleteAll(),
    ]) {
      const refused = await refusalOf(work);
      expect(refused?.code).toBe('X_ENTITY_PREDICATE_NODE_INVALID');
      expect(refused?.fix).toStartWith(`database({ `);
      expect(refused?.fix).toContain(likes.$name);
    }
    expect(await alone.posts.where({ title: 'post 1' }).count()).toBe(1);
    expect(await alone.posts.count()).toBe(POSTS.length);
  });

  // A write of these two is refused before a driver is asked (`none-blind.ts`).
  test.each([
    ['past a via', { via: samePost, where: [{ none: toLikes, where: [] }] }],
    ['a via under a none', { none: samePost, where: [{ via: toLikes, where: [] }] }],
  ])('%s: refused in a read', async (_name, node) => {
    const refused = await refusalOf(() => alone.posts.andWhereNode(node as never).count());
    expect(refused?.code).toBe('X_ENTITY_PREDICATE_NODE_INVALID');
    expect(refused?.fix).toContain(likes.$name);
  });

  test('a via into one answers no row, as it did', async () => {
    expect(await alone.posts.andWhereNode({ via: toLikes, where: [] } as never).count()).toBe(0);
  });
});

describe('what a write takes finds a row that can be written down', () => {
  const liked = { column: 'id', entity: likes.$name, target: 'postId' };
  const [first] = LIKES;
  const [post] = POSTS;
  if (first === undefined || post === undefined) expect.unreachable('the fixture has no rows');
  /** A like that passes none of the leaves, but for the one column its value is put in. */
  const nobody = '00000000-0000-7000-8000-000000000999';
  const unlike = { ...first, userId: nobody, low: 9, high: 9, absent: 'x', present: null };
  const rowsOf = (leaf: Readonly<Record<string, unknown>>): readonly unknown[] =>
    leaf['op'] === 'is-null'
      ? [null]
      : leaf['op'] === 'is-not-null'
        ? ['x']
        : Array.isArray(leaf['value'])
          ? leaf['value']
          : [leaf['value']];

  test.each(LEAVES.named.map((leaf) => [Bun.inspect(leaf, { compact: true }), leaf] as const))(
    '%s: the post whose like holds the value is spared, and no other',
    async (_name, leaf) => {
      for (const value of rowsOf(leaf)) {
        await seed(db);
        await db.likes.andWhere('id', 'is-not-null').deleteAll();
        const blind = { none: liked, where: [leaf] } as never;
        await db.likes.insert(unlike);
        expect(await db.posts.andWhereNode(blind).count()).toBe(POSTS.length);
        await db.likes
          .where({ id: unlike.id })
          .updateAll({ [String(leaf['column'])]: value } as never);
        expect(await db.posts.andWhereNode(blind).deleteAll()).toBe(POSTS.length - 1);
        expect((await db.posts.limit(9).all()).map((row) => row.id)).toEqual([post.id]);
      }
    },
  );
});

describe('a write over a none that may find no row', () => {
  const none = { column: 'id', entity: likes.$name, target: 'postId' } as const;
  const ME = LIKES[0]?.userId;
  const OTHER = LIKES[3]?.userId;
  const refused = async (node: unknown) => {
    const error = await refusalOf(() => db.posts.andWhereNode(node as never).deleteAll());
    expect(await db.posts.count()).toBe(POSTS.length);
    return error ?? expect.unreachable('the write went through');
  };

  test.each([
    // Each holds alone, and together no row passes them.
    ['eq and neq of one value', 'userId', 'eq', ME, 'neq', ME],
    ['eq of two values', 'userId', 'eq', ME, 'eq', OTHER],
    ['a range that is empty', 'low', 'gte', 9, 'lte', 3],
    ['a value, and the NULL of the same column', 'absent', 'eq', 'x', 'is-null', undefined],
  ])('%s is refused, whichever comes first', async (_name, column, op, value, other, second) => {
    const pair = [
      { column, op, value },
      { column, op: other, value: second },
    ];
    for (const where of [pair, pair.toReversed()]) {
      expect((await refused({ none, where })).code).toBe('X_WRITE_UNFILTERED');
    }
  });

  test('a second condition on what the hop and the read compare themselves', async () => {
    const trashed = entity('none_blind_trashed', {
      columns: { id: uuid().primaryKey(), postId: uuid(), deletedAt: timestamp().nullable() },
    });
    const both = database({ posts, trashed }, { driver: memoryDriver() });
    await both.posts.insertAll(POSTS);
    const hop = { column: 'id', entity: trashed.$name, target: 'postId' };
    for (const leaf of [
      { column: 'deletedAt', op: 'is-not-null' },
      { column: 'postId', op: 'eq', value: POSTS[1]?.id },
    ]) {
      const chain = () => both.posts.andWhereNode({ none: hop, where: [leaf] } as never);
      const refusal = await refusalOf(() => chain().deleteAll());
      expect(refusal?.code).toBe('X_WRITE_UNFILTERED');
      expect(refusal?.cause).toContain(`${trashed.$name}.${leaf.column} is compared twice`);
      expect(await chain().count()).toBe(POSTS.length);
    }
  });

  test('the fix spells no part of the tree, so it drops none', async () => {
    const or = [
      { column: 'userId', op: 'in', value: ['me'] },
      { column: 'kind', op: 'eq', value: 'spam' },
    ];
    const { cause, fix } = await refused({ none, where: [{ or }] });
    expect(cause).toContain(`an \`or\` over ${likes.$name}`);
    const [call = '', said = ''] = fix.split('   # ');
    // A read, of the chain as it was written: what is pasted writes nothing.
    expect(call).toBe(`db.${posts.$name}.where(…).all()`);
    expect(said).toContain('the whole refused chain, its none hop too');
    expect(said).toContain(`db.${posts.$name}.where({ id }).deleteAll()`);
  });

  test('an update is told of an update', async () => {
    const node = { none, where: [{ column: 'userId', op: 'in', value: [] }] };
    const refusal = await refusalOf(() =>
      db.posts.andWhereNode(node as never).updateAll({ title: 'moved' }),
    );
    expect(refusal?.cause).toContain('an empty list');
    expect(refusal?.fix).toContain('.updateAll(patch)');
  });

  test('a value of the caller is in neither line', async () => {
    const { cause, fix } = await refused({
      none,
      where: [{ column: 'userId', op: 'in', value: ['private-words'] }],
    });
    expect(cause).toContain(`${likes.$name}.userId`);
    expect(cause + fix).not.toContain('private-words');
  });
});

describe('a column no builder of the package declares alone', () => {
  const hop = (entityName: string, column: string, value: unknown): never =>
    ({
      none: { column: 'id', entity: entityName, target: 'id' },
      where: [{ column, op: 'eq', value }],
    }) as never;

  test('a parser that stores another value than it is given is refused by what it stores', async () => {
    const trimmed = entity('none_blind_trimmed', {
      columns: {
        id: uuid().primaryKey(),
        word: { ...text(), $parse: (value: unknown) => String(value).trim() },
      },
    });
    const all = database({ trimmed }, { driver: memoryDriver() });
    const spared = async (value: string) => {
      const row = await all.trimmed.insert({ id: crypto.randomUUID(), word: value });
      const chain = all.trimmed.andWhereNode(hop(trimmed.$name, 'word', value));
      const answer = await refusalOf(() => chain.deleteAll());
      expect(await all.trimmed.where({ id: row.id }).count()).toBe(1);
      return answer;
    };
    expect(await spared('a')).toBeUndefined();
    const refusal = await spared(' a ');
    expect(refusal?.code).toBe('X_WRITE_UNFILTERED');
    expect(refusal?.cause).toContain('does not hold as it is written');
  });

  test('a sealed column is in no hop, one that is looked up by its value included', async () => {
    const sealed = entity('none_blind_sealed', {
      columns: {
        id: uuid().primaryKey(),
        secret: text().sealed().nullable(),
        phone: text().sealed({ lookup: true }).nullable(),
      },
    });
    const all = database({ posts, sealed }, { driver: memoryDriver() });
    for (const column of ['secret', 'phone']) {
      const chain = () => all.posts.andWhereNode(hop(sealed.$name, column, 'words'));
      expect((await refusalOf(() => chain().deleteAll()))?.code).toBe(
        'X_ENTITY_PREDICATE_NODE_INVALID',
      );
    }
  });
});

describe('a row written with a value a write takes is found by it', () => {
  spelledCases(spelledEntity(), () => memoryDriver());
});

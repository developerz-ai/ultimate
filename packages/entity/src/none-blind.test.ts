// The guard of a `none` hop on the memory driver, over every generated case: a filter no related row
// can match excludes nobody, so a write is refused and never reaches every row, and `undefined` is
// refused in a read too. Postgres beside it: `none-blind.live.test.ts`.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { database, memoryDriver } from './database';
import { CASES, LIKES, noneBlindEntities, POSTS, seed } from './none-blind-fixture';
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

describe('a none hop that can find no row', () => {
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

describe('the refusal', () => {
  const none = { column: 'id', entity: likes.$name, target: 'postId' } as const;
  const same = { column: 'id', entity: posts.$name, target: 'id' } as const;
  const refused = async (node: unknown) => {
    const error = await refusalOf(() => db.posts.andWhereNode(node as never).deleteAll());
    return error ?? expect.unreachable('the write went through');
  };
  const paste = (fix: string, names: Record<string, unknown>): { deleteAll(): Promise<number> } => {
    const [call = ''] = fix.split('   # ');
    const keys = Object.keys(names);
    return new Function(...keys, `return ${call}`)(...keys.map((key) => names[key]));
  };
  const ON = { db: { [posts.$name]: db.posts } };

  test('one value: its fix is the call the author wrote, and runs with one the column holds', async () => {
    const { cause, fix } = await refused({
      none,
      where: [{ column: 'userId', op: 'eq', value: 'me' }],
    });
    expect(cause).toContain(`${likes.$name}.userId`);
    expect(cause).toContain('no uuid column');
    expect(await paste(fix, { ...ON, value: LIKES[0]?.userId }).deleteAll()).toBe(1);
  });

  test('a list: the same, past the via it stands under', async () => {
    const { cause, fix } = await refused({
      via: same,
      where: [{ none, where: [{ column: 'userId', op: 'in', value: ['me'] }] }],
    });
    expect(cause).toContain(`${likes.$name}.userId`);
    expect(await paste(fix, { ...ON, value: [LIKES[0]?.userId] }).deleteAll()).toBe(1);
  });

  test('an empty list says it is one, and that the hop can be left out', async () => {
    const { cause, fix } = await refused({
      none,
      where: [{ column: 'userId', op: 'in', value: [] }],
    });
    expect(cause).toContain('an empty list');
    expect(fix).toContain('leave the none hop out');
  });

  test('three hops down, the fix still pastes as the write its author meant', async () => {
    const sameLike = { column: 'id', entity: likes.$name, target: 'id' } as const;
    const { cause, fix } = await refused({
      none,
      where: [
        {
          none: sameLike,
          where: [{ none: sameLike, where: [{ column: 'userId', op: 'eq', value: 'me' }] }],
        },
      ],
    });
    expect(cause).toContain(`${likes.$name}.userId`);
    // Read outwards: likes that are not ME's, then the rest, then the one post with none of those.
    expect(await paste(fix, { ...ON, value: LIKES[0]?.userId }).deleteAll()).toBe(1);
  });

  test('a hop with no filter that finds itself is refused, and says so', async () => {
    const sameLike = { column: 'id', entity: likes.$name, target: 'id' } as const;
    const { cause } = await refused({ none, where: [{ none: sameLike, where: [] }] });
    expect(cause).toContain(`every row of ${likes.$name} finds itself`);
  });

  test('beside a real leaf too: a hop that spares nobody is refused whatever else bounds it', async () => {
    const sameLike = { column: 'id', entity: likes.$name, target: 'id' } as const;
    const nobody = { none: sameLike, where: [{ column: 'userId', op: 'in', value: [] }] };
    const real = { column: 'kind', op: 'eq', value: 'spam' };
    await refused({ none, where: [{ none: sameLike, where: [nobody, real] }] });
  });

  test('a value of the caller is in neither line', async () => {
    const { cause, fix } = await refused({
      none,
      where: [{ column: 'userId', op: 'in', value: ['private-words'] }],
    });
    expect(cause + fix).not.toContain('private-words');
  });
});

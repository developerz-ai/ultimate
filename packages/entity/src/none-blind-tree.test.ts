// The guard of a write over a `none`, judged against what each tree answers. A value no column holds
// is owed a refusal exactly where it reaches a post the value its author meant would have spared. A
// list with nothing in it is a word and no slip: a refusal exactly where a `none` that was to spare
// rows spares none there can be. Both are the driver's reads; no rule of `none-blind.ts` is known here.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { database, memoryDriver } from './database';
import { noneBlindEntities } from './none-blind-fixture';
import {
  EMPTY,
  SLIPS,
  seedWorld,
  TREES,
  type TreeNode,
  WORLD_POSTS,
} from './none-blind-tree-fixture';
import { MAX_PREDICATE_DEPTH } from './predicate-node';
import { clearRegistry } from './registry';

const db = database(noneBlindEntities(), { driver: memoryDriver() });

beforeAll(() => seedWorld(db));
afterAll(() => clearRegistry());

const answered = async (node: TreeNode): Promise<ReadonlySet<string>> => {
  const rows = await db.posts
    .andWhereNode(node as never)
    .limit(WORLD_POSTS)
    .all();
  return new Set(rows.map((row) => row.id));
};

/** Whether a write over the tree is refused as unfiltered, and never written: no post is named. */
const refused = async (node: TreeNode): Promise<boolean> => {
  try {
    await db.posts
      .andWhereNode(node as never)
      .where({ id: '00000000-0000-7000-8000-000000009999' })
      .updateAll({ title: 'moved' });
    return false;
  } catch (error) {
    if (isUltimateError(error) && error.code === 'X_WRITE_UNFILTERED') return true;
    return expect.unreachable(String(error));
  }
};

describe('a write over every tree with a none', () => {
  test('the trees go three nones deep, and to the depth a plan takes', () => {
    expect(TREES.some((tree) => tree.nones === 3)).toBe(true);
    expect(Math.max(...TREES.map((tree) => tree.depth))).toBe(MAX_PREDICATE_DEPTH);
  });

  test.each(SLIPS.map((one) => [one.name, one] as const))(
    '%s a value no column holds: refused exactly where it reaches a post that was to be spared',
    async (_name, { slip, meant }) => {
      const wrong: string[] = [];
      for (const tree of TREES) {
        const reached = await answered(tree.at(slip[tree.on]));
        const spared = await answered(tree.at(meant[tree.on]));
        const widens = [...reached].some((post) => !spared.has(post));
        if ((await refused(tree.at(slip[tree.on]))) !== widens) {
          wrong.push(`${widens ? 'let through' : 'refused'}: ${tree.name}`);
        }
      }
      expect(wrong).toEqual([]);
    },
    60_000,
  );

  test.each(Object.entries(EMPTY))(
    '%s: refused exactly where a none spares nobody',
    async (_name, empty) => {
      const wrong: string[] = [];
      const levels = 'or' in empty.posts ? 1 : 0;
      for (const tree of TREES.filter(({ depth }) => depth + levels <= MAX_PREDICATE_DEPTH)) {
        const node = tree.at(empty[tree.on]);
        let sparesNobody = false;
        for (const { from, hop } of tree.sparing(empty[tree.on])) {
          const everyone = await db[from].count();
          const met = await db[from].andWhereNode(hop as never).count();
          sparesNobody ||= met === everyone;
        }
        if ((await refused(node)) !== sparesNobody) {
          wrong.push(`${sparesNobody ? 'let through' : 'refused'}: ${tree.name}`);
        }
      }
      expect(wrong).toEqual([]);
    },
    60_000,
  );
});

// TEST-ONLY. Every tree of hops and `or` groups up to the depth a plan takes, with one leaf at the
// bottom, over a world that holds each kind of post at once. What a tree owes a write is read off what
// it ANSWERS there, never off a list of shapes: `none-blind-tree.test.ts` says how.

import type { NoneBlindDb } from './none-blind-fixture';
import { MAX_PREDICATE_DEPTH } from './predicate-node';

export type TreeNode = Readonly<Record<string, unknown>>;
type Table = 'posts' | 'likes';

const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ME = id(901);
const OTHER = id(902);
/** Every like there can be, as far as a leaf below can tell two apart. */
const LIKE_KINDS = [ME, OTHER].flatMap((userId) =>
  ['spam', 'ham'].map((kind) => ({ userId, kind })),
);

/** One post per subset of those likes, under each title: what holds for all holds in any world. */
const WORLD = ['named', 'beside', 'other'].flatMap((title, half) =>
  Array.from({ length: 2 ** LIKE_KINDS.length }, (_, subset) => ({
    id: id(1 + half * 100 + subset),
    title,
    likes: LIKE_KINDS.filter((_like, bit) => (subset & (2 ** bit)) !== 0),
  })),
);
export const WORLD_POSTS = WORLD.length;

export async function seedWorld(db: NoneBlindDb): Promise<void> {
  await db.likes.andWhere('id', 'is-not-null').deleteAll();
  await db.posts.andWhere('id', 'is-not-null').deleteAll();
  await db.posts.insertAll(WORLD.map(({ likes: _likes, ...post }) => post));
  await db.likes.insertAll(
    WORLD.flatMap((post) => post.likes.map((like) => ({ ...like, postId: post.id }))).map(
      (like, at) => ({
        ...like,
        id: id(1_000 + at),
        ...{ low: 1, high: 1, tags: [], data: {}, absent: null, present: null },
      }),
    ),
  );
}

interface Step {
  readonly name: string;
  readonly from: Table;
  readonly on: Table;
  readonly nones: 0 | 1;
  readonly at: (inner: TreeNode) => TreeNode;
}

const hop = (
  kind: 'none' | 'via',
  from: Table,
  column: string,
  on: Table,
  target: string,
): Step => ({
  name: `${kind} ${from}.${column}=${on}.${target}`,
  from,
  on,
  nones: kind === 'none' ? 1 : 0,
  at: (inner) => ({
    [kind]: { column, entity: `none_blind_${on}`, target },
    where: 'where' in inner && Object.keys(inner).length === 1 ? inner['where'] : [inner],
  }),
});
const realArm = (on: Table): TreeNode =>
  on === 'posts'
    ? { column: 'title', op: 'eq', value: 'beside' }
    : { column: 'kind', op: 'eq', value: 'spam' };
const beside = (on: Table): Step => ({
  name: 'or',
  from: on,
  on,
  nones: 0,
  at: (inner) => ({ or: [realArm(on), inner] }),
});
const STEPS: Readonly<Record<Table, readonly Step[]>> = {
  posts: [
    ...(['none', 'via'] as const).flatMap((kind) => [
      hop(kind, 'posts', 'id', 'likes', 'postId'),
      hop(kind, 'posts', 'id', 'posts', 'id'),
    ]),
    beside('posts'),
  ],
  likes: [
    ...(['none', 'via'] as const).flatMap((kind) => [
      hop(kind, 'likes', 'id', 'likes', 'id'),
      hop(kind, 'likes', 'postId', 'posts', 'id'),
    ]),
    beside('likes'),
  ],
};

export interface Tree {
  readonly name: string;
  /** The table the leaf is over. */
  readonly on: Table;
  readonly nones: number;
  readonly depth: number;
  readonly at: (leaf: TreeNode) => TreeNode;
  /** Each `none` that spares rows of the write by what it finds: under an even number of others. */
  readonly sparing: (leaf: TreeNode) => readonly { readonly from: Table; readonly hop: TreeNode }[];
}

const treesOf = (on: Table, depth: number, above = 0): readonly Tree[] =>
  depth === 0
    ? [{ name: 'leaf', on, nones: 0, depth: 0, at: (leaf) => leaf, sparing: () => [] }]
    : (on === 'posts' ? STEPS.posts : STEPS.likes).flatMap((step) =>
        treesOf(step.on, depth - 1, above + step.nones).map((inner) => ({
          name: `${step.name} > ${inner.name}`,
          on: inner.on,
          nones: step.nones + inner.nones,
          depth,
          at: (leaf: TreeNode) => step.at(inner.at(leaf)),
          sparing: (leaf: TreeNode) => [
            ...(step.nones === 1 && above % 2 === 0
              ? [{ from: step.from, hop: step.at(inner.at(leaf)) }]
              : []),
            ...inner.sparing(leaf),
          ],
        })),
      );

/** Every tree with a `none` in it: without one this is a filter as releases before have read it. */
export const TREES: readonly Tree[] = Array.from({ length: MAX_PREDICATE_DEPTH }, (_, at) =>
  treesOf('posts', at + 1),
)
  .flat()
  .filter((tree) => tree.nones > 0);

/** A leaf with a value its column cannot hold, and the one its author meant. */
export const SLIPS: readonly {
  readonly name: string;
  readonly slip: Readonly<Record<Table, TreeNode>>;
  readonly meant: Readonly<Record<Table, TreeNode>>;
}[] = (
  [
    ['eq', 'eq'],
    ['neq', 'neq'],
    ['in', 'in'],
    ['eq null', 'eq'],
    ['neq null', 'neq'],
    ['in [null]', 'in'],
  ] as const
).map(([name, op]) => {
  const value = (one: unknown): unknown => (op === 'in' ? [one] : one);
  // Neither column takes a NULL, so an id that came back null names nobody too.
  const isNull = name.includes('null');
  return {
    name,
    slip: {
      posts: { column: 'title', op, value: value(isNull ? null : 'a\u0000b') },
      likes: { column: 'userId', op, value: value(isNull ? null : 'me') },
    },
    meant: {
      posts: { column: 'title', op, value: value('named') },
      likes: { column: 'userId', op, value: value(ME) },
    },
  };
});

/** Leaves that name nothing by their author's own word, over either table. `or []` is a level itself. */
export const EMPTY: Readonly<Record<string, Readonly<Record<Table, TreeNode>>>> = {
  'in []': {
    posts: { column: 'title', op: 'in', value: [] },
    likes: { column: 'userId', op: 'in', value: [] },
  },
  'or []': { posts: { or: [] }, likes: { or: [] } },
};

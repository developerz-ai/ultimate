// TEST-ONLY. The generated cases of a `none` hop's guard: operator × value × where the leaf stands,
// each with the answer it is owed. `none-blind.test.ts` runs them on memory, `none-blind.live.test.ts`
// on Postgres too, and holds the two to one answer.

import { t } from '@ultimat3/schema';
import { integer, text, uuid } from './columns';
import { arrayOf, json } from './columns-data';
import type { Database } from './database';
import { entity } from './entity';

/** Declared per suite: each clears the registry when it is done, and one process may run both. */
export const noneBlindEntities = () => {
  const posts = entity('none_blind_posts', {
    columns: { id: uuid().primaryKey(), title: text({ max: 20 }) },
  });
  const likes = entity('none_blind_likes', {
    columns: {
      id: uuid().primaryKey(),
      postId: uuid(),
      userId: uuid(),
      low: integer(),
      high: integer(),
      kind: text({ max: 20 }),
      tags: arrayOf(text({ max: 20 })),
      data: json(t.record(t.number)),
      absent: text({ max: 20 }).nullable(),
      present: text({ max: 20 }).nullable(),
    },
  });
  return { posts, likes };
};

export type NoneBlindDb = Database<ReturnType<typeof noneBlindEntities>>;

const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ME = id(901);
const OTHER = id(902);

export const POSTS = [1, 2, 3, 4].map((n) => ({ id: id(n), title: `post ${n}` }));

/** Posts 1 to 3 are liked by ME, post 4 by OTHER: every real leaf below matches ME's likes alone. */
export const LIKES = POSTS.map(({ id: postId }, at) => {
  const mine = at < 3;
  return {
    id: id(100 + at),
    postId,
    userId: mine ? ME : OTHER,
    low: mine ? 5 : 50,
    high: mine ? 50 : 5,
    kind: mine ? 'spam' : 'ham',
    tags: mine ? ['x'] : ['y'],
    data: (mine ? { k: 1 } : { z: 1 }) as Record<string, number>,
    absent: mine ? null : 'set',
    present: mine ? 'set' : null,
  };
});

/** `real` finds a row; `blind` names values no row can match; `empty` names none; `undefined`. */
type Kind = 'real' | 'blind' | 'empty' | 'undefined';
type Node = Readonly<Record<string, unknown>>;

const leaf = (column: string, op: string, value?: unknown): Node => ({ column, op, value });
const NUL = 'a\u0000b';
const HUGE = 99_999_999_999;

export const LEAVES: Readonly<Record<Kind, readonly Node[]>> = {
  real: [
    leaf('userId', 'eq', ME),
    leaf('userId', 'neq', OTHER),
    leaf('userId', 'in', [ME]),
    leaf('userId', 'in', ['me', ME]),
    leaf('absent', 'in', [null]),
    leaf('absent', 'eq', null),
    leaf('high', 'gt', 10),
    leaf('high', 'gte', 50),
    leaf('low', 'lt', 10),
    leaf('low', 'lte', 5),
    leaf('kind', 'like', 'sp%'),
    leaf('kind', 'contains', 'PAM'),
    leaf('absent', 'is-null'),
    leaf('present', 'is-not-null'),
    leaf('tags', 'contains', ['x']),
    leaf('tags', 'contained-by', ['x', 'q']),
    leaf('tags', 'overlaps', ['q', 'x']),
    leaf('data', 'contains', { k: 1 }),
    leaf('data', 'has-key', 'k'),
  ],
  blind: [
    leaf('userId', 'eq', 'me'),
    leaf('low', 'eq', HUGE),
    leaf('kind', 'eq', NUL),
    leaf('userId', 'in', ['me']),
    leaf('userId', 'in', ['me', 'you']),
    leaf('low', 'in', [HUGE, 'abc']),
    leaf('userId', 'eq', null),
    leaf('userId', 'in', [null, 'me']),
    leaf('userId', 'is-null'),
    leaf('userId', 'in', 'me'),
    leaf('high', 'gt', HUGE),
    leaf('low', 'lt', -HUGE),
    leaf('high', 'gt', null),
    leaf('high', 'gte', null),
    leaf('low', 'lt', null),
    leaf('low', 'lte', null),
    leaf('kind', 'like', null),
    leaf('kind', 'like', NUL),
    leaf('kind', 'contains', NUL),
    leaf('kind', 'contains', null),
    leaf('tags', 'overlaps', [null]),
    leaf('tags', 'overlaps', null),
    leaf('tags', 'contains', ['x', null]),
    leaf('tags', 'contains', null),
    leaf('data', 'has-key', 5),
  ],
  empty: [leaf('userId', 'in', []), leaf('tags', 'overlaps', []), { or: [] }],
  undefined: [
    leaf('userId', 'eq', undefined),
    leaf('userId', 'in', undefined),
    leaf('userId', 'in', [undefined]),
    leaf('userId', 'in', [ME, undefined]),
    leaf('tags', 'overlaps', [undefined]),
    leaf('tags', 'contains', [undefined]),
    leaf('high', 'gt', undefined),
  ],
};

const none = { column: 'id', entity: 'none_blind_likes', target: 'postId' };
const samePost = { column: 'id', entity: 'none_blind_posts', target: 'id' };
const sameLike = { column: 'id', entity: 'none_blind_likes', target: 'id' };
const REAL = leaf('kind', 'eq', 'spam');
const NOWHERE = leaf('title', 'eq', 'no such post');

/** Where the leaf stands. `spares`: which kinds still leave the write something it does not reach. */
export const SHAPES: readonly {
  readonly name: string;
  readonly at: (one: Node) => Node;
  readonly spares: readonly Kind[];
}[] = [
  { name: 'in the hop', at: (one) => ({ none, where: [one] }), spares: ['real'] },
  { name: 'beside a real leaf', at: (one) => ({ none, where: [REAL, one] }), spares: ['real'] },
  { name: 'in an and', at: (one) => ({ none, where: [{ and: [one] }] }), spares: ['real'] },
  { name: 'alone in an or', at: (one) => ({ none, where: [{ or: [one] }] }), spares: ['real'] },
  {
    // The other arm still excludes: an empty list says so, a value no column holds is a mistake.
    name: 'in an or beside a real arm',
    at: (one) => ({ none, where: [{ or: [one, REAL] }] }),
    spares: ['real', 'empty'],
  },
  {
    name: 'past a via inside the hop',
    at: (one) => ({ none, where: [{ via: sameLike, where: [one] }] }),
    spares: ['real'],
  },
  {
    name: 'in a none under a via',
    at: (one) => ({ via: samePost, where: [{ none, where: [one] }] }),
    spares: ['real'],
  },
  {
    name: 'in a none in an or of the chain',
    at: (one) => ({ or: [NOWHERE, { none, where: [one] }] }),
    spares: ['real'],
  },
  {
    name: 'between two vias',
    at: (one) => ({
      via: samePost,
      where: [{ none, where: [{ via: sameLike, where: [one] }] }],
    }),
    spares: ['real'],
  },
  {
    // Twice negated: what finds no row there narrows the write, to the posts nobody liked.
    name: 'in a none under a none',
    at: (one) => ({ none, where: [{ none: sameLike, where: [one] }] }),
    spares: ['real', 'blind', 'empty'],
  },
];

export interface NoneBlindCase {
  readonly name: string;
  readonly node: never;
  /** The code a read is refused with, or `undefined` for one that is answered. */
  readonly read: string | undefined;
  readonly write: string | undefined;
}

export const CASES: readonly NoneBlindCase[] = SHAPES.flatMap(({ name, at, spares }) =>
  (Object.entries(LEAVES) as [Kind, (typeof LEAVES)[Kind]][]).flatMap(([kind, leaves]) =>
    leaves.map((one): NoneBlindCase => {
      const said = 'or' in one ? 'or []' : `${String(one['column'])} ${String(one['op'])}`;
      const value = 'or' in one ? '' : ` ${Bun.inspect(one['value'], { compact: true })}`;
      const invalid = kind === 'undefined' ? 'X_ENTITY_PREDICATE_NODE_INVALID' : undefined;
      return {
        name: `${kind}: ${said}${value} ${name}`,
        node: at(one) as never,
        read: invalid,
        write: invalid ?? (spares.includes(kind) ? undefined : 'X_WRITE_UNFILTERED'),
      };
    }),
  ),
);

/** Every post and like, over whatever the case before it left. */
export async function seed(db: NoneBlindDb): Promise<void> {
  await db.likes.andWhere('id', 'is-not-null').deleteAll();
  await db.posts.andWhere('id', 'is-not-null').deleteAll();
  await db.posts.insertAll(POSTS);
  await db.likes.insertAll(LIKES);
}

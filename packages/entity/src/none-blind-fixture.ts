// TEST-ONLY. The generated cases of a `none` hop: operator × value × where the leaf stands, each with
// what a read and a write owe it. `none-blind.test.ts` runs them on memory, `none-blind.live.test.ts`
// on Postgres too, and holds the two to one answer. Then the values of every column builder, as an
// insert is given them: what a write takes in a hop is a value a row written with it is found by.

import { expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { MATRIX_ROWS, matrixColumns } from './column-matrix-fixture';
import * as columns from './columns';
import { integer, text, uuid } from './columns';
import * as columnsData from './columns-data';
import { arrayOf, json } from './columns-data';
import { type Database, type Driver, database } from './database';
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

/** `named`: a write takes it. `other`: a read answers it and a write refuses it. `undefined`: neither. */
type Kind = 'named' | 'other' | 'undefined';
type Node = Readonly<Record<string, unknown>>;

const leaf = (column: string, op: string, value?: unknown): Node => ({ column, op, value });
const NUL = 'a\u0000b';
const HUGE = 99_999_999_999;

export const LEAVES: Readonly<Record<Kind, readonly Node[]>> = {
  named: [
    leaf('userId', 'eq', ME),
    leaf('userId', 'in', [ME]),
    leaf('userId', 'in', [ME, id(903)]),
    leaf('high', 'gte', 50),
    leaf('low', 'lte', 5),
    leaf('absent', 'is-null'),
    leaf('present', 'is-not-null'),
  ],
  other: [
    // Each of these finds ME's likes and nobody else's, and says so with a value of no row.
    leaf('userId', 'neq', OTHER),
    leaf('userId', 'in', ['me', ME]),
    leaf('absent', 'in', [null]),
    leaf('absent', 'eq', null),
    leaf('high', 'gt', 10),
    leaf('low', 'lt', 10),
    leaf('kind', 'like', 'sp%'),
    leaf('kind', 'contains', 'PAM'),
    leaf('tags', 'eq', ['x']),
    leaf('tags', 'contains', ['x']),
    leaf('tags', 'contained-by', ['x', 'q']),
    leaf('tags', 'overlaps', ['q', 'x']),
    leaf('data', 'eq', { k: 1 }),
    leaf('data', 'contains', { k: 1 }),
    leaf('data', 'has-key', 'k'),
    // And each of these finds nobody.
    leaf('userId', 'eq', 'me'),
    leaf('low', 'eq', HUGE),
    leaf('kind', 'eq', NUL),
    leaf('kind', 'eq', 'longer than the twenty it takes'),
    leaf('userId', 'in', ['me', 'you']),
    leaf('low', 'in', [HUGE, 'abc']),
    leaf('userId', 'eq', null),
    leaf('userId', 'in', [null, 'me']),
    leaf('userId', 'in', 'me'),
    leaf('userId', 'in', []),
    leaf('userId', 'is-null'),
    leaf('high', 'gte', HUGE),
    leaf('low', 'lte', -HUGE),
    leaf('high', 'gt', null),
    leaf('high', 'gte', null),
    leaf('low', 'lte', null),
    leaf('kind', 'like', null),
    leaf('kind', 'contains', NUL),
    leaf('tags', 'overlaps', []),
    leaf('tags', 'overlaps', [null]),
    leaf('tags', 'contains', ['x', null]),
    leaf('tags', 'contains', null),
    leaf('data', 'has-key', 5),
    { or: [] },
    { and: [] },
  ],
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

/** Where the leaf stands, and whether a write takes a `none` that is written there and that way. */
export const SHAPES: readonly {
  readonly name: string;
  readonly at: (one: Node) => Node;
  readonly written: boolean;
}[] = [
  { name: 'in the hop', at: (one) => ({ none, where: [one] }), written: true },
  { name: 'beside another column', at: (one) => ({ none, where: [REAL, one] }), written: true },
  {
    name: 'in a none in an or of the chain',
    at: (one) => ({ or: [NOWHERE, { none, where: [one] }] }),
    written: true,
  },
  { name: 'in an and', at: (one) => ({ none, where: [{ and: [one] }] }), written: false },
  { name: 'in an or', at: (one) => ({ none, where: [{ or: [one, REAL] }] }), written: false },
  {
    name: 'past a via inside the hop',
    at: (one) => ({ none, where: [{ via: sameLike, where: [one] }] }),
    written: false,
  },
  {
    name: 'in a none under a via',
    at: (one) => ({ via: samePost, where: [{ none, where: [one] }] }),
    written: false,
  },
  {
    name: 'between two vias',
    at: (one) => ({
      via: samePost,
      where: [{ none, where: [{ via: sameLike, where: [one] }] }],
    }),
    written: false,
  },
  {
    name: 'in a none under a none',
    at: (one) => ({ none, where: [{ none: sameLike, where: [one] }] }),
    written: false,
  },
];

export interface NoneBlindCase {
  readonly name: string;
  readonly node: never;
  /** The code a read is refused with, or `undefined` for one that is answered. */
  readonly read: string | undefined;
  readonly write: string | undefined;
}

export const CASES: readonly NoneBlindCase[] = SHAPES.flatMap(({ name, at, written }) =>
  (Object.entries(LEAVES) as [Kind, (typeof LEAVES)[Kind]][]).flatMap(([kind, leaves]) =>
    leaves.map((one): NoneBlindCase => {
      const invalid = kind === 'undefined' ? 'X_ENTITY_PREDICATE_NODE_INVALID' : undefined;
      return {
        name: `${kind}: ${Bun.inspect(one, { compact: true })} ${name}`,
        node: at(one) as never,
        read: invalid,
        write: invalid ?? (written && kind === 'named' ? undefined : 'X_WRITE_UNFILTERED'),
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

/** What the two column files export beside a builder. */
const NO_BUILDER: ReadonlySet<string> = new Set([
  'newId',
  'narrowMoney',
  'narrowRow',
  'currencyCheck',
  'scaleCheck',
  'elementMeta',
]);

const UUID = 'ABCDEF00-28E5-735E-B5BB-0000000000AF';
const ROW = MATRIX_ROWS['every array holds two members'] as Readonly<Record<string, unknown>>;
const time = (text: string): Date => new Date(text);
/** Years a `Date` has and a Postgres instant or calendar date is not written in. */
const BEYOND = [time('0000-06-01T00:00:00Z'), time('+012026-01-01T00:00:00Z')];

/**
 * By builder: a column of the matrix, the values a write takes in a `none`, and those it refuses.
 * Spelled as a caller may hand them, never only as the row reads back.
 */
const SPELLED: readonly (readonly [
  builder: string,
  column: string,
  taken: readonly unknown[],
  refused: readonly unknown[],
])[] = [
  ['uuid', 'owner', [UUID, UUID.toLowerCase()], [`{${UUID}}`, 'me']],
  [
    'text',
    'label',
    ['', ' padded ', 'e\u0301', '\ud83d', "a'b\\"],
    ['a\u0000b', 'x'.repeat(41), 5],
  ],
  ['text', 'code', ['Ab', 'ab ', '\u{1f600}'], ['a\u0000b']],
  ['enumerated', 'mood', ['sad'], ['SAD', 'glad']],
  ['enumerated', 'stage', ['draft', 'sent'], ['Draft']],
  ['tz', 'zone', ['Europe/Bucharest'], ['europe/bucharest', 'UTC']],
  ['locale', 'lang', ['en', 'pt-BR'], ['pt-br']],
  [
    'url',
    'link',
    ['https://keep.example/', 'http://KEEP.example/A?b=\ud83d'],
    ['HTTPS://keep.example/', 'Http://keep.example/', ' https://keep.example/', '/a'],
  ],
  ['integer', 'count', [7, -0, 2_147_483_647, -2_147_483_648], ['7', 7n, 1.5, 2_147_483_648]],
  [
    'bigint',
    'big',
    ['7', '007', '-0', 7, -0, 7n, '9223372036854775807', Number.MAX_SAFE_INTEGER],
    ['+7', ' 7', 1.5, 2 ** 53, '9223372036854775808'],
  ],
  [
    'decimal',
    'rate',
    ['1.5', '001.50', '-0.0', 1.5, 0.1, -0],
    ['.5', '1e1', 1e-7, '1.123456789', '12345678901'],
  ],
  [
    'decimal',
    'total',
    ['2.50', '-0.00', 0.1 + 0.2, 1e15 + 0.5, 1e20, `${'9'.repeat(40)}.${'1'.repeat(40)}`],
    ['NaN', 1e21, 5n],
  ],
  ['boolean', 'flag', [true, false], ['true', 1]],
  [
    'timestamp',
    'at',
    [
      time('2026-01-01T00:00:00.123Z'),
      '2026-01-01T00:00:00Z',
      '2026-01-01T00:00:00.123000Z',
      '2026-01-01T02:00:00.5+02:00',
    ],
    ['2026-01-01T00:00:00.123456Z', '2026-01-01T00:00:00', 1_767_225_600_000, ...BEYOND],
  ],
  [
    'date',
    'day',
    ['2026-03-14', time('2026-03-14T23:59:59.999Z')],
    ['2026-3-14', '2026-03-14T00:00:00Z', '2026-02-30', ...BEYOND],
  ],
  ['json', 'data', [], [ROW['data'], JSON.stringify(ROW['data'])]],
  ['json', 'note', [], ['words', '"words"', null]],
  ['bytes', 'blob', [], [new Uint8Array([1, 2]), Buffer.from([1, 2])]],
  ['money', 'price', [], [ROW['price']]],
  ['money', 'price.minor', [], [1999, '1999']],
  ['money', 'price.currency', [], ['EUR']],
  ...Object.entries(matrixColumns())
    .filter(([, column]) => column.$meta.kind === 'array')
    .map(([name]) => ['arrayOf', name, [], [ROW[name]]] as const),
];

/** The second is the plan's, of a whole amount: it names `price.minor`, which is refused in its turn. */
const REFUSED: ReadonlySet<string> = new Set(['X_WRITE_UNFILTERED', 'X_INVARIANT_VIOLATED']);

/** The entity is the suite's own: each clears the registry, and a hop finds its target there. */
export const spelledEntity = () => entity('none_blind_spelled', { columns: matrixColumns() });

/**
 * A write over a `none` whose value is the one two rows were just inserted with deletes neither, or
 * is refused. The hop leads back to the same table, so each row is its own related row.
 */
export const spelledCases = (rows: ReturnType<typeof spelledEntity>, open: () => Driver): void => {
  const none = { column: 'id', entity: rows.$name, target: 'id' };
  const answer = async (work: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await work();
    } catch (error) {
      return isUltimateError(error) ? error.code : expect.unreachable(String(error));
    }
  };
  const written = async (row: Readonly<Record<string, unknown>>) => {
    const db = database({ rows }, { driver: open() });
    await db.rows.andWhere('id', 'is-not-null').deleteAll();
    const two = [201, 202].map((n) => ({ ...ROW, ...row, id: id(n) }));
    return {
      db,
      inserted: await answer(async () => (await db.rows.insertAll(two as never)).length),
    };
  };
  const deleted = async (row: Readonly<Record<string, unknown>>, where: Node) => {
    const { db, inserted } = await written(row);
    const hop = { none, where: [where] } as never;
    return { inserted, deleted: await answer(() => db.rows.andWhereNode(hop).deleteAll()) };
  };

  test('every column builder and every column of the matrix is spelled', () => {
    const exported = [...Object.keys(columns), ...Object.keys(columnsData)];
    const builders = exported.filter((name) => !NO_BUILDER.has(name));
    expect(builders.filter((name) => !SPELLED.some(([builder]) => builder === name))).toEqual([]);
    const names = Object.keys(rows.$columns).filter((name) => name !== 'id');
    expect(names.filter((name) => !SPELLED.some(([, column]) => column === name))).toEqual([]);
  });

  test.each(SPELLED.map((one) => [`${one[0]}() ${one[1]}`, one] as const))(
    '%s',
    async (_name, [, column, taken, refused]) => {
      const apart: unknown[] = [];
      for (const value of [...taken, ...refused]) {
        const row = column.includes('.') ? {} : { [column]: value };
        for (const op of ['eq', 'in', 'gte', 'lte']) {
          const found = await deleted(row, leaf(column, op, op === 'in' ? [value] : value));
          const right = taken.includes(value)
            ? found.inserted === 2 && found.deleted === 0
            : REFUSED.has(String(found.deleted));
          if (!right) apart.push([op, value, found.inserted, found.deleted]);
        }
      }
      expect(apart).toEqual([]);
    },
  );

  test('a NULL, or any value, in every column', async () => {
    const apart: unknown[] = [];
    for (const [name, { $meta }] of Object.entries(rows.$columns)) {
      if (name === 'id') continue;
      const set = await deleted({}, leaf(name, 'is-not-null'));
      if (set.deleted !== 0) apart.push([name, 'is-not-null', set]);
      const unset = await deleted($meta.notNull ? {} : { [name]: null }, leaf(name, 'is-null'));
      if (unset.deleted !== ($meta.notNull ? 'X_WRITE_UNFILTERED' : 0)) {
        apart.push([name, 'is-null', unset]);
      }
    }
    expect(apart).toEqual([]);
  });
};

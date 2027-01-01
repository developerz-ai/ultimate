// TEST-ONLY. One question, drawn at random and asked of two drivers that hold the same rows: a tree of
// conditions with hops in it, an order, a page walk, a grouped or a plain aggregate. Where the two may
// differ is a NULL, a tie, an order or an operand nobody thought of, so nobody chose what is asked.

import { isUltimateError } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { boolean, integer, money, text, timestamp, uuid } from './columns';
import { arrayOf, bigint, bytes, date, decimal, json } from './columns-data';
import { type Driver, database } from './database';
import { entity } from './entity';

const columns = () => ({
  id: uuid().primaryKey(),
  ref: uuid().nullable(),
  // Ordered by code point on both sides; the other text column is only ever tested for equality.
  word: text({ max: 20 }).collate('C').nullable(),
  note: text({ max: 20 }),
  n: integer().nullable(),
  big: bigint().nullable(),
  rate: decimal({ precision: 10, scale: 2 }).nullable(),
  flag: boolean().nullable(),
  at: timestamp().nullable(),
  day: date().nullable(),
  tags: arrayOf(text({ max: 20 }).nullable()).nullable(),
  data: json(t.json()).nullable(),
  blob: bytes().nullable(),
  price: money().nullable(),
  deletedAt: timestamp().nullable(),
});

export const agreementEntities = () => ({
  heads: entity('agreement_heads', { columns: columns() }),
  lines: entity('agreement_lines', { columns: columns() }),
});
type Entities = ReturnType<typeof agreementEntities>;
const NAMES = { heads: 'agreement_heads', lines: 'agreement_lines' } as const;

/** `mulberry32`: a case is its seed, so the seed in a failure is the whole reproduction. */
export function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

const idOf = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const IDS = Array.from({ length: 12 }, (_, n) => idOf(n + 1));
const WORDS = [
  '',
  'a',
  'A',
  'ab',
  'b',
  'Z',
  'é',
  'É',
  '10',
  '9',
  '%',
  '_',
  'a%b',
  'null',
  '😀',
  '！',
];

/** What a row may hold, few enough that two rows often hold the same. `null` is added to each. */
const HELD: ReadonlyMap<string, readonly unknown[]> = new Map<string, readonly unknown[]>(
  Object.entries({
    ref: IDS,
    word: WORDS,
    note: WORDS,
    n: [-1, 0, 1, 2, 10, 2_147_483_647],
    big: ['-5', '0', '1', '9', '10', '9007199254740993', '9223372036854775807'],
    rate: ['0.00', '0.50', '-1.25', '10.00', '9.99', '1.00'],
    flag: [true, false],
    at: [
      '1970-01-01T00:00:00.000Z',
      '2026-03-29T00:30:00.000Z',
      '2026-03-29T01:30:00.000Z',
      '2026-10-25T00:30:00.000Z',
      '2026-10-25T01:30:00.000Z',
      '2026-12-31T23:30:00.123Z',
    ].map((each) => new Date(each)),
    day: ['1999-12-31', '2026-01-01', '2026-01-10', '2026-02-01'],
    tags: [[], ['a'], ['a', 'b'], ['b', 'a'], ['b'], [null], ['a', null], ['a,b']],
    data: [1, '1', 'a', true, {}, [], [1, 2], [2, 1], { a: 1 }, { a: { b: 2 } }, { a: 1, b: null }],
    blob: [[], [1], [1, 2], [2], [10], [200]].map((each) => new Uint8Array(each)),
    price: [
      { minor: 0, currency: 'EUR' },
      { minor: 500, currency: 'EUR' },
      { minor: -20, currency: 'EUR' },
      { minor: 500, currency: 'USD' },
      { minor: 3, currency: 'JPY' },
    ],
    deletedAt: [new Date(0)],
  }),
);

/** What is asked of a column beside the values it holds: spellings, and what no row can hold. */
const ASKED: ReadonlyMap<string, readonly unknown[]> = new Map<string, readonly unknown[]>(
  Object.entries({
    id: [...IDS, IDS[2]?.toUpperCase(), 'no-uuid'],
    ref: ['no-uuid', IDS[0]?.replaceAll('-', '')],
    word: ['zz', 'a\u0000'],
    note: ['zz', 'B'],
    n: ['2', '007', 3_000_000_000, -3_000_000_000, 5n, 'x'],
    big: [1, 10n, '010', 2n ** 70n, 'x'],
    rate: [0.5, '0.5', 10, '1e1', 'x'],
    flag: ['yes', 'f', 'maybe'],
    at: ['2026-03-29T00:30:00Z', '2026-03-29', '2026-03-29T02:30:00+01:00'],
    day: ['2026-1-10', '2026-02-30', new Date('2026-01-01T10:00:00Z')],
    tags: [['a', 'b', 'c'], [undefined]],
    data: [{ b: null, a: 1 }, { a: 2 }, null],
    blob: [new Uint8Array([1, 2, 3])],
    'price.minor': [0, 500, -20, 3, '500', 7],
    'price.currency': ['EUR', 'USD', 'JPY', 'GBP'],
    deletedAt: [new Date(1)],
  }),
);

const EQUALITY = ['eq', 'neq', 'in', 'is-null', 'is-not-null'] as const;
const RANGES = ['gt', 'gte', 'lt', 'lte'] as const;
/** The operators a column is asked with. The ones its kind has no meaning for come in as `ODD`. */
const OPS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>(
  Object.entries({
    word: [...EQUALITY, ...RANGES, 'like', 'contains'],
    note: [...EQUALITY, 'like', 'contains'],
    tags: [...EQUALITY, 'contains', 'contained-by', 'overlaps'],
    data: [...EQUALITY, 'contains', 'contained-by', 'has-key'],
  }),
);
const ODD = ['like', 'contains', 'overlaps', 'has-key', 'contained-by'] as const;
const PATTERNS = ['a%', '%b', '_', '%', '', '%\\%%', 'A_', '%é%'];
const KEYS = ['a', 'b', '1', 'zz'];

/** Columns one `=` compares: a hop takes two of one set. */
const COMPARED = [
  ['id', 'ref'],
  ['word', 'note'],
  ['n', 'big'],
  ['rate'],
  ['flag'],
  ['at', 'deletedAt'],
  ['day'],
  ['tags'],
  ['data'],
  ['blob'],
] as const;

const SCALARS = ['id', 'ref', 'word', 'n', 'big', 'rate', 'flag', 'at', 'day'] as const;
const SORTED = [...SCALARS, 'price.minor', 'price.currency'] as const;
const GROUPED = ['ref', 'word', 'note', 'n', 'big', 'flag', 'day', 'price.currency'] as const;
const FILTERED = [...ASKED.keys()];
const FNS = ['count', 'countDistinct', 'sum', 'avg', 'min', 'max'] as const;
const UNITS = ['minute', 'hour', 'day', 'week', 'month'] as const;
const ZONES = ['UTC', 'Europe/Berlin', 'Asia/Kolkata', 'America/Santiago'] as const;

export type Question = { readonly of: keyof Entities; readonly call: string } & Readonly<
  Record<string, unknown>
>;

/** The rows and the questions of one seed. */
export function agreementCase(seed: number, questions: number) {
  const random = randomFrom(seed);
  const below = (limit: number): number => Math.floor(random() * limit);
  const chance = (share: number): boolean => random() < share;
  const pick = <T>(from: readonly T[]): T => from[below(from.length)] as T;
  const some = <T>(from: readonly T[], most: number): T[] => {
    const rest = [...from];
    return Array.from({ length: below(most + 1) }, () => rest.splice(below(rest.length), 1)).flat();
  };

  const row = (id: string): Record<string, unknown> => ({
    id,
    ...Object.fromEntries(
      [...HELD].map(([column, held]) => [
        column,
        column !== 'note' && chance(column === 'deletedAt' ? 0.85 : 0.25) ? null : pick(held),
      ]),
    ),
  });
  const rows = {
    heads: IDS.slice(0, 1 + below(IDS.length)).map(row),
    lines: IDS.slice(0, below(IDS.length + 1)).map(row),
  };

  const operand = (column: string): unknown =>
    chance(0.08) ? null : pick([...(HELD.get(column) ?? []), ...(ASKED.get(column) ?? [])]);
  const leaf = (): Record<string, unknown> => {
    const column = pick(FILTERED);
    // `bytea ~~ bytea` is the one pattern match of a kind that is no text, and its operand no string.
    const isOdd = column !== 'blob' && chance(0.03);
    const op = pick(isOdd ? ODD : (OPS.get(column) ?? [...EQUALITY, ...RANGES]));
    const value =
      op === 'in'
        ? some([...(HELD.get(column) ?? []), ...(ASKED.get(column) ?? []), null], 4)
        : op === 'like'
          ? pick(PATTERNS)
          : op === 'has-key'
            ? pick(KEYS)
            : op.startsWith('is-')
              ? null
              : operand(column);
    return { column, op, value };
  };
  const node = (depth: number): Record<string, unknown> => {
    if (depth >= 4 || chance(0.5)) return leaf();
    const members = () => Array.from({ length: below(3) }, () => node(depth + 1));
    const kind = pick(['or', 'and', 'via', 'none', 'none'] as const);
    if (kind === 'or' || kind === 'and') return { [kind]: members() };
    const compared = pick(COMPARED);
    const hop = {
      column: pick(compared),
      entity: pick([NAMES.heads, NAMES.lines]),
      target: pick(compared),
    };
    return { [kind]: hop, where: members() };
  };
  const filters = (): Record<string, unknown>[] => Array.from({ length: below(3) }, () => node(1));
  const measureFilter = () =>
    Array.from({ length: below(3) }, () => {
      const { column, op, value } = leaf();
      return [column, op, value];
    });
  const measures = (): Record<string, unknown> =>
    Object.fromEntries(
      Array.from({ length: 1 + below(3) }, (_, at) => {
        const fn = pick(FNS);
        const column =
          fn === 'countDistinct'
            ? pick(['ref', 'word', 'note', 'n', 'big', 'flag'] as const)
            : pick(['n', 'big', 'rate', 'n', 'big', 'rate', 'price', 'at', 'day'] as const);
        const where = chance(0.5) ? {} : { where: measureFilter() };
        return [`m${at}`, { fn, ...(fn === 'count' && chance(0.5) ? {} : { column }), ...where }];
      }),
    );
  const bucket = () => ({
    on: pick(['at', 'deletedAt'] as const),
    unit: pick(UNITS),
    timeZone: pick(ZONES),
  });

  const question = (): Question => {
    const base = { of: pick(['heads', 'lines'] as const), where: filters() };
    switch (
      pick([
        'page',
        'page',
        'count',
        'countBy',
        'aggregate',
        'aggregateBy',
        'aggregateBy',
        'latestBy',
        'series',
      ])
    ) {
      case 'page':
        return {
          ...base,
          call: 'page',
          order: some(SORTED, 3).map((column) => [column, pick(['asc', 'desc'] as const)]),
          size: 1 + below(5),
        };
      case 'countBy':
        return {
          ...base,
          call: 'countBy',
          column: pick(['ref', 'word', 'note', 'n', 'big', 'flag'] as const),
          ...(chance(0.5) ? {} : { filter: measureFilter() }),
        };
      case 'aggregate':
        return { ...base, call: 'aggregate', measures: measures() };
      case 'aggregateBy': {
        const by = some(GROUPED, 3);
        return {
          ...base,
          call: 'aggregateBy',
          by,
          measures: measures(),
          ...(chance(0.4) || by.length === 0 ? { bucket: bucket() } : {}),
        };
      }
      case 'latestBy':
        return {
          ...base,
          call: 'latestBy',
          group: pick(['ref', 'word', 'n', 'big', 'flag'] as const),
          order: pick(SCALARS),
          direction: pick(['asc', 'desc'] as const),
        };
      case 'series':
        return {
          ...base,
          call: 'series',
          ...bucket(),
          value: chance(0.4) ? 'count' : { sum: pick(['n', 'big', 'rate', 'price'] as const) },
        };
      default:
        return { ...base, call: 'count' };
    }
  };
  return { rows, questions: Array.from({ length: questions }, question) };
}

/** The chain as this file drives it: its names come out of a generator, so its types say nothing. */
type Chain = Readonly<Record<string, (...args: readonly unknown[]) => unknown>>;

/** A name no driver answers to is a question nobody was asked, and two silences are no agreement. */
class NoSuchCall extends TypeError {}

const call = (on: Chain, name: string, ...args: readonly unknown[]): unknown => {
  const method = on[name];
  if (typeof method !== 'function') throw new NoSuchCall(`a table has no ${name}()`);
  return method.apply(on, [...args]);
};

const asked = async (chain: Chain, question: Question): Promise<unknown> => {
  let on = chain;
  for (const each of question['where'] as readonly unknown[]) {
    on = call(on, 'andWhereNode', each) as Chain;
  }
  const order = question['order'];
  switch (question.call) {
    case 'page': {
      for (const [column, direction] of order as readonly (readonly [string, string])[]) {
        on = call(on, 'orderBy', column, direction) as Chain;
      }
      const pages: unknown[] = [];
      let cursor: string | null = null;
      // Every page, so a seek is asked from each position the order puts a row at.
      do {
        const limited = call(on, 'limit', question['size']) as Chain;
        const from = cursor === null ? limited : (call(limited, 'after', cursor) as Chain);
        const page = (await call(from, 'page')) as { rows: unknown[]; nextCursor: string | null };
        pages.push(page.rows);
        cursor = page.nextCursor;
      } while (cursor !== null && pages.length <= IDS.length);
      return pages;
    }
    case 'countBy':
      return [
        ...((await call(on, 'countBy', question['column'], {
          ...(question['filter'] === undefined ? {} : { where: question['filter'] }),
        })) as ReadonlyMap<unknown, number>),
      ];
    case 'aggregate':
      return call(on, 'aggregate', question['measures']);
    case 'aggregateBy':
      return call(
        on,
        'aggregateBy',
        question['by'],
        question['measures'],
        ...(question['bucket'] === undefined ? [] : [{ bucket: question['bucket'] }]),
      );
    case 'latestBy':
      return call(on, 'latestBy', question['group'], { order, direction: question['direction'] });
    case 'series': {
      const { on: column, unit, timeZone, value } = question;
      return call(on, 'series', { on: column, unit, timeZone, value });
    }
    default:
      return call(on, 'count');
  }
};

/** An answer as text, or the code of the refusal: what two drivers have to agree on. */
export const answered = async (chain: Chain, question: Question): Promise<string> => {
  try {
    return Bun.inspect(await asked(chain, question), { depth: 12, sorted: true });
  } catch (error) {
    if (error instanceof NoSuchCall) throw error;
    return isUltimateError(error) ? error.code : `threw ${String(error)}`;
  }
};

export interface Disagreement {
  readonly seed: number;
  readonly question: string;
  readonly answers: readonly [memory: string, postgres: string];
}

/** What the two drivers answer differently over `seed`'s rows. `empty` clears both before it. */
export async function disagreements(
  entities: Entities,
  drivers: () => readonly [memory: Driver, postgres: Driver],
  seed: number,
  questions: number,
): Promise<readonly Disagreement[]> {
  const asking = agreementCase(seed, questions);
  const [memory, postgres] = drivers().map(
    (driver) => database(entities, { driver }) as unknown as Record<keyof Entities, Chain>,
  );
  if (memory === undefined || postgres === undefined) return [];
  for (const db of [memory, postgres]) {
    for (const name of ['heads', 'lines'] as const) {
      await call(db[name], 'insertAll', asking.rows[name]);
    }
  }
  const apart: Disagreement[] = [];
  for (const question of asking.questions) {
    const answers = [
      await answered(memory[question.of], question),
      await answered(postgres[question.of], question),
    ] as const;
    if (answers[0] !== answers[1])
      apart.push({ seed, question: Bun.inspect(question, { depth: 12 }), answers });
  }
  return apart;
}

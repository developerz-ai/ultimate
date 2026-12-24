// An operand the column's kind cannot hold, or spells another way, asked of BOTH drivers on the same
// rows: memory and Postgres (PGlite). An id out of a URL is the case — `/orders/99999999999` and
// `/orders/abc` were a 500 on Postgres and "no such row" in every unit test.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  generateMigration,
  type PgliteClient,
  pgliteClient,
  raw,
  statementsOf,
} from '@ultimat3/db';
import { t } from '@ultimat3/schema';
import { plainDate } from '@ultimat3/time';
import { boolean, integer, money, text, uuid } from './columns';
import { arrayOf, bigint, date, decimal, json } from './columns-data';
import { entity } from './entity';
import { memoryRepo } from './memory-repo';
import { beyondRange, equalsNoValue, spelledOperand } from './operand-value';
import { postgresRepo } from './pg-driver';
import { clearRegistry } from './registry';
import type { Repo } from './repo';
import type { Predicate } from './tenancy';

const rows = entity('operand_value_rows', {
  columns: {
    id: integer().primaryKey(),
    big: bigint().nullable(),
    price: money(),
    rate: decimal({ precision: 20, scale: 4 }).nullable(),
    flag: boolean().nullable(),
    day: date().nullable(),
    label: text({ max: 40 }).nullable(),
    ref: uuid().nullable(),
    tags: arrayOf(text()).nullable(),
    counts: arrayOf(integer()),
    rates: arrayOf(decimal({ precision: 10, scale: 2 })),
    data: json(t.object({ k: t.string })),
  },
});
type Row = typeof rows.$row;

const REF = '00000000-0000-7000-8000-000000000001';
const SEED: readonly Row[] = [
  {
    id: 0,
    big: '9223372036854775807',
    price: { minor: 3_000_000_000, currency: 'EUR' },
    rate: '10.0000',
    flag: true,
    day: plainDate('2026-03-29'),
    label: 'a',
    ref: REF,
    tags: ['a', 'b'],
    counts: [1, 2],
    rates: ['1.50'],
    data: { k: 'v' },
  },
  {
    id: 1,
    big: '-9223372036854775808',
    price: { minor: 5, currency: 'EUR' },
    rate: '1.5000',
    flag: false,
    day: plainDate('2024-02-29'),
    label: 'ΟΔΟΣ',
    ref: null,
    tags: ['a,b'],
    counts: [],
    rates: [],
    data: { k: 'w' },
  },
  {
    id: 2,
    big: null,
    price: { minor: 7, currency: 'EUR' },
    rate: null,
    flag: null,
    day: null,
    label: null,
    ref: null,
    tags: null,
    counts: [10],
    rates: ['2.00', '0.00'],
    data: { k: 'x' },
  },
];

let pglite: PgliteClient;
let memory: Repo<Row>;
let postgres: Repo<Row>;

beforeAll(async () => {
  pglite = pgliteClient();
  const { up } = generateMigration({
    entities: [rows.$describe()],
    name: 'operand value parity',
    now: new Date('2026-12-23T00:00:00.000Z'),
  });
  for (const statement of statementsOf(up)) await pglite.execute(raw(statement));
  memory = memoryRepo(rows);
  postgres = postgresRepo(rows, { client: pglite });
  for (const repo of [memory, postgres]) for (const row of SEED) await repo.insert(row);
}, 30_000);

afterAll(async () => {
  clearRegistry();
  await pglite.close();
});

const answer = async (repo: Repo<Row>, predicate: Predicate): Promise<unknown> => {
  try {
    const found = await repo.findMany({
      where: [predicate],
      orderBy: [{ column: 'id', direction: 'asc' }],
    });
    return found.rows.map((row) => row.id);
  } catch (error: unknown) {
    return (error as { code?: unknown }).code;
  }
};
/** Both drivers' answer when they agree; the pair when they do not, so a failure shows which. */
const both = async (column: string, op: Predicate['op'], value: unknown): Promise<unknown> => {
  const pair = [
    await answer(memory, { column, op, value }),
    await answer(postgres, { column, op, value }),
  ];
  return Bun.deepEquals(pair[0], pair[1]) ? pair[0] : pair;
};

const REFUSED = 'X_INVARIANT_VIOLATED';
const ALL = [0, 1, 2];

describe('a value the column cannot hold equals no row', () => {
  test.each([
    ['id', '99999999999'],
    ['id', '-2147483649'],
    ['id', 99_999_999_999],
    ['id', 'abc'],
    ['id', ''],
    ['id', '12abc'],
    ['big', '9223372036854775808'],
    ['big', '-9223372036854775809'],
    ['big', 1e30],
    ['big', 10n ** 40n],
    ['big', '9'.repeat(5_000)],
    ['big', 'abc'],
    ['rate', 'abc'],
    ['rate', ''],
    ['flag', 'maybe'],
    ['flag', 'o'],
    ['flag', 1],
    ['day', '2026-02-30'],
    ['day', '0000-01-01'],
    ['day', ''],
    ['label', 'a\u0000b'],
    ['label', 'q\ud83d'],
  ] as const)('%s against %p', async (column, value) => {
    expect(await both(column, 'eq', value)).toEqual([]);
    expect(await both(column, 'in', [value])).toEqual([]);
    expect(await both(column, 'in', [value, null])).toEqual(column === 'id' ? [] : [2]);
    // `is distinct from`: every row, the one holding NULL too.
    expect(await both(column, 'neq', value)).toEqual(ALL);
  });

  test('an id out of a URL is a row that is not there, and a write still says so', async () => {
    const codeOf = (error: unknown): unknown => (error as { code?: unknown }).code;
    for (const repo of [memory, postgres]) {
      for (const id of ['99999999999', 'abc']) {
        expect(await repo.findById(id)).toBeNull();
        expect(await repo.update(id, { label: 'x' }).catch(codeOf)).toBe('X_NOT_FOUND');
        expect(await repo.delete(id).catch(codeOf)).toBe('X_NOT_FOUND');
      }
      // The VALUE of a write is another question: refused, never wrapped or dropped.
      expect(await repo.updateWhere({ id: 0 }, { id: 99_999_999_999 }).catch(codeOf)).toBe(REFUSED);
    }
  });
});

describe('a range against a whole number past the column has an answer', () => {
  test.each([
    ['id', '99999999999', { gt: [], gte: [], lt: ALL, lte: ALL }],
    ['id', '-99999999999', { gt: ALL, gte: ALL, lt: [], lte: [] }],
    // NULL is on no side of anything.
    ['big', '9223372036854775808', { gt: [], gte: [], lt: [0, 1], lte: [0, 1] }],
    ['big', '-9223372036854775809', { gt: [0, 1], gte: [0, 1], lt: [], lte: [] }],
    ['big', '9223372036854775807', { gt: [], gte: [0], lt: [1], lte: [0, 1] }],
    // A money amount compares as a number and is an `int8` in the table, never an `int4`.
    ['price.minor', 2_999_999_999, { gt: [0], gte: [0], lt: [1, 2], lte: [1, 2] }],
  ] as const)('%s against %p', async (column, value, expected) => {
    for (const op of ['gt', 'gte', 'lt', 'lte'] as const) {
      expect([op, await both(column, op, value)]).toEqual([op, [...expected[op]]]);
    }
  });

  test.each([
    ['id', 'abc'],
    ['big', ''],
    ['rate', 'abc'],
    ['flag', 'maybe'],
    ['day', '2026-02-30'],
    ['label', 'a\u0000'],
  ] as const)('%s has no side of %p: refused by both', async (column, value) => {
    expect(await both(column, 'gt', value)).toBe(REFUSED);
    expect(await both(column, 'lte', value)).toBe(REFUSED);
  });
});

describe('a spelling Postgres parses is the value it parses to', () => {
  test.each([
    ['rate', '1e1', [0]],
    ['rate', '15e-1', [1]],
    ['rate', '.15E+1', [1]],
    ['flag', 'true', [0]],
    ['flag', ' T ', [0]],
    ['flag', 'off', [1]],
    ['flag', '0', [1]],
    ['day', '2026-3-29', [0]],
    ['day', '2026-03-29T23:00:00-05:00', [0]],
    ['id', ' +001 ', [1]],
  ] as const)('%s eq %p', async (column, value, expected) => {
    expect(await both(column, 'eq', value)).toEqual([...expected]);
  });

  test('ranges read the same spelling', async () => {
    expect(await both('rate', 'gte', '1e1')).toEqual([0]);
    expect(await both('rate', 'lt', 'Infinity')).toEqual([0, 1]);
    expect(await both('flag', 'gt', 'f')).toEqual([0]);
    expect(await both('day', 'lt', '2026-3-29')).toEqual([1]);
  });
});

describe('an operator the kind has no meaning for is refused by both drivers', () => {
  test.each([
    ['contains', ['id', 'big', 'rate', 'flag', 'day', 'ref']],
    ['contained-by', ['id', 'big', 'rate', 'flag', 'day', 'ref', 'label']],
    ['overlaps', ['id', 'big', 'rate', 'flag', 'day', 'ref', 'label', 'data']],
    ['has-key', ['id', 'big', 'rate', 'flag', 'day', 'ref', 'label', 'tags']],
  ] as const)('%s', async (op, columns) => {
    for (const column of columns) {
      expect([column, await both(column, op, 'a')]).toEqual([column, REFUSED]);
    }
  });

  test('a like pattern ending in its escape character is refused before any row is read', async () => {
    expect(await both('label', 'like', 'a\\')).toBe(REFUSED);
    expect(await both('label', 'like', 'a\\\\')).toEqual([]);
    expect(await both('label', 'like', 'a\u0000%')).toEqual([]);
    expect(await both('label', 'contains', 'a\u0000')).toEqual([]);
  });
});

describe('arrayOf(): elements are compared by their kind', () => {
  test('an element spelled as text is the value it names', async () => {
    expect(await both('counts', 'contains', ['1'])).toEqual([0]);
    expect(await both('counts', 'overlaps', ['10', '7'])).toEqual([2]);
    expect(await both('rates', 'contains', ['1.5'])).toEqual([0]);
    expect(await both('rates', 'contained-by', ['2', '0'])).toEqual([1, 2]);
  });

  test('a range orders element by element, never the joined text', async () => {
    // As text `10` sorts before `2`, and `a,b` after `a`.
    expect(await both('counts', 'gt', [2])).toEqual([2]);
    expect(await both('counts', 'lt', [1, 2, 0])).toEqual([0, 1]);
    expect(await both('tags', 'gte', ['a', 'c'])).toEqual([1]);
    expect(await both('tags', 'gt', [])).toEqual([0, 1]);
  });
});

test('a capital sigma is folded as Postgres folds it: one letter, wherever the word ends', async () => {
  expect(await answer(memory, { column: 'label', op: 'contains', value: 'δοσ' })).toEqual([1]);
});

describe('unit', () => {
  test('a value of the kind is handed on unchanged, and NULL is never "no value"', () => {
    for (const kind of ['uuid', 'integer', 'bigint', 'numeric', 'boolean', 'date'] as const) {
      expect(equalsNoValue(kind, null)).toBe(false);
      expect(spelledOperand(kind, undefined)).toBeUndefined();
    }
    expect(spelledOperand('integer', 'abc')).toBe('abc');
    expect(spelledOperand('jsonb', 'abc')).toBe('abc');
    expect(beyondRange('numeric', 10n ** 40n)).toBe(0);
    expect(beyondRange('integer', 'abc')).toBe(0);
  });
});

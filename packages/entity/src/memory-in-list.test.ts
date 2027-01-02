// An `in` list on the memory driver is looked up, not walked: read once per list, one lookup per row.
// The lookup may not change an answer, so every kind is held to what `eq` says of each value alone.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { t } from '@ultimat3/schema';
import { boolean, integer, money, text, timestamp, uuid } from './columns';
import { arrayOf, bigint, bytes, date, decimal, json } from './columns-data';
import { entity } from './entity';
import { docs, EQUAL, HELD, NOT_EQUAL } from './json-operand-fixture';
import { inListOf } from './memory-in-list';
import { matchesPredicate, rowMatcher } from './memory-match';
import { memoryRepo } from './memory-repo';
import { clearRegistry } from './registry';
import type { Predicate } from './tenancy';

const kinds = entity('in_list_kinds', {
  columns: {
    id: uuid().primaryKey(),
    ref: uuid().nullable(),
    seats: integer().nullable(),
    seq: bigint().nullable(),
    rate: decimal({ precision: 12, scale: 4 }).nullable(),
    at: timestamp().nullable(),
    day: date().nullable(),
    open: boolean().nullable(),
    label: text({ max: 40 }).nullable(),
    price: money().nullable(),
    tags: arrayOf(text({ max: 20 }).nullable()).nullable(),
    ranks: arrayOf(integer()).nullable(),
    blob: bytes().nullable(),
    data: json(t.json()).nullable(),
  },
});

afterAll(() => {
  clearRegistry();
});

const ID = '00000000-0000-7000-8000-0000000000af';
const OTHER = '00000000-0000-7000-8000-0000000000bf';
const AT = new Date('2026-08-22T10:00:00.000Z');
const BLOB = new Uint8Array([1, 2]);

/** One column: what rows hold, and what a list may name. `null` is on both sides of every one. */
const CASES: readonly (readonly [string, readonly unknown[], readonly unknown[]])[] = [
  [
    'ref',
    [ID, ID.toUpperCase(), OTHER],
    [ID, ID.toUpperCase(), `{${ID}}`, ID.replaceAll('-', ''), 'not-a-uuid', ''],
  ],
  // `2 ** 60` is a number whose text is not its digits.
  ['seats', [7, 0, -0, -1, '7'], [7, '7', '007', 7n, 0, -0, '+7', 2 ** 40, 'abc', true]],
  [
    'seq',
    ['10', '0', '9007199254740993', '1152921504606846976'],
    [10, 10n, '10', '010', '+10', 9007199254740993n, 9007199254740992, 2 ** 60, 2n ** 70n, 'x'],
  ],
  [
    'rate',
    ['2.5000', '0.0000', '1000.0000', '.5', 'NaN', '-3.1000'],
    [2.5, '2.5', '2.50', 0, -0, '-0.0', '1e3', 1000n, '.5', 0.5, 'NaN', -3.1, 'x'],
  ],
  [
    'at',
    [AT, new Date(0)],
    [
      AT,
      new Date(AT),
      AT.toISOString(),
      '2026-08-22T12:00:00+02:00',
      '2026-08-22T10:00',
      '2026-08-22T10:00:00.000001Z',
      '1970-01-01',
    ],
  ],
  ['day', ['2026-08-22', '2026-01-02'], [AT, '2026-08-22', '2026-1-2', '2026-02-30', 'x']],
  ['open', [true, false], [true, false, 'yes', 'off', 'true', 1, 'maybe']],
  // Text is its characters: no digits, no case and no kind of another value read into it.
  ['label', ['a', 'A', '10', '7', 'true', ''], ['a', '10', '010', 10, true, '', 'null', 'a\u0000']],
  [
    'price.minor',
    [
      { minor: 500, currency: 'EUR' },
      // Past what a column holds, and still compared by amount: its text is rounded.
      { minor: 2 ** 60, currency: 'EUR' },
    ],
    [500, '500', 500n, 5, 2n ** 60n, 2 ** 60],
  ],
  ['price.currency', [{ minor: 500, currency: 'EUR' }], ['EUR', 'eur', 'USD']],
  [
    'tags',
    [['a', 'b'], [], [null], ['a,b'], ['a', null]],
    [['a', 'b'], ['b', 'a'], [], [null], ['a,b'], ['a', undefined], ['a'], 'a'],
  ],
  ['ranks', [[1, 2], [10]], [[1, 2], ['1', 2n], [1], [10], ['010']]],
  ['blob', [BLOB, new Uint8Array([3])], [BLOB, new Uint8Array([1, 2])]],
];

/** Postgres' own order of `bytea`, which neither identity nor the text of a list answers. */
const BYTES = [[], [1], [1, 2], [2], [10], [10, 0], [200]].map((each) => new Uint8Array(each));

const rowOf = (column: string, held: unknown): Record<string, unknown> => ({
  id: OTHER,
  [column.split('.')[0] ?? column]: held,
});

/** What the list has to answer: any value of it alone, a `null` as the NULL test it is. */
const anyOf = (row: unknown, column: string, list: readonly unknown[]): boolean =>
  list.some((value) =>
    matchesPredicate(
      kinds,
      row,
      value === null || value === undefined
        ? { column, op: 'is-null', value: null }
        : { column, op: 'eq', value },
    ),
  );

const shown = (value: unknown): string => Bun.inspect(value);

describe('bytes() is compared by its bytes', () => {
  const holds = (held: Uint8Array, op: Predicate['op'], value: unknown): boolean =>
    matchesPredicate(kinds, rowOf('blob', held), { column: 'blob', op, value });

  test('equal, distinct, ordered and in a list, whichever array holds them', () => {
    for (const [at, left] of BYTES.entries()) {
      for (const [than, right] of BYTES.entries()) {
        const other = new Uint8Array(right);
        const order = Math.sign(at - than);
        const label = `${shown(left)} ${shown(right)}`;
        expect([label, holds(left, 'eq', other)]).toEqual([label, order === 0]);
        expect([label, holds(left, 'neq', other)]).toEqual([label, order !== 0]);
        expect([label, holds(left, 'in', [other])]).toEqual([label, order === 0]);
        expect([label, holds(left, 'lt', other)]).toEqual([label, order < 0]);
        expect([label, holds(left, 'gte', other)]).toEqual([label, order >= 0]);
      }
    }
  });
});

describe('an in list answers what eq answers for each of its values', () => {
  test.each(CASES)('%s', (column, held, asked) => {
    let found = 0;
    for (const value of [...held, null, undefined]) {
      const row = rowOf(column, value);
      for (const list of [
        ...asked.map((each) => [each]),
        ...asked.map((_, at) => asked.slice(at)),
        [null],
        [...asked, null],
        [],
      ]) {
        const answer = matchesPredicate(kinds, row, { column, op: 'in', value: list });
        const label = `${shown(value)} in ${list.map(shown).join(' | ')}`;
        expect(`${label}: ${answer}`).toBe(`${label}: ${anyOf(row, column, list)}`);
        if (answer) found += 1;
      }
    }
    // Answers of both sorts, or the comparison above proves nothing.
    expect(found).toBeGreaterThan(4);
  });

  test('json(): the table both drivers are held to, and JSON text among it', () => {
    const asked = [...EQUAL.map(([value]) => value), ...NOT_EQUAL.map(([value]) => value), '5'];
    for (const [label, data] of HELD) {
      const row = { id: ID, label, data, note: null };
      const each = asked.map((value) =>
        matchesPredicate(docs, row, { column: 'data', op: 'eq', value }),
      );
      expect(
        asked.map((value) =>
          matchesPredicate(docs, row, { column: 'data', op: 'in', value: [value] }),
        ),
      ).toEqual(each);
      expect(matchesPredicate(docs, row, { column: 'data', op: 'in', value: asked })).toBe(
        each.includes(true),
      );
    }
  });
});

describe('a list is read once', () => {
  let reads = 0;
  const counted = {
    a: 1,
    toJSON: () => {
      reads += 1;
      return { a: 1 };
    },
  };
  const readsFor = (rows: number): number => {
    reads = 0;
    const holds = rowMatcher(kinds, [{ column: 'data', op: 'in', value: [counted] }]);
    for (let at = 0; at < rows; at += 1) expect(holds(rowOf('data', { a: at }))).toBe(at === 1);
    return reads;
  };
  let once = 0;
  beforeAll(() => {
    once = readsFor(1);
  });

  test('its values are judged as often for 500 rows as for one', () => {
    expect(once).toBeGreaterThan(0);
    expect(readsFor(500)).toBe(once);
  });

  test('a read of the driver walks it as often over 300 rows as over one', async () => {
    const visits = async (stored: number): Promise<number> => {
      const repo = memoryRepo(kinds);
      await repo.insertAll(
        Array.from({ length: stored }, (_, at) =>
          kinds.$parse({
            id: `00000000-0000-7000-8000-${String(at).padStart(12, '0')}`,
            seats: at,
          }),
        ),
      );
      let seen = 0;
      const list = new Proxy([0, 299, 400], {
        get: (target, key, receiver) => {
          if (typeof key === 'string' && /^\d+$/.test(key)) seen += 1;
          return Reflect.get(target, key, receiver) as unknown;
        },
      });
      const where: Predicate[] = [{ column: 'seats', op: 'in', value: list }];
      const either: Predicate[] = [{ column: '$or', op: 'or', value: where }];
      const wanted = stored > 299 ? 2 : 1;
      expect((await repo.findMany({ where, limit: 50 })).rows).toHaveLength(wanted);
      expect(await repo.count({ where: either })).toBe(wanted);
      return seen;
    };
    expect(await visits(300)).toBe(await visits(1));
  });

  test('a list the caller changes between two rows is the changed list', () => {
    const list: unknown[] = [1];
    const predicate: Predicate = { column: 'seats', op: 'in', value: list };
    const holds = (seats: number) => matchesPredicate(kinds, rowOf('seats', seats), predicate);
    expect([holds(1), holds(2)]).toEqual([true, false]);
    list.push(2);
    expect([holds(1), holds(2)]).toEqual([true, true]);
    list[0] = 3;
    expect([holds(1), holds(2), holds(3)]).toEqual([false, true, true]);
  });

  test.each(['eq', 'neq', 'contains'] as const)(
    'a json() operand under %s is parsed once for 200 rows',
    (op) => {
      const asked = { a: 1, wide: Array.from({ length: 50 }, (_, at) => at) };
      const text = JSON.stringify(asked);
      const parse = spyOn(JSON, 'parse');
      try {
        const holds = rowMatcher(kinds, [{ column: 'data', op, value: asked }]);
        for (let at = 0; at < 200; at += 1) {
          expect(holds(rowOf('data', { a: at }))).toBe(op === 'neq');
        }
        expect(parse.mock.calls.filter(([given]) => given === text)).toHaveLength(1);
      } finally {
        parse.mockRestore();
      }
    },
  );

  test('a value the caller changes in place between two rows is the changed value, in the same tick', () => {
    const wanted = new Date(AT);
    const at: Predicate = { column: 'at', op: 'in', value: [wanted] };
    expect(matchesPredicate(kinds, rowOf('at', AT), at)).toBe(true);
    wanted.setTime(0);
    expect(matchesPredicate(kinds, rowOf('at', AT), at)).toBe(false);
    expect(matchesPredicate(kinds, rowOf('at', new Date(0)), at)).toBe(true);

    const value = { a: 1 };
    for (const data of [
      { column: 'data', op: 'in', value: [value] },
      { column: 'data', op: 'eq', value },
    ] as const) {
      value.a = 1;
      expect(matchesPredicate(kinds, rowOf('data', { a: 1 }), data)).toBe(true);
      value.a = 2;
      expect(matchesPredicate(kinds, rowOf('data', { a: 1 }), data)).toBe(false);
      expect(matchesPredicate(kinds, rowOf('data', { a: 2 }), data)).toBe(true);
    }
  });

  test('asked row by row with no pass, a list is kept while no value in it can change', () => {
    const column = { kind: 'text', elementKind: undefined } as const;
    const filings = (list: readonly unknown[]): number => {
      const predicate: Predicate = { column: 'label', op: 'in', value: list };
      let filed = 0;
      const operands = () => {
        filed += 1;
        return list;
      };
      for (let at = 0; at < 50; at += 1) {
        inListOf(kinds, predicate, list, column, operands, undefined);
      }
      return filed;
    };
    expect(filings(['a', 7, 7n, true, null])).toBe(1);
    expect(filings(['a', new Date(AT)])).toBe(50);
  });

  test('a hole asks for nothing, and an `undefined` put in its place for the rows with no value', () => {
    const value: unknown[] = new Array(1);
    const asked: Predicate = { column: 'label', op: 'in', value };
    const holds = () => matchesPredicate(kinds, rowOf('label', null), asked);
    expect(holds()).toBe(false);
    value[0] = undefined;
    expect(holds()).toBe(true);
    delete value[0];
    expect(holds()).toBe(false);
  });

  test('one predicate asked of another column is read as that column declares it', () => {
    const asked = { column: 'seats', op: 'in', value: ['007'] } as { column: string } & Predicate;
    expect(matchesPredicate(kinds, rowOf('seats', 7), asked)).toBe(true);
    asked.column = 'label';
    expect(matchesPredicate(kinds, rowOf('label', '7'), asked)).toBe(false);
    expect(matchesPredicate(kinds, rowOf('label', '007'), asked)).toBe(true);
  });

  test('one predicate asked of two entities is read as each column declares it', () => {
    const other = entity('in_list_text', {
      columns: { id: uuid().primaryKey(), seats: text({ max: 9 }) },
    });
    const predicate: Predicate = { column: 'seats', op: 'in', value: ['007'] };
    expect(matchesPredicate(kinds, rowOf('seats', 7), predicate)).toBe(true);
    expect(matchesPredicate(other, rowOf('seats', '7'), predicate)).toBe(false);
    expect(matchesPredicate(other, rowOf('seats', '007'), predicate)).toBe(true);
  });
});

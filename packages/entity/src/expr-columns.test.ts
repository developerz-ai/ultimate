// One column of a row against another: `c.endsAt.atLeast(c.startsAt)`, a range the right way round, and
// `c.a.eq(c.b)`. Each row is judged by the app and by the migration's CHECK on PGlite, and the two
// answers must be one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateMigration, pgliteClient, raw, sql, sqlState, statementsOf } from '@ultimat3/db';
import { plainDate } from '@ultimat3/time';
import { boolean, integer, money, text, timestamp, uuid } from './columns';
import { bigint, date, decimal } from './columns-data';
import { entity } from './entity';
import { invariantColumns } from './expr';
import { invariant } from './invariants';
import { clearRegistry } from './registry';

const PGLITE_BOOT_MS = 30_000;

const spans = entity('cols_spans', {
  columns: {
    id: uuid().primaryKey(),
    startsAt: timestamp().nullable(),
    endsAt: timestamp().nullable(),
    seenAt: timestamp().nullable(),
    firstDay: date().nullable(),
    lastDay: date().nullable(),
    seats: integer().nullable(),
    taken: bigint().nullable(),
    rate: decimal({ precision: 12, scale: 2 }).nullable(),
  },
  invariants: (c) => [
    invariant('span_ends_after_start', c.endsAt.atLeast(c.startsAt)),
    invariant('span_seen_at_start', c.seenAt.eq(c.startsAt)),
    invariant('span_days', c.lastDay.atLeast(c.firstDay)),
    invariant('span_seats', c.seats.atLeast(c.taken)),
    invariant('span_rate', c.rate.atLeast(c.taken)),
  ],
});

/** A row as the repository answers it: instants as `Date`, days and exact numbers as text. */
type Span = Omit<typeof spans.$row, 'id'>;
const at = (hour: number): Date => new Date(Date.UTC(2026, 0, 1, hour));
const BASE: Span = {
  startsAt: at(9),
  endsAt: at(10),
  seenAt: at(9),
  firstDay: plainDate('2026-01-31'),
  lastDay: plainDate('2026-02-01'),
  seats: 10,
  taken: '9',
  rate: '9.50',
};
const row = (over: Partial<Span>): Span => ({ ...BASE, ...over });

const CORPUS: readonly (readonly [string, Span, 'stored' | 'refused'])[] = [
  ['the right way round', row({}), 'stored'],
  ['an end at its start', row({ endsAt: at(9) }), 'stored'],
  ['an end before its start', row({ endsAt: at(8) }), 'refused'],
  ['no end yet', row({ endsAt: null }), 'stored'],
  ['no start, whatever the end', row({ startsAt: null, seenAt: null }), 'stored'],
  ['two instants that differ', row({ seenAt: at(7) }), 'refused'],
  ['one day', row({ lastDay: plainDate('2026-01-31') }), 'stored'],
  ['a day before', row({ lastDay: plainDate('2026-01-30') }), 'refused'],
  // By value: as text '10' sorts before '9'.
  ['as many taken as seats', row({ taken: '10', rate: '10' }), 'stored'],
  ['one more taken than seats', row({ taken: '11', rate: '11.00' }), 'refused'],
  ['a rate under a whole number by a cent', row({ taken: '10', rate: '9.99' }), 'refused'],
];

const client = pgliteClient();

beforeAll(async () => {
  const { up } = generateMigration({
    entities: [spans.$describe()],
    name: 'two columns',
    now: new Date('2026-12-24T00:00:00.000Z'),
  });
  for (const statement of statementsOf(up)) await client.execute(raw(statement));
}, PGLITE_BOOT_MS);

afterAll(async () => {
  clearRegistry();
  await client.close();
});

const byTheApp = (span: Span) =>
  spans.$invariants.every((rule) => rule.holds({ id: 'x', ...span })) ? 'stored' : 'refused';
const byTheCheck = (span: Span) =>
  client
    .execute(
      sql`insert into cols_spans (id, starts_at, ends_at, seen_at, first_day, last_day, seats, taken, rate)
          values (gen_random_uuid(), ${span.startsAt}, ${span.endsAt}, ${span.seenAt}, ${span.firstDay},
                  ${span.lastDay}, ${span.seats}, ${span.taken}, ${span.rate})`,
    )
    .then(
      () => 'stored',
      (error: unknown) => (sqlState(error) === '23514' ? 'refused' : Promise.reject(error)),
    );

describe('one column of a row against another', () => {
  test.each(CORPUS)('%s', async (_name, span, answer) => {
    expect({ app: byTheApp(span), check: await byTheCheck(span) }).toEqual({
      app: answer,
      check: answer,
    });
  });

  test('is a CHECK the migration writes, and says which column is short', () => {
    const [rule] = spans.$describe().invariants;
    expect(rule).toMatchObject({
      name: 'span_ends_after_start',
      sql: 'ends_at >= starts_at',
      message: 'endsAt must be at least startsAt',
    });
  });
});

describe('two columns with no order both sides agree on are refused where the rule is written', () => {
  const c = invariantColumns('cols_mixed', {
    at: timestamp(),
    day: date(),
    count: integer(),
    name: text(),
    other: text(),
    on: boolean(),
    price: money(),
    cost: money(),
  });

  test.each([
    [
      'an instant and a day: which day an instant is on depends on the zone',
      () => c.at.atLeast(c.day),
    ],
    ['a number and an instant', () => c.count.atLeast(c.at)],
    ['text: the database orders it by its collation', () => c.name.atLeast(c.other)],
    ['booleans', () => c.on.atLeast(c.on)],
    ['two whole amounts, which are three columns each', () => c.price.atLeast(c.cost)],
    ['two currencies', () => c.price.currency.atLeast(c.cost.currency)],
  ])('%s', (_name, declare) => {
    expect(declare).toThrow('X_INVARIANT_VIOLATED');
  });

  test('one part of each amount is a number', () => {
    const rule = c.price.minor.atLeast(c.cost.minor);
    expect(rule.toSql((path) => path.join('_'))).toBe('price_minor >= cost_minor');
    expect(rule.holds({ price: { minor: 5 }, cost: { minor: 5 } })).toBe(true);
    expect(rule.holds({ price: { minor: 4 }, cost: { minor: 5 } })).toBe(false);
  });
});

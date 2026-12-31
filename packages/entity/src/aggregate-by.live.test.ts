// `aggregateBy` against a real server AND memory in one assertion: groups, buckets, money per
// currency, distinct counts and every filter have to answer alike, and the statement is one.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { subscribe } from '@ultimat3/core';
import {
  generateMigration,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  statementsOf,
} from '@ultimat3/db';
import type { AggregateBySpec } from './aggregate-by';
import { boolean, integer, money, text, timestamp, uuid } from './columns';
import { bigint, date, decimal } from './columns-data';
import { MAX_GROUPS } from './count-by';
import { entity } from './entity';
import type { AskedMeasures, MeasureMap } from './measures';
import { memoryRepo } from './memory-repo';
import { postgresRepo } from './pg-driver';
import { clearRegistry } from './registry';
import type { FindManyArgs } from './repo';

const adminUrl = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof adminUrl === 'string' && adminUrl.length > 0;

const payments = entity('pg_group_payments', {
  columns: {
    id: uuid().primaryKey(),
    method: text({ max: 20 }).nullable(),
    status: text({ max: 20 }),
    buyerId: uuid().nullable(),
    settled: boolean(),
    batch: bigint().nullable(),
    day: date(),
    rate: decimal({ precision: 20, scale: 4 }),
    items: integer(),
    amount: money(),
    paidAt: timestamp().nullable(),
    deletedAt: timestamp().nullable(),
  },
});

type Payment = typeof payments.$row;

const DROP = 'drop table if exists "pg_group_payments" cascade';
const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const BUYER_A = 'aaaaaaaa-0000-7000-8000-000000000001';
const BUYER_B = 'bbbbbbbb-0000-7000-8000-000000000001';

const payment = (n: number, over: Partial<Payment>): Payment => ({
  id: id(n),
  method: 'card',
  status: 'paid',
  buyerId: BUYER_A,
  settled: true,
  batch: '9',
  day: '2026-03-28' as Payment['day'],
  rate: '0.1000',
  items: n,
  amount: { minor: n * 100, currency: 'EUR' },
  paidAt: new Date('2026-03-28T12:00:00.000Z'),
  deletedAt: null,
  ...over,
});

const ROWS: readonly Payment[] = [
  payment(1, {}),
  payment(2, { buyerId: BUYER_B, batch: '10' }),
  payment(3, { status: 'open', buyerId: null, settled: false }),
  payment(4, { method: 'bank', amount: { minor: 900, currency: 'USD' }, batch: null }),
  // 23:30 UTC on the 28th is the 29th in Berlin, whose clocks move that night.
  payment(5, { method: null, paidAt: new Date('2026-03-28T23:30:00.000Z') }),
  payment(6, { method: null, paidAt: null, day: '2026-03-30' as Payment['day'] }),
  payment(7, {
    deletedAt: new Date('2026-04-01T00:00:00.000Z'),
    amount: { minor: 1, currency: 'JPY' },
  }),
];

describe.skipIf(!hasPostgres)('live · postgres · aggregateBy', () => {
  let client: PostgresClient;

  beforeAll(async () => {
    client = postgresClient({ url: adminUrl ?? '' });
    setDbClient(client);
    await client.execute(raw(DROP));
    const migration = generateMigration({
      entities: [payments.$describe()],
      name: 'live groups',
      now: new Date('2026-11-11T00:00:00.000Z'),
    });
    for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
  });

  // Before each: the ceiling's test fills the table with rows of its own.
  beforeEach(async () => {
    await client.execute(raw('truncate "pg_group_payments"'));
    await postgresRepo(payments).insertAll(ROWS);
  });

  afterAll(async () => {
    await client.execute(raw(DROP));
    await client.close();
    setDbClient(undefined);
  });

  const both = async (
    spec: AggregateBySpec,
    expected: readonly Readonly<Record<string, unknown>>[],
    args: FindManyArgs = {},
  ): Promise<void> => {
    expect(await postgresRepo(payments).aggregateBy?.(spec, args)).toEqual([...expected]);
    expect(await memoryRepo(payments, ROWS).aggregateBy?.(spec, args)).toEqual([...expected]);
  };

  const codeOf = async (run: () => Promise<unknown> | undefined): Promise<string> => {
    try {
      await run();
      return 'answered';
    } catch (error) {
      return String((error as { code?: string }).code);
    }
  };

  test('several columns, several measures, one order: the columns as given, null last', async () => {
    await both(
      {
        by: ['method', 'status'],
        measures: {
          n: { fn: 'count' },
          items: { fn: 'sum', column: 'items' },
          mean: { fn: 'avg', column: 'items' },
          buyers: { fn: 'countDistinct', column: 'buyerId' },
          first: { fn: 'min', column: 'paidAt' },
          settled: { fn: 'count', where: [{ column: 'settled', op: 'eq', value: true }] },
        },
      },
      [
        {
          method: 'bank',
          status: 'paid',
          n: 1,
          items: '4',
          mean: '4.000000',
          buyers: 1,
          first: ROWS[3]?.paidAt,
          settled: 1,
        },
        {
          method: 'card',
          status: 'open',
          n: 1,
          items: '3',
          mean: '3.000000',
          buyers: 0,
          first: ROWS[2]?.paidAt,
          settled: 0,
        },
        {
          method: 'card',
          status: 'paid',
          n: 2,
          items: '3',
          mean: '1.500000',
          buyers: 2,
          first: ROWS[0]?.paidAt,
          settled: 2,
        },
        {
          method: null,
          status: 'paid',
          n: 2,
          items: '11',
          mean: '5.500000',
          buyers: 1,
          first: ROWS[4]?.paidAt,
          settled: 2,
        },
      ],
    );
  });

  test('a sum over several currencies is one answer per currency, and refused without it', async () => {
    const gross = { gross: { fn: 'sum' as const, column: 'amount' } };
    await both({ by: ['amount.currency'], measures: gross }, [
      { 'amount.currency': 'EUR', gross: { minor: 1700, currency: 'EUR' } },
      { 'amount.currency': 'USD', gross: { minor: 900, currency: 'USD' } },
    ]);
    // A group of one currency is answered beside others: the refusal is per group, not per table.
    await both({ by: ['method'], measures: gross }, [
      { method: 'bank', gross: { minor: 900, currency: 'USD' } },
      { method: 'card', gross: { minor: 600, currency: 'EUR' } },
      { method: null, gross: { minor: 1100, currency: 'EUR' } },
    ]);
    const mixed = { by: ['settled'], measures: gross };
    expect(await codeOf(() => postgresRepo(payments).aggregateBy?.(mixed))).toBe(
      'X_AGGREGATE_MIXED_CURRENCY',
    );
    expect(await codeOf(() => memoryRepo(payments, ROWS).aggregateBy?.(mixed))).toBe(
      'X_AGGREGATE_MIXED_CURRENCY',
    );
  });

  test('a bucket of time beside a column, in the zone named; a row with no instant is in none', async () => {
    const n = { n: { fn: 'count' as const } };
    const berlin = { on: 'paidAt', unit: 'day', timeZone: 'Europe/Berlin' } as const;
    await both({ by: ['status'], measures: n, bucket: berlin }, [
      { bucket: new Date('2026-03-27T23:00:00.000Z'), status: 'open', n: 1 },
      { bucket: new Date('2026-03-27T23:00:00.000Z'), status: 'paid', n: 3 },
      { bucket: new Date('2026-03-28T23:00:00.000Z'), status: 'paid', n: 1 },
    ]);
    // The bucket orders first: the second day's `9` comes after the first day's `10` and `null`.
    await both({ by: ['batch'], measures: n, bucket: berlin }, [
      { bucket: new Date('2026-03-27T23:00:00.000Z'), batch: '9', n: 2 },
      { bucket: new Date('2026-03-27T23:00:00.000Z'), batch: '10', n: 1 },
      { bucket: new Date('2026-03-27T23:00:00.000Z'), batch: null, n: 1 },
      { bucket: new Date('2026-03-28T23:00:00.000Z'), batch: '9', n: 1 },
    ]);
    await both({ by: [], measures: n, bucket: { ...berlin, timeZone: 'UTC' } }, [
      { bucket: new Date('2026-03-28T00:00:00.000Z'), n: 5 },
    ]);
  });

  test('a bigint groups by its value and orders as a number, a date by its day, a uuid by its value', async () => {
    const n = { n: { fn: 'count' as const } };
    await both({ by: ['batch'], measures: n }, [
      { batch: '9', n: 4 },
      { batch: '10', n: 1 },
      { batch: null, n: 1 },
    ]);
    await both({ by: ['day'], measures: n }, [
      { day: '2026-03-28', n: 5 },
      { day: '2026-03-30', n: 1 },
    ]);
    await both({ by: ['buyerId', 'settled'], measures: n }, [
      { buyerId: BUYER_A, settled: true, n: 4 },
      { buyerId: BUYER_B, settled: true, n: 1 },
      { buyerId: null, settled: false, n: 1 },
    ]);
  });

  test('the chain bounds the rows: its filter, and a deleted row unless asked for', async () => {
    const spec = { by: ['amount.currency'], measures: { n: { fn: 'count' as const } } };
    await both(spec, [{ 'amount.currency': 'EUR', n: 1 }], {
      where: [{ column: 'status', op: 'eq', value: 'open' }],
    });
    await both(
      spec,
      [
        { 'amount.currency': 'EUR', n: 5 },
        { 'amount.currency': 'JPY', n: 1 },
        { 'amount.currency': 'USD', n: 1 },
      ],
      { includeDeleted: true },
    );
    await both(spec, [], { where: [{ column: 'status', op: 'eq', value: 'void' }] });
  });

  test('countDistinct in aggregate() too: NULL is no value, a filter narrows it', async () => {
    const asked: AskedMeasures = {
      buyers: { fn: 'countDistinct', column: 'buyerId' },
      openBuyers: {
        fn: 'countDistinct',
        column: 'buyerId',
        where: [{ column: 'status', op: 'eq', value: 'open' }],
      },
    };
    // As the chain hands it over: `MeasureFn` is the repositories of 33.4, and these two know more.
    const measures = asked as MeasureMap;
    const expected = { buyers: 2, openBuyers: 0 };
    expect(await postgresRepo(payments).aggregates?.(measures)).toEqual(expected);
    expect(await memoryRepo(payments, ROWS).aggregates?.(measures)).toEqual(expected);
  });

  test('one statement, attributed, however many measures; past the ceiling refused by both', async () => {
    const ops: string[] = [];
    const stop = subscribe('db.statement', (event) => {
      ops.push(String(event.payload.attribution?.op));
    });
    await postgresRepo(payments).aggregateBy?.({
      by: ['method', 'status'],
      measures: { n: { fn: 'count' }, gross: { fn: 'max', column: 'items' } },
    });
    stop();
    expect(ops).toEqual(['aggregateBy']);

    const many = Array.from({ length: MAX_GROUPS + 1 }, (_, n) =>
      payment(n + 1000, { status: `s${String(n)}` }),
    );
    const spec = { by: ['status'], measures: { n: { fn: 'count' as const } } };
    await client.execute(raw('truncate "pg_group_payments"'));
    await postgresRepo(payments).insertAll(many.slice(1));
    expect(await postgresRepo(payments).aggregateBy?.(spec)).toHaveLength(MAX_GROUPS);
    await postgresRepo(payments).insertAll(many.slice(0, 1));
    expect(await codeOf(() => postgresRepo(payments).aggregateBy?.(spec))).toBe(
      'X_INVARIANT_VIOLATED',
    );
    expect(await codeOf(() => memoryRepo(payments, many).aggregateBy?.(spec))).toBe(
      'X_INVARIANT_VIOLATED',
    );
  });
});

afterAll(() => {
  clearRegistry();
});

// `aggregate({ … })` and `countBy(col, { where })`: the answer through the typed chain on memory,
// the ONE statement Postgres is sent (a recording client), and every refusal — judged before a row
// is read, identically in both drivers. Parity against a real server: `pg-measures.live.test.ts`.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { type RecordingClient, recordingClient, setDbClient } from '@ultimat3/db';
import { integer, money, text, timestamp, uuid } from './columns';
import { MAX_GROUPS } from './count-by';
import { entity } from './entity';
import type { EntityError } from './errors';
import { MAX_MEASURES, type MeasureFn } from './measures';
import { memoryRepo } from './memory-repo';
import { postgresRepo } from './pg-driver';
import { tableFor } from './query';
import { clearRegistry } from './registry';
import type { Repo } from './repo';

const orders = entity('measures_test_orders', {
  columns: {
    id: uuid().primaryKey(),
    status: text({ max: 20 }),
    customer: text({ max: 20 }),
    items: integer(),
    total: money(),
    at: timestamp(),
    deletedAt: timestamp().nullable(),
  },
});

type Order = typeof orders.$row;

const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const order = (n: number, status: string, customer: string, items: number, minor: number) =>
  ({
    id: id(n),
    status,
    customer,
    items,
    total: { minor, currency: 'USD' },
    at: new Date(Date.UTC(2026, 0, n)),
    deletedAt: null,
  }) satisfies Order;

const ROWS: readonly Order[] = [
  order(1, 'paid', 'ann', 2, 1000),
  order(2, 'paid', 'bob', 1, 250),
  order(3, 'open', 'ann', 5, 4000),
  order(4, 'void', 'cyd', 3, 99),
];

let client: RecordingClient;

beforeEach(() => {
  client = recordingClient();
  setDbClient(client);
});

afterAll(() => {
  setDbClient(undefined);
  clearRegistry();
});

const table = () => tableFor(orders, memoryRepo(orders, ROWS));

const caught = async (run: () => Promise<unknown>): Promise<EntityError | undefined> => {
  try {
    await run();
    return undefined;
  } catch (error) {
    return error as EntityError;
  }
};

describe('aggregate({ … }) on the chain', () => {
  test('several measures, each with its own filter, one answer', async () => {
    const answer = await table().aggregate({
      all: { fn: 'count' },
      paid: { fn: 'count', where: [['status', 'eq', 'paid']] },
      revenue: { fn: 'sum', column: 'total', where: [['status', 'eq', 'paid']] },
      items: { fn: 'sum', column: 'items' },
      mean: { fn: 'avg', column: 'items' },
      first: { fn: 'min', column: 'at' },
      none: { fn: 'max', column: 'items', where: [['status', 'eq', 'refunded']] },
      noneCounted: { fn: 'count', where: [['status', 'eq', 'refunded']] },
    });
    expect(answer).toEqual({
      all: 4,
      paid: 2,
      revenue: { minor: 1250, currency: 'USD' },
      items: '11',
      mean: '2.750000',
      first: new Date(Date.UTC(2026, 0, 1)),
      none: null,
      noneCounted: 0,
    });
  });

  test('a measure filter narrows inside the chain, never widens it', async () => {
    const answer = await table()
      .andWhere('customer', 'eq', 'ann')
      .aggregate({ paid: { fn: 'count', where: [['status', 'eq', 'paid']] } });
    expect(answer).toEqual({ paid: 1 });
  });

  test('countBy with where keeps every group and counts only the rows it keeps', async () => {
    const counts = await table().countBy('customer', { where: [['status', 'eq', 'paid']] });
    expect([...counts]).toEqual([
      ['ann', 1],
      ['bob', 1],
      ['cyd', 0],
    ]);
  });
});

describe('the Postgres statement', () => {
  test('is ONE statement with a filter per measure', async () => {
    client.on('select', { rows: [{ m0: '4', m1: '2', m2: '1250', u2: 'USD/' }] });
    const answer = await postgresRepo(orders).aggregates?.({
      all: { fn: 'count' },
      paid: { fn: 'count', where: [{ column: 'status', op: 'eq', value: 'paid' }] },
      revenue: { fn: 'sum', column: 'total' },
    });
    expect(client.texts).toHaveLength(1);
    const text = client.texts[0] ?? '';
    expect(text).toContain('count(*)::text as "m0"');
    expect(text).toContain('count(*) filter (where "status" = $1)::text as "m1"');
    expect(text).toContain('sum("total_minor")::text as "m2"');
    expect(text).toContain('string_agg(distinct "total_currency"');
    expect(text).toContain('"deleted_at" is null');
    expect(answer).toEqual({ all: 4, paid: 2, revenue: { minor: 1250, currency: 'USD' } });
  });

  test('two currencies in one money measure are refused, as sum() refuses them', async () => {
    client.on('select', { rows: [{ m0: '1250', u0: 'EUR/,USD/' }] });
    const error = await caught(
      () =>
        postgresRepo(orders).aggregates?.({ revenue: { fn: 'sum', column: 'total' } }) ??
        Promise.resolve(),
    );
    expect(error?.code).toBe('X_AGGREGATE_MIXED_CURRENCY');
  });

  // Between two statements a row can change its currency: the amount it had, in the one it has.
  test('a money sum and a money series are ONE statement each, with the units in it', async () => {
    client.on('select', { rows: [{ agg_value: '1250', agg_units: 'USD/' }] });
    expect(await postgresRepo(orders).aggregate('sum', 'total')).toEqual({
      minor: 1250,
      currency: 'USD',
    });
    const at = Date.UTC(2026, 0, 1);
    client.on('with', {
      rows: [{ bucket_ms: at, bucket_count: '2', bucket_value: '1250', bucket_units: 'USD/2' }],
    });
    const spec = { on: 'at', unit: 'day', timeZone: 'UTC', value: { sum: 'total' } } as const;
    expect(await postgresRepo(orders).series?.(spec)).toEqual([
      { bucket: new Date(at), value: { minor: 1250, currency: 'USD', scale: 2 } },
    ]);
    expect(client.texts).toHaveLength(2);
  });

  test('countBy with where is a filtered count, grouped as before', async () => {
    client.on('select', { rows: [{ group_value: 'ann', group_count: '1' }] });
    await postgresRepo(orders).countBy(
      'customer',
      {},
      {
        where: [{ column: 'status', op: 'eq', value: 'paid' }],
      },
    );
    expect(client.texts.at(-1)).toContain('count(*) filter (where "status" = $1) as group_count');
  });
});

describe('refusals, before a row is read, in both drivers', () => {
  const both = async (measures: unknown): Promise<readonly (string | undefined)[]> => {
    const run = (repo: Repo<Order>) =>
      caught(() => repo.aggregates?.(measures as never) ?? Promise.resolve());
    return [(await run(memoryRepo(orders, ROWS)))?.code, (await run(postgresRepo(orders)))?.code];
  };

  test.each([
    ['no measures', {}],
    ['an unknown fn', { x: { fn: 'median', column: 'items' } }],
    ['a sum with no column', { x: { fn: 'sum' } }],
    ['avg over money', { x: { fn: 'avg', column: 'total' } }],
    ['sum over text', { x: { fn: 'sum', column: 'status' } }],
    ['a count of a column never declared', { x: { fn: 'count', column: 'nope' } }],
    [
      'a filter on a column never declared',
      { x: { fn: 'count', where: [{ column: 'nope', op: 'eq', value: 1 }] } },
    ],
    [
      'a filter with an unknown operator',
      { x: { fn: 'count', where: [{ column: 'status', op: '>', value: 1 }] } },
    ],
    ['a measure that is not an object', { x: 5 }],
  ])('%s', async (_, measures) => {
    const codes = await both(measures);
    expect(codes[0]).toBeDefined();
    expect(codes[1]).toBe(codes[0]);
    expect(client.texts).toEqual([]);
  });

  // `null` is how untyped code says "I have no value", and a count of every row is no answer to it.
  test.each([
    ['null', null],
    ['one predicate and no list', { column: 'status', op: 'eq', value: 'paid' }],
    ['a hole in the list', [null]],
  ])('countBy with a where that is %s', async (_, where) => {
    const options = { where } as never;
    const answers = [
      await caught(() => memoryRepo(orders, ROWS).countBy('customer', {}, options)),
      await caught(() => postgresRepo(orders).countBy('customer', {}, options)),
      await caught(() => table().countBy('customer', options)),
    ];
    expect(answers.map((error) => error?.code)).toEqual(
      Array.from({ length: 3 }, () => 'X_AGGREGATE_UNSUPPORTED'),
    );
    expect(client.texts).toEqual([]);
  });

  test(`more than ${MAX_MEASURES} measures`, async () => {
    const many = Object.fromEntries(
      Array.from({ length: MAX_MEASURES + 1 }, (_, n) => [`m${n}`, { fn: 'count' }]),
    );
    expect(await both(many)).toEqual(['X_AGGREGATE_UNSUPPORTED', 'X_AGGREGATE_UNSUPPORTED']);
  });

  test('a chain filter operator outside the vocabulary is refused on the chain', async () => {
    const error = await caught(() =>
      table().aggregate({ x: { fn: 'count', where: [['status', '>' as never, 1]] } }),
    );
    expect(error?.code).toBe('X_ENTITY_OPERATOR_UNKNOWN');
  });

  test('a repository without aggregates() is refused with the code, not a TypeError', async () => {
    const { aggregates: _, ...bare } = memoryRepo(orders, ROWS);
    const error = await caught(() => tableFor(orders, bare).aggregate({ x: { fn: 'count' } }));
    expect(error?.code).toBe('X_AGGREGATE_UNSUPPORTED');
  });

  test('one written before countDistinct is never handed it, and is asked countBy', async () => {
    const { aggregateBy: _, ...repo } = memoryRepo(orders, ROWS);
    const asked: string[] = [];
    const before: typeof repo = {
      ...repo,
      aggregates: async (measures, args) => {
        // A `Record<MeasureFn, …>` of 33.4, which has no such word.
        const known: Record<MeasureFn, string> = {
          count: 'count',
          sum: 'sum',
          avg: 'avg',
          min: 'min',
          max: 'max',
        };
        asked.push(...Object.values(measures).map(({ fn }) => known[fn].toUpperCase()));
        return (await repo.aggregates?.(measures, args)) ?? {};
      },
    };
    const measures = {
      customers: { fn: 'countDistinct', column: 'customer' },
      n: { fn: 'count' },
      paying: { fn: 'countDistinct', column: 'customer', where: [['status', 'eq', 'paid']] },
      nobody: { fn: 'countDistinct', column: 'customer', where: [['status', 'eq', 'none']] },
    } as const;
    const expected = { customers: 3, n: 4, paying: 2, nobody: 0 };
    expect(await tableFor(orders, before).aggregate(measures)).toEqual(expected);
    expect(asked).toEqual(['COUNT']);
    expect(await tableFor(orders, memoryRepo(orders, ROWS)).aggregate(measures)).toEqual(expected);
    // With nothing left to ask it, it is not asked: no measures is a refusal of its own.
    const { customers } = measures;
    expect(await tableFor(orders, before).aggregate({ customers })).toEqual({ customers: 3 });
    expect(asked).toEqual(['COUNT']);
    const error = await caught(() => tableFor(orders, before).aggregate({}));
    expect(error?.code).toBe('X_AGGREGATE_UNSUPPORTED');
  });

  test('its groups are those the filter leaves, so more than one answer holds are no refusal', async () => {
    const many = Array.from({ length: MAX_GROUPS + 1 }, (_, n) =>
      order(n, n === 0 ? 'paid' : 'open', `c${n}`, 1, 1),
    );
    const { aggregateBy: _, ...before } = memoryRepo(orders, many);
    const where = [['status', 'eq', 'paid']] as const;
    expect(
      await tableFor(orders, before).aggregate({
        paying: { fn: 'countDistinct', column: 'customer', where },
      }),
    ).toEqual({ paying: 1 });
  });

  test('a NULL is none of its values, and not the group too many either', async () => {
    const notes = entity('measures_test_notes', {
      columns: { id: uuid().primaryKey(), label: text({ max: 20 }).nullable() },
    });
    const rows = Array.from({ length: MAX_GROUPS + 1 }, (_, n) => ({
      id: id(n),
      label: n === 0 ? null : `l${n}`,
    }));
    const { aggregateBy: _, ...before } = memoryRepo(notes, rows);
    const measures = { labels: { fn: 'countDistinct', column: 'label' } } as const;
    for (const repo of [before, memoryRepo(notes, rows)]) {
      expect(await tableFor(notes, repo).aggregate(measures)).toEqual({ labels: MAX_GROUPS });
    }
  });

  test('the ceiling is the call’s: what such a repository is asked piecemeal counts as well', async () => {
    const { aggregateBy: _, ...before } = memoryRepo(orders, ROWS);
    const measures = (distinct: number, plain: number) =>
      Object.fromEntries([
        ...Array.from({ length: distinct }, (_, n) => [
          `d${n}`,
          { fn: 'countDistinct' as const, column: 'customer' as const },
        ]),
        ...Array.from({ length: plain }, (_, n) => [`c${n}`, { fn: 'count' as const }]),
      ]);
    for (const repo of [before, memoryRepo(orders, ROWS)]) {
      const table = tableFor(orders, repo);
      for (const [distinct, plain] of [
        [MAX_MEASURES + 1, 0],
        [1, MAX_MEASURES],
      ] as const) {
        const error = await caught(() => table.aggregate(measures(distinct, plain)));
        expect([error?.code, error?.cause]).toEqual([
          'X_AGGREGATE_UNSUPPORTED',
          expect.stringContaining(`${MAX_MEASURES + 1} measures in one statement`),
        ]);
      }
      expect(Object.keys(await table.aggregate(measures(1, MAX_MEASURES - 1)))).toHaveLength(
        MAX_MEASURES,
      );
    }
  });
});

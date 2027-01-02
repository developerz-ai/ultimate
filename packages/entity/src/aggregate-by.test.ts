// `aggregateBy([…], { … })` on the typed chain: what it infers, what the memory driver answers, the
// ONE statement Postgres is sent, and every refusal — judged before a row is read, alike in both
// drivers. Parity against a real server: `aggregate-by.live.test.ts`.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { subscribe } from '@ultimat3/core';
import { type RecordingClient, recordingClient, setDbClient } from '@ultimat3/db';
import { type DriverFilter, type DriverRepo, defineDriver, selectRows, valueAt } from './adapter';
import type { AggregateBySpec } from './aggregate-by';
import { integer, money, text, timestamp, uuid } from './columns';
import { decimal } from './columns-data';
import { MAX_GROUPS } from './count-by';
import { database, memoryDriver } from './database';
import { type EntityCore, entity } from './entity';
import type { EntityError } from './errors';
import { memoryRepo } from './memory-repo';
import { postgresRepo } from './pg-driver';
import { tableFor } from './query';
import { clearRegistry } from './registry';
import { sealedRepo } from './sealed-repo';
import type { Predicate } from './tenancy';

const sales = entity('group_test_sales', {
  tenant: 'orgId',
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid(),
    method: text({ max: 20 }).nullable(),
    status: text({ max: 20 }),
    items: integer(),
    rate: decimal({ precision: 10, scale: 2 }),
    total: money(),
    at: timestamp(),
  },
});

type Sale = typeof sales.$row;

const ORG = '00000000-0000-7000-8000-00000000000a';
const OTHER = '00000000-0000-7000-8000-00000000000b';
const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const sale = (n: number, orgId: string, method: string | null, status: string): Sale => ({
  id: id(n),
  orgId,
  method,
  status,
  items: n,
  rate: '1.00',
  total: { minor: n, currency: 'EUR' },
  at: new Date(Date.UTC(2026, 0, n)),
});

const ROWS: readonly Sale[] = [
  sale(1, ORG, 'card', 'paid'),
  sale(2, ORG, 'card', 'paid'),
  sale(3, ORG, null, 'open'),
  sale(4, OTHER, 'card', 'paid'),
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

const chain = () => tableFor(sales, memoryRepo(sales, ROWS)).where({ orgId: ORG });

const caught = async (run: () => Promise<unknown> | undefined): Promise<EntityError> => {
  try {
    await run();
  } catch (error) {
    return error as EntityError;
  }
  return expect.unreachable('the call was answered');
};

describe('aggregateBy on the chain', () => {
  test('answers one typed row per group, inside the chain’s tenant', async () => {
    const rows = await chain().aggregateBy(['method', 'status'], {
      n: { fn: 'count' },
      gross: { fn: 'sum', column: 'total' },
      last: { fn: 'max', column: 'at' },
    });
    const [first] = rows;
    // The inference IS the assertion: a wrong one fails to compile.
    const method: string | null | undefined = first?.method;
    const n: number | undefined = first?.n;
    const last: Date | null | undefined = first?.last;
    // @ts-expect-error a bucket is on the row only when one was asked for
    void first?.bucket;
    expect([method, n, last]).toEqual(['card', 2, new Date(Date.UTC(2026, 0, 2))]);
    expect(rows).toEqual([
      {
        method: 'card',
        status: 'paid',
        n: 2,
        gross: { minor: 3, currency: 'EUR' },
        last: new Date(Date.UTC(2026, 0, 2)),
      },
      {
        method: null,
        status: 'open',
        n: 1,
        gross: { minor: 3, currency: 'EUR' },
        last: new Date(Date.UTC(2026, 0, 3)),
      },
    ]);
  });

  test('a column the call may not have asked for is optional on the row, as it is in the answer', async () => {
    const n = { n: { fn: 'count' } } as const;
    const key = 'method' as 'method' | 'status';
    const [one] = await chain().aggregateBy([key], n);
    const chosen: ('method' | 'status')[] = ['method'];
    const [any] = await chain().aggregateBy(chosen, n);
    for (const row of [one, any]) {
      if (row === undefined) expect.unreachable('no group');
      // @ts-expect-error nobody said that `status` was asked for
      expect(() => row.status.toUpperCase()).toThrow(TypeError);
      expect(Object.keys(row).sort()).toEqual(['method', 'n']);
    }
    // Beside it, one that was: promised, whatever `key` is.
    const [both] = await chain().aggregateBy(['status', key], n);
    if (both === undefined) expect.unreachable('no group');
    const status: string = both.status;
    expect(status).toBe('open');
  });

  test('a bucket is a Date on the row, a currency its own column', async () => {
    const rows = await chain().aggregateBy(
      ['total.currency'],
      { n: { fn: 'count' } },
      { bucket: { on: 'at', unit: 'month', timeZone: 'UTC' } },
    );
    const bucket: Date | undefined = rows[0]?.bucket;
    const currency: string | null | undefined = rows[0]?.['total.currency'];
    expect(rows).toHaveLength(1);
    expect([bucket, currency]).toEqual([new Date(Date.UTC(2026, 0, 1)), 'EUR']);
  });

  test('a bucket that may be absent is in neither form: the row could not promise it', () => {
    type Bucket = { readonly on: 'at'; readonly unit: 'day'; readonly timeZone: string };
    const maybe: { readonly bucket?: Bucket } = {};
    const n = { n: { fn: 'count' as const } };
    const written = (): unknown =>
      chain().aggregateBy<readonly ['status'], typeof n, Bucket>(
        ['status'],
        n,
        // @ts-expect-error the caller decides first: with a bucket, or without one
        maybe,
      );
    expect(written).toBeFunction();
  });

  test('a measure takes any name, one an object sets its prototype by as well', async () => {
    const measures = JSON.parse('{ "__proto__": { "fn": "count" }, "n": { "fn": "count" } }');
    const [group] = await chain().aggregateBy(['status'], measures);
    expect(Object.keys(group ?? {}).sort()).toEqual(['__proto__', 'n', 'status']);
    const all = await chain().aggregate(measures);
    expect(Object.entries(all).sort()).toEqual([
      ['__proto__', 3],
      ['n', 3],
    ]);
  });

  test('one group too many is what is refused, whatever a measure over the first would say', async () => {
    const rows = Array.from({ length: MAX_GROUPS + 1 }, (_, n) => sale(n, ORG, `m${n}`, 'paid'));
    // The first group holds two currencies: folding it is a refusal of its own.
    const [first, ...rest] = rows;
    const mixed = [{ ...first, id: id(9_000), total: { minor: 1, currency: 'USD' } }] as Sale[];
    const repo = memoryRepo(sales, [...(first === undefined ? [] : [first]), ...mixed, ...rest]);
    const spec = { by: ['method'], measures: { gross: { fn: 'sum' as const, column: 'total' } } };
    const args = { where: [{ column: 'orgId', op: 'eq' as const, value: ORG }] };
    expect((await caught(() => repo.aggregateBy?.(spec, args))).code).toBe('X_INVARIANT_VIOLATED');
    client.on('group by', {
      rows: rows.map(({ method }) => ({ g0: method, m0: '3', u0: 'EUR/,USD/' })),
    });
    const postgres = await caught(() => postgresRepo(sales).aggregateBy?.(spec, args));
    expect(postgres.code).toBe('X_INVARIANT_VIOLATED');
  });

  test('one group past MAX_GROUPS is refused, and the fix opens with the call to paste', async () => {
    const rows = Array.from({ length: MAX_GROUPS + 1 }, (_, n) => sale(n, ORG, `m${n}`, 'paid'));
    const wide = tableFor(sales, memoryRepo(sales, rows)).where({ orgId: ORG });
    const refused = await caught(() => wide.aggregateBy(['method'], { n: { fn: 'count' } }));
    expect(refused.code).toBe('X_INVARIANT_VIOLATED');
    expect(refused.fix).toStartWith(
      "db.group_test_sales.andWhere('method', 'in', <values>).aggregateBy(['method'], { … })   # ",
    );
  });

  test('an unscoped chain is refused, as every read of a tenant’s table is', async () => {
    const table = tableFor(sales, memoryRepo(sales, ROWS));
    const memory = await caught(() => table.aggregateBy(['status'], { n: { fn: 'count' } }));
    const postgres = await caught(() =>
      tableFor(sales, postgresRepo(sales)).aggregateBy(['status'], { n: { fn: 'count' } }),
    );
    expect([memory.code, postgres.code]).toEqual(['X_TENANCY_UNSCOPED', 'X_TENANCY_UNSCOPED']);
    expect(client.statements).toEqual([]);
  });
});

describe('the statement', () => {
  test('groups by position, names nothing after the caller, and keeps the chain’s filters', async () => {
    await tableFor(sales, postgresRepo(sales))
      .where({ orgId: ORG })
      .aggregateBy(
        ['method', 'total.currency'],
        { 'a "name"': { fn: 'countDistinct', column: 'status', where: [['items', 'gt', 1]] } },
        { bucket: { on: 'at', unit: 'day', timeZone: 'Europe/Berlin' } },
      );
    expect(client.statements.map((one) => one.text.replaceAll(/\s+/g, ' '))).toEqual([
      'select extract(epoch from date_trunc($1::text, "at", $2::text)) * 1000 as "bucket_ms", "method" as "g0", "total_currency" as "g1", count(distinct "status") filter (where "items" > $3)::text as "m0" from "group_test_sales" where "org_id" = $4 and "at" is not null group by 1, 2, 3 limit $5',
    ]);
  });
});

describe('what is refused, by both drivers and before anything is read', () => {
  const REFUSED: readonly (readonly [string, AggregateBySpec, string, RegExp])[] = [
    [
      'no column and no bucket',
      { by: [], measures: { n: { fn: 'count' } } },
      'X_AGGREGATE_UNSUPPORTED',
      /one group/,
    ],
    [
      'an instant as a column',
      { by: ['at'], measures: { n: { fn: 'count' } } },
      'X_AGGREGATE_UNSUPPORTED',
      /instant/,
    ],
    [
      'a decimal as a column',
      { by: ['rate'], measures: { n: { fn: 'count' } } },
      'X_AGGREGATE_UNSUPPORTED',
      /numeric column/,
    ],
    [
      'a whole amount',
      { by: ['total'], measures: { n: { fn: 'count' } } },
      'X_AGGREGATE_UNSUPPORTED',
      /money column/,
    ],
    [
      'an amount with no currency',
      { by: ['total.minor'], measures: { n: { fn: 'count' } } },
      'X_AGGREGATE_UNSUPPORTED',
      /no column "total.minor"/,
    ],
    [
      'an undeclared column',
      { by: ['nope'], measures: { n: { fn: 'count' } } },
      'X_AGGREGATE_UNSUPPORTED',
      /no column "nope"/,
    ],
    [
      'one column twice',
      { by: ['status', 'status'], measures: { n: { fn: 'count' } } },
      'X_AGGREGATE_UNSUPPORTED',
      /two outputs/,
    ],
    [
      'a measure named as a column is',
      { by: ['status'], measures: { status: { fn: 'count' } } },
      'X_AGGREGATE_UNSUPPORTED',
      /a column it groups by/,
    ],
    [
      'a measure named bucket beside one',
      {
        by: [],
        measures: { bucket: { fn: 'count' } },
        bucket: { on: 'at', unit: 'day', timeZone: 'UTC' },
      },
      'X_AGGREGATE_UNSUPPORTED',
      /the name of the bucket/,
    ],
    [
      'no measures',
      { by: ['status'], measures: {} },
      'X_AGGREGATE_UNSUPPORTED',
      /aggregateBy\(…\): no measures/,
    ],
    [
      'a distinct count of an amount',
      { by: ['status'], measures: { n: { fn: 'countDistinct', column: 'total' } } },
      'X_AGGREGATE_UNSUPPORTED',
      /money column/,
    ],
    [
      'a zone that is none',
      {
        by: [],
        measures: { n: { fn: 'count' } },
        bucket: { on: 'at', unit: 'day', timeZone: 'EST5' },
      },
      'X_ENTITY_SERIES_INVALID',
      /aggregateBy\(\): timeZone/,
    ],
    [
      'a hole in the list of columns',
      { by: new Array<string>(1), measures: { n: { fn: 'count' } } },
      'X_AGGREGATE_UNSUPPORTED',
      /a column to group by is a undefined/,
    ],
  ];

  for (const [name, spec, code, cause] of REFUSED) {
    test(name, async () => {
      const args = { where: [{ column: 'orgId', op: 'eq' as const, value: ORG }] };
      for (const repo of [memoryRepo(sales, ROWS), postgresRepo(sales)]) {
        const error = await caught(() => repo.aggregateBy?.(spec, args));
        expect([error.code, error.cause]).toEqual([code, expect.stringMatching(cause)]);
        expect(String(error.fix)).not.toContain('undefined');
      }
      expect(client.statements).toEqual([]);
    });
  }
});

describe('a measure’s filter is judged where no group is found', () => {
  test('on either driver: an operand no column of its kind is compared with', async () => {
    const where = [{ column: 'items', op: 'gt' as const, value: 'many' }];
    const spec = { by: ['status'], measures: { n: { fn: 'count' as const, where } } };
    const args = { where: [{ column: 'orgId', op: 'eq' as const, value: ORG }] };
    for (const repo of [memoryRepo(sales, []), postgresRepo(sales)]) {
      expect((await caught(() => repo.aggregateBy?.(spec, args))).code).toBe(
        'X_INVARIANT_VIOLATED',
      );
    }
  });
});

describe('every seam between the chain and the driver', () => {
  test('a repository without it is refused with the code, not a TypeError', async () => {
    const { aggregateBy: _, ...bare } = memoryRepo(sales, ROWS);
    const error = await caught(() =>
      tableFor(sales, bare)
        .where({ orgId: ORG })
        .aggregateBy(['status'], { n: { fn: 'count' } }),
    );
    expect(error.code).toBe('X_AGGREGATE_UNSUPPORTED');
  });

  test('a sealed column is refused as a group, a measure and a measure’s filter', async () => {
    const vault = entity('group_test_vault', {
      columns: { id: uuid().primaryKey(), label: text(), secret: text().sealed({ lookup: true }) },
    });
    const sealing = sealedRepo(vault, memoryRepo(vault, []));
    const n = { n: { fn: 'count' as const } };
    const where = [{ column: 'secret', op: 'eq' as const, value: 'x' }];
    const specs: readonly AggregateBySpec[] = [
      { by: ['secret'], measures: n },
      { by: ['label'], measures: { n: { fn: 'countDistinct', column: 'secret' } } },
      { by: ['label'], measures: { n: { fn: 'count', where } } },
    ];
    for (const spec of specs) {
      expect((await caught(() => sealing.aggregateBy?.(spec))).code).toBe(
        'X_ENTITY_SEALED_PREDICATE',
      );
    }
    // From untyped code: no bucket, as the planner behind it reads one.
    const untyped = { by: ['label'], measures: n, bucket: null } as unknown as AggregateBySpec;
    expect(await sealing.aggregateBy?.(untyped)).toEqual([]);
  });

  test('what untyped code sends for a list, a map or a measure is refused by name, sealed or not', async () => {
    const columns = () => ({ id: uuid().primaryKey(), label: text() });
    const plain = entity('group_test_plain', { columns: columns() });
    const vault = entity('group_test_untyped', {
      columns: { ...columns(), secret: text().sealed() },
    });
    const count = { n: { fn: 'count' } };
    const distinct = { fn: 'countDistinct', column: 'label' };
    const calls: readonly (readonly [columns: unknown, measures: unknown, says: RegExp])[] = [
      [null, count, /the columns to group by are not a list/],
      ['label', count, /the columns to group by are not a list/],
      [['label'], null, /the measures are null/],
      [['label'], { n: null }, /measure 'n' is null/],
      [['label'], { n: { fn: 'count', where: 'label' } }, /where is 'label', not a list/],
      [['label'], { n: { ...distinct, where: null } }, /where is null, not a list/],
      [['label'], { n: { ...distinct, where: [null] } }, /where holds null at 0/],
      [['label'], { n: { fn: 'count', where: [['label', 'eq', 'a'], null] } }, /holds null at 1/],
      [['label'], { n: { fn: 'count', where: Array(1) } }, /holds a undefined at 0/],
      [['label'], { n: { fn: 'count', where: [{ column: 'label', op: 'eq' }] } }, /a object at 0/],
      [['label'], { n: { fn: 'count', where: [[7, 'eq', 1]] } }, /a object at 0/],
    ];
    for (const [by, measures, says] of calls) {
      for (const core of [plain, vault]) {
        const repo = memoryRepo(core as typeof plain, []);
        const table = tableFor(core as typeof plain, repo);
        const error = await caught(() => table.aggregateBy(by as never, measures as never));
        expect([error.code, error.cause]).toEqual([
          'X_AGGREGATE_UNSUPPORTED',
          expect.stringMatching(says),
        ]);
        if (measures === count) continue;
        // The same of `aggregate`, and of a repository written before `aggregateBy`.
        const { aggregateBy: _, ...earlier } = repo;
        for (const over of [table, tableFor(core as typeof plain, earlier)]) {
          const refused = await caught(() => over.aggregate(measures as never));
          expect([refused.code, refused.cause]).toEqual([
            'X_AGGREGATE_UNSUPPORTED',
            expect.stringMatching(says),
          ]);
        }
      }
    }
  });

  test('a filter slot that holds no predicate is refused by name by a repository too, sealed or not', async () => {
    const columns = () => ({ id: uuid().primaryKey(), label: text() });
    const plain = entity('group_test_slots', { columns: columns() });
    const vault = entity('group_test_sealed_slots', {
      columns: { ...columns(), secret: text().sealed() },
    });
    for (const core of [plain, vault] as unknown as readonly (typeof plain)[]) {
      const repo = memoryRepo(core, []);
      for (const where of [[null], Array(1), [{}]] as unknown as readonly Predicate[][]) {
        const measures = { n: { fn: 'count', where } } as const;
        for (const call of [
          () => repo.aggregates?.(measures),
          () => repo.aggregateBy?.({ by: ['label'], measures }),
          () => repo.countBy('label', {}, { where }),
          () => tableFor(core, repo).countBy('label', { where: where as never }),
        ]) {
          const error = await caught(call);
          expect([error.code, error.cause]).toEqual([
            'X_AGGREGATE_UNSUPPORTED',
            expect.stringMatching(/where holds .* at 0/),
          ]);
        }
      }
    }
  });

  test('a custom store answers a distinct count from its groups, and refuses the grouped form', async () => {
    const driver = defineDriver({
      name: 'counting-store',
      capabilities: ['aggregate:countBy'],
      repo: <Row>(core: EntityCore<Row>): DriverRepo<Row> => {
        const matched = (filter: DriverFilter): Row[] =>
          selectRows(core, ROWS as unknown as readonly Row[], {
            ...filter,
            after: undefined,
            limit: 100,
          });
        return {
          select: async (read) => matched(read),
          count: async (filter) => matched(filter).length,
          countBy: async (column, filter) => {
            const groups = new Map<unknown, number>();
            for (const row of matched(filter)) {
              const value = valueAt(row, column) ?? null;
              groups.set(value, (groups.get(value) ?? 0) + 1);
            }
            return [...groups];
          },
          insert: async (rows) => rows,
          update: async () => 0,
          delete: async () => 0,
        };
      },
    });
    const store = tableFor(sales, driver.repo(sales)).where({ orgId: ORG });
    // Two paid by card and one with no method: one different value, NULL being none.
    expect(
      await store.aggregate({
        methods: { fn: 'countDistinct', column: 'method' },
        open: { fn: 'countDistinct', column: 'status', where: [['status', 'eq', 'open']] },
      }),
    ).toEqual({ methods: 1, open: 1 });
    const named = JSON.parse('{ "__proto__": { "fn": "countDistinct", "column": "method" } }');
    expect(Object.entries(await store.aggregate(named))).toEqual([['__proto__', 1]]);
    const error = await caught(() => store.aggregateBy(['status'], { n: { fn: 'count' } }));
    expect(error.code).toBe('X_AGGREGATE_UNSUPPORTED');
  });

  test('memory reports it as the one statement Postgres sends', async () => {
    const db = database({ sales }, { driver: memoryDriver() });
    const ops: string[] = [];
    const stop = subscribe('db.statement', (event) => {
      ops.push(String(event.payload.attribution?.op));
    });
    await db.sales.where({ orgId: ORG }).aggregateBy(['status'], { n: { fn: 'count' } });
    stop();
    expect(ops).toEqual(['aggregateBy']);
  });
});

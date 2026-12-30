// Entity conformance · GROUPED measures and the distinct count: `aggregateBy([…], { … })` answers one
// row per combination that has rows, inside the chain's tenant and soft delete, by bucket and then by
// the columns, `null` last; `countDistinct` counts different values, and a NULL is none.

import { expect } from 'bun:test';
import type { Database } from '@ultimat3/entity';
import { entity, money, text, timestamp, uuid } from '@ultimat3/entity';
import { remember } from './entity-conformance-entities';
import { checkOver, codeOf, idAt, inOrg } from './entity-conformance-support';
import type { EntityDriverCheck, EntityDriverRun } from './entity-driver-conformance';

const sales = remember(
  entity('ec_g_sales', {
    columns: {
      id: uuid().primaryKey(),
      orgId: uuid().tenant(),
      method: text({ max: 10 }).nullable(),
      status: text({ max: 10 }),
      total: money(),
      at: timestamp(),
      deletedAt: timestamp().nullable(),
    },
  }),
);

const SET = { sales };
type Db = Database<typeof SET>;
type Sale = typeof sales.$row;
const [ORG, OTHER_ORG] = [idAt('8a'), idAt('8b')];
const eur = (minor: number) => ({ minor, currency: 'EUR' });
const usd = (minor: number) => ({ minor, currency: 'USD' });

const sale = (index: number, over: Partial<Sale>): Sale => ({
  id: idAt(8000 + index),
  orgId: ORG,
  method: 'card',
  status: 'paid',
  total: eur(100),
  at: new Date('2026-07-01T10:00:00.000Z'),
  deletedAt: null,
  ...over,
});

/** Five sales of ORG in three groups, then a deleted one and another org's, which are in none. */
const SEED: readonly Sale[] = [
  sale(1, {}),
  // 22:30 UTC is the next day in Berlin: the bucket's zone, never the session's.
  sale(2, { total: eur(50), at: new Date('2026-07-01T22:30:00.000Z') }),
  sale(3, { status: 'open', total: usd(7) }),
  sale(4, { method: null, total: eur(3) }),
  sale(5, { method: null, total: usd(5), at: new Date('2026-07-02T10:00:00.000Z') }),
  // A method and a status nobody else has: counted once is seen, in a group and in a distinct count.
  sale(6, {
    method: 'wire',
    status: 'void',
    total: eur(1000),
    deletedAt: new Date('2026-07-03T00:00:00.000Z'),
  }),
  sale(7, { method: 'cash', status: 'held', total: eur(1000), orgId: OTHER_ORG }),
];

/** Parts the one group that holds two currencies, whose sum over both is no amount. */
const SECOND_DAY = new Date('2026-07-02T00:00:00.000Z');

const seeded = async (db: Db): Promise<void> => {
  await db.sales.insertAll(SEED);
};

/** `Repo.aggregateBy` is optional: a driver without it is refused by the handle, by name. */
const refusesGroups = async (db: Db, { driver }: EntityDriverRun): Promise<boolean> => {
  if (driver.repo(sales).aggregateBy !== undefined) return false;
  const asked = () => inOrg(ORG, () => db.sales.aggregateBy(['status'], { n: { fn: 'count' } }));
  expect(await codeOf(asked)).toBe('X_AGGREGATE_UNSUPPORTED');
  return true;
};

const grouped = (name: string, run: (db: Db) => Promise<void>): EntityDriverCheck => ({
  ...checkOver(SET, name, async (db, raw) => {
    if (await refusesGroups(db, raw)) return;
    await seeded(db);
    await run(db);
  }),
  addedInMinor: true,
});

export const GROUP_MEASURE_CHECKS: readonly EntityDriverCheck[] = [
  grouped(
    'aggregateBy answers one row per combination, each measure under its own filter, null last',
    async (db) => {
      const rows = await inOrg(ORG, () =>
        db.sales.aggregateBy(['method', 'status'], {
          n: { fn: 'count' },
          first: { fn: 'sum', column: 'total', where: [['at', 'lt', SECOND_DAY]] },
          later: { fn: 'count', where: [['at', 'gte', SECOND_DAY]] },
        }),
      );
      expect(rows).toEqual([
        { method: 'card', status: 'open', n: 1, first: usd(7), later: 0 },
        { method: 'card', status: 'paid', n: 2, first: eur(150), later: 0 },
        { method: null, status: 'paid', n: 2, first: eur(3), later: 1 },
      ]);
      const counted = rows.reduce((sum, row) => sum + row.n, 0);
      expect(counted).toBe(await inOrg(ORG, () => db.sales.count()));
    },
  ),
  grouped(
    'aggregateBy groups an amount by its currency and a time by the bucket’s own zone',
    async (db) => {
      const rows = await inOrg(ORG, () =>
        db.sales.aggregateBy(
          ['total.currency'],
          { sum: { fn: 'sum', column: 'total' } },
          { bucket: { on: 'at', unit: 'day', timeZone: 'Europe/Berlin' } },
        ),
      );
      // Berlin's midnights in July.
      const first = new Date('2026-06-30T22:00:00.000Z');
      const second = new Date('2026-07-01T22:00:00.000Z');
      expect(rows).toEqual([
        { bucket: first, 'total.currency': 'EUR', sum: eur(103) },
        { bucket: first, 'total.currency': 'USD', sum: usd(7) },
        { bucket: second, 'total.currency': 'EUR', sum: eur(50) },
        { bucket: second, 'total.currency': 'USD', sum: usd(5) },
      ]);
    },
  ),
  grouped(
    'aggregateBy with no actor on a tenant table is refused, and over no rows answers none',
    async (db) => {
      const by = () => db.sales.aggregateBy(['status'], { n: { fn: 'count' } });
      expect(await codeOf(by)).toBe('X_TENANCY_UNSCOPED');
      const none = await inOrg(ORG, () =>
        db.sales.andWhere('status', 'eq', 'nope').aggregateBy(['status'], { n: { fn: 'count' } }),
      );
      expect(none).toEqual([]);
    },
  ),
  {
    ...checkOver(
      SET,
      'countDistinct counts the different values, a NULL and a hidden row not among them',
      async (db) => {
        await seeded(db);
        const answer = await inOrg(ORG, () =>
          db.sales.aggregate({
            methods: { fn: 'countDistinct', column: 'method' },
            statuses: { fn: 'countDistinct', column: 'status' },
            unnamed: { fn: 'countDistinct', column: 'status', where: [['method', 'is-null']] },
            nothing: { fn: 'countDistinct', column: 'method', where: [['status', 'eq', 'nope']] },
          }),
        );
        expect(answer).toEqual({ methods: 1, statuses: 2, unnamed: 1, nothing: 0 });
      },
      ['aggregate:countBy'],
    ),
    addedInMinor: true,
  },
];

// An amount that states its currency's own scale is the same amount as one that states none:
// `{ minor: 500, currency: 'USD', scale: 2 }` is five dollars. `t.money` lets a client send it, and one
// such row made every sum, minimum and maximum over the table a refusal. Asked of both drivers, over
// embedded Postgres, in one assertion.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateMigration, pgliteClient, raw, setDbClient, statementsOf } from '@ultimat3/db';
import { assertOneUnit, type MoneyUnit } from './aggregate';
import { money, timestamp, uuid } from './columns';
import { entity } from './entity';
import { memoryRepo } from './memory-repo';
import { postgresRepo } from './pg-driver';
import { clearRegistry } from './registry';
import type { Repo } from './repo';
import type { MoneyValue } from './types';

const PGLITE_BOOT_MS = 30_000;
const bills = entity('ownscale_bills', {
  columns: { id: uuid().primaryKey(), total: money(), at: timestamp() },
});
type Bill = typeof bills.$row;

const client = pgliteClient();
const drivers: (readonly [string, Repo<Bill>])[] = [
  ['memory', memoryRepo<Bill>(bills, [])],
  ['postgres', postgresRepo(bills)],
];

const bill = (n: number, day: number, total: MoneyValue): Bill => ({
  id: `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  total,
  at: new Date(Date.UTC(2026, 0, day, 12)),
});

beforeAll(async () => {
  setDbClient(client);
  const { up } = generateMigration({
    entities: [bills.$describe()],
    name: 'own scale',
    now: new Date('2026-12-24T00:00:00.000Z'),
  });
  for (const statement of statementsOf(up)) await client.execute(raw(statement));
  for (const [, repo] of drivers) {
    await repo.insert(bill(1, 1, { minor: 1000, currency: 'USD' }));
    // On a day of its own: a chart's point for it is in the same unit as the other days'.
    await repo.insert(bill(2, 2, { minor: 500, currency: 'USD', scale: 2 }));
  }
}, PGLITE_BOOT_MS);

afterAll(async () => {
  setDbClient(undefined);
  clearRegistry();
  await client.close();
});

const usd = (minor: number): MoneyValue => ({ minor, currency: 'USD' });

describe.each(drivers)('%s', (_name, repo) => {
  test('sums, and takes the least and the greatest', async () => {
    expect(await repo.aggregate?.('sum', 'total')).toEqual(usd(1500));
    expect(await repo.aggregate?.('min', 'total')).toEqual(usd(500));
    expect(await repo.aggregate?.('max', 'total')).toEqual(usd(1000));
    expect(
      await repo.aggregates?.({
        all: { fn: 'sum', column: 'total' },
        least: { fn: 'min', column: 'total' },
      }),
    ).toEqual({
      all: usd(1500),
      least: usd(500),
    });
  });

  test('charts them by day in one unit', async () => {
    const points = await repo.series?.({
      on: 'at',
      unit: 'day',
      timeZone: 'UTC',
      value: { sum: 'total' },
    });
    expect(points?.map((point) => point.value)).toEqual([usd(1000), usd(500)]);
  });
});

describe('the one unit of a set', () => {
  const unit = (currency: string, scale: number | null): MoneyUnit => ({ currency, scale });
  const oneOf = (...units: MoneyUnit[]) => assertOneUnit(bills, 'sum', 'total', units);

  test.each([
    ['JPY', 0],
    ['USD', 2],
    ['KWD', 3],
  ])('%s at %i decimals is %s alone', (currency, own) => {
    expect(oneOf(unit(currency, null), unit(currency, own))).toEqual(unit(currency, null));
    // Every row says it: so does the answer, as it always has.
    expect(oneOf(unit(currency, own), unit(currency, own))).toEqual(unit(currency, own));
  });

  test.each([
    ['another scale', unit('USD', null), unit('USD', 6)],
    ['another currency at its own scale', unit('USD', 2), unit('EUR', 2)],
    ['a code nobody registered, whose own scale nobody knows', unit('QQQ', null), unit('QQQ', 2)],
  ])('%s is still refused', (_name, one, other) => {
    expect(() => oneOf(one, other)).toThrow('X_AGGREGATE_MIXED_CURRENCY');
  });
});

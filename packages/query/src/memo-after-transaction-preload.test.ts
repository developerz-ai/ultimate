// The third keeper of a request's rows, after the memo and the tiers: what a repository preloaded.
// `entity` hears of an ended transaction from its own calls alone, so a transaction that sent only
// raw SQL left a page's preloaded row in place, and a query over it answered the price from before.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { ctxOf, runWithContext, useContext, withChildContext } from '@ultimat3/core';
import {
  db,
  generateMigration,
  pgliteClient,
  raw,
  setDbClient,
  statementsOf,
  withTransaction,
} from '@ultimat3/db';
import { clearRegistry, entity, integer, postgresRepo, uuid } from '@ultimat3/entity';
import { readOnce } from './cache';

const PGLITE_BOOT_MS = 30_000;
const plans = entity('memopre_plans', {
  columns: { id: uuid().primaryKey(), price: integer() },
});
const offers = entity('memopre_offers', {
  columns: { id: uuid().primaryKey(), planId: uuid().references(() => plans.id) },
});
const PLAN = '00000000-0000-7000-8000-000000000001';
const OFFER = '00000000-0000-7000-8000-000000000002';
const client = pgliteClient();

beforeAll(async () => {
  setDbClient(client);
  const { up } = generateMigration({
    entities: [plans.$describe(), offers.$describe()],
    name: 'memo preload',
    now: new Date('2026-12-24T00:00:00.000Z'),
  });
  for (const statement of statementsOf(up)) await client.execute(raw(statement));
  await postgresRepo(plans).insert({ id: PLAN, price: 10 });
  await postgresRepo(offers).insert({ id: OFFER, planId: PLAN });
}, PGLITE_BOOT_MS);

afterAll(async () => {
  setDbClient(undefined);
  clearRegistry();
  await client.close();
});

const planOf = () => postgresRepo(plans).findById(PLAN);
const PRICE = raw(`select price from memopre_plans where id = '${PLAN}'`);

/** The price before, in and after a transaction of raw SQL; `first` runs once it is over. */
const around = (from: number, to: number, first: () => Promise<unknown>) =>
  runWithContext(ctxOf({}), async () => {
    await db().execute(raw(`update memopre_plans set price = ${String(from)}`));
    const ctx = useContext();
    // The offers read tags their plans, so the first `findById` opens a preloaded bucket.
    await postgresRepo(offers).findMany();
    const before = await readOnce(ctx, 'plan', planOf);
    const inside = await withTransaction(async () => {
      await db().execute(raw(`update memopre_plans set price = ${String(to)}`));
      return await readOnce(ctx, 'price', () => db().query<{ price: number }>(PRICE));
    });
    await first();
    return [before?.price, inside[0]?.price, (await readOnce(ctx, 'plan', planOf))?.price];
  });

test('a preloaded row is not what a query answers after a transaction of raw SQL', async () => {
  expect(await around(10, 20, () => Promise.resolve())).toEqual([10, 20, 20]);
});

test('nor when a read in a child context is the first to find the transaction over', async () => {
  const child = () => withChildContext({}, () => readOnce(useContext(), 'other', planOf));
  expect(await around(10, 20, child)).toEqual([10, 20, 20]);
});

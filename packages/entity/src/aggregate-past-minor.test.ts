// An amount past ±2^53, which no `MoneyValue` holds: the refusal carries it, exact, and the `fix:`
// reads it there and asks nothing again. No write of ours stores one row past the bound, so SQL does.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateMigration, pgliteClient, raw, setDbClient, statementsOf } from '@ultimat3/db';
import { money, text, uuid } from './columns';
import { type Database, type Driver, database, memoryDriver } from './database';
import { entity } from './entity';
import type { EntityError } from './errors';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';

const PGLITE_BOOT_MS = 30_000;

const ledger = entity('past_minor_ledger', {
  columns: { id: uuid().primaryKey(), label: text({ max: 10 }), amount: money() },
});

const client = pgliteClient();

beforeAll(async () => {
  setDbClient(client);
  const { up } = generateMigration({
    entities: [ledger.$describe()],
    name: 'past minor',
    now: new Date('2026-12-27T00:00:00.000Z'),
  });
  for (const statement of statementsOf(up)) await client.execute(raw(statement));
}, PGLITE_BOOT_MS);

afterAll(async () => {
  setDbClient(undefined);
  await client.close();
  clearRegistry();
});

type Books = Database<{ ledger: typeof ledger }>;

/** What the printed fix answers, `error` being the refusal it was printed with. */
const pasted = (error: EntityError): unknown =>
  (new Function('error', `return ${error.fix}`) as (error: unknown) => unknown)(error);

const refusalOf = async (asked: Promise<unknown>): Promise<EntityError> =>
  (await asked.then(
    (answer) => expect.unreachable(`answered ${JSON.stringify(answer)}`),
    (error: unknown) => error,
  )) as EntityError;

const expectExact = async (db: Books, fn: 'sum' | 'min' | 'max', minor: string) => {
  for (const asked of [
    () => db.ledger[fn]('amount'),
    () => db.ledger.aggregate({ all: { fn, column: 'amount' } }),
  ]) {
    const error = await refusalOf(asked());
    expect(error).toBeUltimateError('X_AGGREGATE_UNSUPPORTED');
    expect(error.meta).toEqual({ minor });
    expect(error.cause).toContain(`${fn}('amount') is ${minor} minor units`);
    expect(pasted(error)).toBe(BigInt(minor));
  }
};

const drivers: readonly (readonly [string, () => Driver])[] = [
  ['memory', memoryDriver],
  ['postgres (embedded)', postgresDriver],
];

test.each(drivers)('two halves of a sum past the bound, on %s', async (_name, open) => {
  await client.execute(raw('truncate past_minor_ledger'));
  const db = database({ ledger }, { driver: open() });
  const half = { minor: Number.MAX_SAFE_INTEGER, currency: 'EUR' };
  await db.ledger.insertAll([
    { label: 'a', amount: half },
    { label: 'b', amount: half },
  ]);
  await expectExact(db, 'sum', '18014398509481982');
});

describe('one row past the bound, on postgres (embedded)', () => {
  test.each([
    ['max', '9007199254740992'],
    ['min', '-9007199254740992'],
  ] as const)('the %s is that row, and no other stands in for it', async (fn, minor) => {
    await client.execute(raw('truncate past_minor_ledger'));
    const db = database({ ledger }, { driver: postgresDriver() });
    await db.ledger.insertAll([
      { label: 'past', amount: { minor: 1, currency: 'EUR' } },
      { label: 'small', amount: { minor: 7, currency: 'EUR' } },
    ]);
    await client.execute(
      raw(`update past_minor_ledger set amount_minor = ${minor} where label = 'past'`),
    );
    await expectExact(db, fn, minor);
    // The answer is the refused call's own: the row may be gone by the time the fix is read.
    const error = await refusalOf(db.ledger[fn]('amount'));
    await client.execute(raw("delete from past_minor_ledger where label = 'past'"));
    expect(pasted(error)).toBe(BigInt(minor));
  });
});

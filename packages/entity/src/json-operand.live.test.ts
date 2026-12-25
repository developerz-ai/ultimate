// `json-operand.test.ts`'s table through the production client. PGlite binds a number, a boolean and
// a list to a `jsonb` parameter by itself and Bun's `sql` refuses each, so only this file could show
// that `eq` with a plain value was a failed statement in production. Skips without `TEST_DATABASE_URL`.

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import {
  generateMigration,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  statementsOf,
} from '@ultimat3/db';
import { type Database, database, memoryDriver } from './database';
import { resetJsonTextNotices } from './json-operand';
import { docs, EQUAL, HELD, NOT_EQUAL, seedDocs } from './json-operand-fixture';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';

const adminUrl = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof adminUrl === 'string' && adminUrl.length > 0;

const DROP = 'drop table if exists "json_operand_docs" cascade';

describe.skipIf(!hasPostgres)('live · postgres · a json() column compared as a value', () => {
  let client: PostgresClient;
  let stores: readonly Database<{ docs: typeof docs }>[];

  beforeAll(async () => {
    client = postgresClient({ url: adminUrl ?? '' });
    setDbClient(client);
    await client.execute(raw(DROP));
    const migration = generateMigration({
      entities: [docs.$describe()],
      name: 'live json operand',
      now: new Date('2026-12-25T00:00:00.000Z'),
    });
    for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
    stores = [memoryDriver(), postgresDriver()].map((driver) => database({ docs }, { driver }));
    for (const db of stores) await seedDocs(db);
  });

  afterEach(() => resetJsonTextNotices());

  afterAll(async () => {
    await client.execute(raw(DROP));
    await client.close();
    setDbClient(undefined);
  });

  /** The labels memory finds and the labels Postgres finds. */
  const labels = (column: 'data' | 'note', op: 'eq' | 'neq' | 'in', value: unknown) =>
    Promise.all(
      stores.map(async (db) =>
        (await db.docs.andWhere(column, op, value).all()).map((row) => row.label).sort(),
      ),
    );

  const all = HELD.map(([label]) => label).sort();
  const without = (gone: readonly string[]) => all.filter((label) => !gone.includes(label));

  test.each(EQUAL)('eq and in find %p, neq every other row', async (asked, found) => {
    const want = [...found].sort();
    expect(await labels('data', 'eq', asked)).toEqual([want, want]);
    expect(await labels('data', 'in', [asked, 'nobody'])).toEqual([want, want]);
    expect(await labels('data', 'neq', asked)).toEqual([without(found), without(found)]);
  });

  test.each(NOT_EQUAL)('%p is another value than every row holds', async (asked) => {
    expect(await labels('data', 'eq', asked)).toEqual([[], []]);
    expect(await labels('data', 'neq', asked)).toEqual([all, all]);
  });

  test('null stays SQL NULL', async () => {
    expect(await labels('note', 'eq', null)).toEqual([without(['object']), without(['object'])]);
    expect(await labels('note', 'in', [null, { n: 1 }])).toEqual([all, all]);
    expect(await labels('note', 'neq', null)).toEqual([['object'], ['object']]);
    expect(await labels('note', 'neq', { n: 1 })).toEqual([
      without(['object']),
      without(['object']),
    ]);
  });

  test('JSON text handed as a string finds what it found before the value itself worked', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      for (const [text, found] of [
        [JSON.stringify({ a: 1 }), ['object']],
        ['"draft"', ['text']],
        ['true', ['true']],
        ['[1, 2]', ['array']],
        ['null', ['null']],
        ['5', ['digits', 'number']],
      ] as const) {
        expect(await labels('data', 'eq', text)).toEqual([[...found], [...found]]);
        expect(await labels('data', 'neq', text)).toEqual([without(found), without(found)]);
      }
    } finally {
      warn.mockRestore();
    }
  });
});

// Outside the block above and unconditional: bun runs no hook inside a skipped `describe`, and the
// registry is process-wide. `live-registry-cleanup.test.ts` is the rule that keeps it here.
afterAll(() => {
  clearRegistry();
});

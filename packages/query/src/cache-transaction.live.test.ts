// A cached read inside a real Postgres transaction that rolls back: the price it saw was never
// stored, so no visitor may be served it. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  declareTags,
  invalidateTags,
  isolateDeclaredTags,
  isolateTiers,
  lruTier,
  registerTier,
  resetTiers,
  tag,
} from '@ultimat3/cache';
import { ctxOf } from '@ultimat3/core';
import {
  db,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  sql,
  withTransaction,
} from '@ultimat3/db';
import { readThrough } from './cache';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const TABLE = 'x_cache_tx_live';

// At file scope: a skipped suite runs none of its own hooks, and its file is still evaluated.
const restoreTiers = isolateTiers();
const restoreTags = isolateDeclaredTags();
beforeAll(resetTiers);
afterAll(() => {
  restoreTiers();
  restoreTags();
});

describe.skipIf(!hasPostgres)('live · postgres · a cached read inside a transaction', () => {
  let client: PostgresClient;

  beforeAll(async () => {
    declareTags(['plan']);
    client = postgresClient({ url: url ?? '', role: 'web', profile: { max: 3 } });
    setDbClient(client);
    await client.execute(raw(`drop table if exists ${TABLE}`));
    await client.execute(raw(`create table ${TABLE} (id text primary key, price int not null)`));
    await client.execute(raw(`insert into ${TABLE} values ('pro', 10)`));
  });

  // The savepoint case COMMITS 20 and leaves it cached: run first, it was the price the other one
  // read back, and its cold pass was a warm one. Each starts at 10, with nothing held.
  beforeEach(async () => {
    await client.execute(raw(`update ${TABLE} set price = 10 where id = 'pro'`));
    await invalidateTags([tag('plan')]);
  });

  afterAll(async () => {
    setDbClient(undefined);
    await client.execute(raw(`drop table if exists ${TABLE}`));
    await client.close();
  });

  const visitor = async (): Promise<number | undefined> => {
    const rows = await readThrough(
      ctxOf({}),
      'plan:pro',
      300_000,
      () => db().query<{ price: number }>(raw(`select price from ${TABLE} where id = 'pro'`)),
      [tag('plan')],
    );
    return rows[0]?.price;
  };
  const setPrice = (price: number): Promise<number> =>
    db().execute(sql`update ${raw(TABLE)} set price = ${price} where id = 'pro'`);

  beforeEach(async () => {
    // The savepoint case commits and caches 20. Neither can seed the next case.
    await setPrice(10);
    registerTier(lruTier());
  });

  test('rolled back, its price reaches nobody, warm cache or cold', async () => {
    for (const warm of [false, true]) {
      if (warm) expect(await visitor()).toBe(10);
      const refused = new TypeError('payment refused');
      const failed = await withTransaction(async () => {
        await setPrice(999);
        expect(await visitor()).toBe(999);
        throw refused;
      }).catch((error: unknown) => error);
      expect(failed).toBe(refused);
      expect(await visitor()).toBe(10);
      await invalidateTags([tag('plan')]);
    }
  });

  test('a savepoint rolled back inside a commit: the outer price is the one read and stored', async () => {
    const undone = new TypeError('undo the inner one');
    await withTransaction(async () => {
      await setPrice(20);
      await withTransaction(async () => {
        await setPrice(30);
        expect(await visitor()).toBe(30);
        throw undone;
      }).catch((error: unknown) => expect(error).toBe(undone));
      expect(await visitor()).toBe(20);
    });
    await invalidateTags([tag('plan')]);
    expect(await visitor()).toBe(20);
  });
});

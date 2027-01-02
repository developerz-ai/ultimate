// The table of `memo-after-transaction-fixture` on Postgres, the other session a connection of its
// own, and then the same through `query()`, as an app asks it. Skips unless `TEST_DATABASE_URL`.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext } from '@ultimat3/core';
import {
  type DbClient,
  db,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  sql,
  withTransaction,
} from '@ultimat3/db';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { readOnce } from './cache';
import { LIVE_SETUP_MS, LIVE_URL, type LiveDatabase, liveDatabase } from './live-database-fixture';
import { answersAfter, MEMO_CASES } from './memo-after-transaction-fixture';
import { query } from './query';
import { sourceFor } from './read';
import { registerQuery, resetQueries } from './registry';
import { from } from './source';

const TABLE = 'x_memo_after_tx_live';

// At file scope: a skipped suite runs none of its own hooks, and its file is still evaluated.
afterEach(resetQueries);

describe.skipIf(LIVE_URL === '')(
  'live · postgres · a transaction the request read in is over',
  () => {
    let database: LiveDatabase;
    let client: PostgresClient;
    let elsewhere: PostgresClient;

    beforeAll(async () => {
      database = await liveDatabase('memo_tx');
      client = postgresClient({ url: database.url, role: 'web', profile: { max: 3 } });
      elsewhere = postgresClient({ url: database.url, role: 'web', profile: { max: 1 } });
      setDbClient(client);
      await client.execute(raw(`create table ${TABLE} (id int primary key, price int not null)`));
      await client.execute(raw(`insert into ${TABLE} values (1, 10)`));
    }, LIVE_SETUP_MS);

    afterAll(async () => {
      setDbClient(undefined);
      await client?.close();
      await elsewhere?.close();
      await database?.drop();
    });

    const rows = () =>
      db().query<{ id: number; price: number }>(raw(`select id, price from ${TABLE}`));
    const write = (on: DbClient, price: number) =>
      on.execute(sql`update ${raw(TABLE)} set price = ${price}`);

    test.each(MEMO_CASES.map((one) => [one.name, one] as const))('%s', (_name, one) =>
      answersAfter(one, {
        price: async () => (await rows())[0]?.price ?? expect.unreachable('the row is there'),
        set: (price) => write(db(), price),
        setElsewhere: (price) => write(elsewhere, price),
        transaction: (body) => withTransaction(body),
      }),
    );

    test('a function that writes moves the reads inside the transaction, and the ones after', async () => {
      await client.execute(
        raw(
          `create or replace function ${TABLE}_raise(to_price int) returns int language sql as $$ update ${TABLE} set price = to_price returning price $$`,
        ),
      );
      try {
        await write(elsewhere, 10);
        const ctx = ctxOf({});
        const price = () => readOnce(ctx, 'price', async () => (await rows())[0]?.price);
        await withTransaction(async () => {
          expect(await price()).toBe(10);
          await db().query(raw(`select ${TABLE}_raise(30)`));
          expect(await price()).toBe(30);
        });
        expect(await price()).toBe(30);
      } finally {
        await client.execute(raw(`drop function if exists ${TABLE}_raise(int)`));
      }
    });

    test('through query(): `fresh` inside, a plain read after the commit', async () => {
      resetQueries();
      const plans = registerQuery(
        'plansAfterTx',
        query({
          input: t.object({}),
          policy: allow('a test table of one row'),
          sql: () => from<{ id: number; price: number }>(TABLE, rows),
        }),
      );
      await write(elsewhere, 10);
      await runWithContext(ctxOf({}), async () => {
        expect(await plans({})).toMatchObject([{ price: 10 }]);
        await withTransaction(async () => {
          await write(db(), 20);
          expect(await plans({}, { fresh: true })).toMatchObject([{ price: 20 }]);
        });
        expect(await plans({})).toMatchObject([{ price: 20 }]);
      });
      resetQueries();
    });

    // Bound to the context it was built in, which is not where the transaction is kept.
    test('a source built before a transaction and run inside it reads what it wrote', async () => {
      const list = registerQuery(
        'pricesBuiltBefore',
        query({ input: t.object({}), policy: allow('public'), sql: () => from(TABLE, rows) }),
      );
      const [builder, runner] = [ctxOf(), ctxOf()];
      await write(client, 10);
      const source = await runWithContext(builder, () => sourceFor(list, {}));
      const inside = await runWithContext(runner, () =>
        withTransaction(async () => {
          await write(db(), 77);
          return await source.execute();
        }),
      );
      expect(inside).toEqual([{ id: 1, price: 77 }]);
    });
  },
);

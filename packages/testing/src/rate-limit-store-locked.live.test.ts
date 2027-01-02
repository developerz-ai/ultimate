// The shared rate-limit store behind a lock: each decision it gives up must give its connection back
// too. A statement that was only forgotten held it until the lock went, so a few requests emptied the
// pool and every statement of the app was refused with it. Skips unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { installLogSink } from '@ultimat3/core';
import { type DbConnection, dbExecutor, type PostgresClient, postgresClient } from '@ultimat3/db';
import { postgresRateLimitStore, SQL_RATE_LIMIT_TABLE } from '@ultimat3/http';
import { testName } from './test-types';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
/** A schema of its own: the lock must hold up no other suite's limiter. */
const SCHEMA = `x_rl_locked_${String(process.pid)}_${crypto.randomUUID().slice(0, 8)}`;
const CONNECTIONS = 2;
const bucket = { capacity: 100, refillPerSecond: 0.001 };
const plain = (text: string) => ({ text, values: [] });

describe.skipIf(url === '')(testName('live', 'the rate-limit store, its table locked'), () => {
  let admin: PostgresClient;
  let app: PostgresClient;
  let lock: DbConnection;
  let releaseLogSink: (() => void) | undefined;

  beforeAll(async () => {
    releaseLogSink = installLogSink(() => undefined);
    admin = postgresClient({ url, role: 'web', profile: { max: 2 }, env: {} });
    await admin.execute(plain(`create schema ${SCHEMA}`));
    const own = new URL(url);
    own.searchParams.set('options', `-c search_path=${SCHEMA}`);
    app = postgresClient({
      url: own.toString(),
      role: 'web',
      // A statement left behind would be refused here, long before this test's own limit.
      profile: { max: CONNECTIONS, acquireTimeoutMs: 1_000 },
      env: {},
    });
    for (const statement of SQL_RATE_LIMIT_TABLE.split(';').filter((s) => s.trim() !== '')) {
      await app.execute(plain(statement));
    }
    lock = await admin.reserve();
    await lock.execute(plain('begin'));
    await lock.execute(plain(`lock table ${SCHEMA}.x_rate_limit in access exclusive mode`));
  });

  afterAll(async () => {
    if (url === '') return;
    await lock.execute(plain('rollback'));
    lock.release();
    await app.close();
    await admin.execute(plain(`drop schema ${SCHEMA} cascade`));
    await admin.close();
    releaseLogSink?.();
  });

  test('a take and a peek given up leave no statement behind, and the pool answers', async () => {
    const store = postgresRateLimitStore({ executor: dbExecutor(() => app), deadlineMs: 50 });
    // More than the pool holds, one after the other, as requests that come while the lock is held.
    for (let request = 0; request < CONNECTIONS * 2; request += 1) {
      expect((await store.take('k', bucket, 1, 1_000)).allowed).toBe(true);
      expect((await store.peek('k', bucket, 1_000)).remaining).toBeLessThan(bucket.capacity);
    }
    expect(await app.query(plain('select 1 as one'))).toEqual([{ one: 1 }]);
    // The cancel is on its way for a round trip, so the server is asked until it has arrived.
    let waiting = -1;
    for (let attempt = 0; attempt < 500 && waiting !== 0; attempt += 1) {
      const row = await admin.one<{ n: number }>({
        text: "select count(*)::int as n from pg_locks where not granted and relation = $1::regclass and locktype = 'relation'",
        values: [`${SCHEMA}.x_rate_limit`],
      });
      waiting = row?.n ?? -1;
    }
    expect(waiting).toBe(0);
  });
});

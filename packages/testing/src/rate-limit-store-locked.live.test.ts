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
  let admin: PostgresClient | undefined;
  let app: PostgresClient | undefined;
  let hasSchema = false;
  let lock: DbConnection | undefined;
  let releaseLogSink: (() => void) | undefined;

  beforeAll(async () => {
    releaseLogSink = installLogSink(() => undefined);
    admin = postgresClient({ url, role: 'web', profile: { max: 2 }, env: {} });
    await admin.execute(plain(`create schema ${SCHEMA}`));
    hasSchema = true;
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
    // Whatever of it the set-up came to: one that failed half way leaves no schema and no lock.
    try {
      await lock?.execute(plain('rollback'));
      lock?.release();
      await app?.close();
      if (hasSchema) await admin?.execute(plain(`drop schema ${SCHEMA} cascade`));
    } finally {
      await admin?.close();
      releaseLogSink?.();
    }
  });

  /** Until the server says that `count` statements wait for the lock: each came there, or is gone. */
  const waitFor = async (client: PostgresClient, count: number): Promise<void> => {
    for (let waiting = -1; waiting !== count; ) {
      const row = await client.one<{ n: number }>({
        text: "select count(*)::int as n from pg_locks where not granted and relation = $1::regclass and locktype = 'relation'",
        values: [`${SCHEMA}.x_rate_limit`],
      });
      waiting = row?.n ?? -1;
    }
  };

  test('a take and a peek given up leave no statement behind, and the pool answers', async () => {
    if (admin === undefined || app === undefined) return expect.unreachable('no pools');
    const [watching, pool] = [admin, app];
    let giveUp: () => void = () => undefined;
    const store = postgresRateLimitStore({
      executor: dbExecutor(() => pool),
      // The deadline passes when the test says so: once the statement waits at the server.
      schedule: (fire) => {
        giveUp = fire;
        return () => undefined;
      },
    });
    const givenUp = async <T>(asking: Promise<T>): Promise<T> => {
      await waitFor(watching, 1);
      giveUp();
      const answer = await asking;
      await waitFor(watching, 0);
      return answer;
    };
    // More than the pool holds, one after the other, as requests that come while the lock is held.
    for (let request = 0; request < CONNECTIONS * 2; request += 1) {
      expect((await givenUp(store.take('k', bucket, 1, 1_000))).allowed).toBe(true);
      const { remaining } = await givenUp(store.peek('k', bucket, 1_000));
      expect(remaining).toBeLessThan(bucket.capacity);
    }
    expect(await pool.query(plain('select 1 as one'))).toEqual([{ one: 1 }]);
  });
});

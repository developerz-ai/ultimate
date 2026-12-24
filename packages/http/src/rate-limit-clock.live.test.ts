// One replica's wrong clock, against the servers that hold the bucket: whatever `nowMs` a pod hands
// in, a bucket refills by the clock of the store it is in. Two buckets, so no check races the server's
// clock: SLOW gets nothing back while a test runs, QUICK has something back after one short wait.
//
//   set -a; . docker/test-services.env; set +a
//   bun test ./packages/http/src/rate-limit-clock.live.test.ts

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { redisClient } from '@ultimat3/core/redis';
import type { Bucket, RateLimitStore } from './rate-limit';
import { postgresRateLimitStore, SQL_RATE_LIMIT_TABLE } from './rate-limit-postgres';
import { redisRateLimitStore } from './rate-limit-redis';

const pgUrl = Bun.env['TEST_DATABASE_URL'] ?? '';
const redisUrl = Bun.env['TEST_REDIS_URL'] ?? '';
const RUN = `${String(process.pid)}_${crypto.randomUUID().slice(0, 8)}`;
const HOUR_MS = 3_600_000;
/** Past the 250 ms default: a take answered from this pod's memory would prove nothing here. */
const DEADLINE_MS = 10_000;
/** A token in 100 s, and full again in far less than the hour a wrong clock is off by. */
const SLOW: Bucket = { capacity: 2, refillPerSecond: 0.01 };
/** A token in 50 ms, waited for with room to spare. */
const QUICK: Bucket = { capacity: 2, refillPerSecond: 20 };
const QUICK_TOKEN_MS = 100;

interface Pod {
  readonly store: RateLimitStore;
  /** What 33.2 put before a bucket's key. */
  readonly before: string;
  /** What the real clock says; the suite's own is frozen. */
  readonly now: () => Promise<number>;
  /** Puts a bucket there under the name it is given: `tokens` stamped `atMs`. */
  readonly stamp: (name: string, tokens: number, atMs: number) => Promise<unknown>;
}

const speaksAnyClock = (pod: () => Pod): void => {
  describe.each([
    ['ahead', HOUR_MS],
    ['behind', -HOUR_MS],
  ])('an hour %s', (word, offsetMs) => {
    test('it grants no refill, to itself or to the others', async () => {
      const { store, now } = pod();
      const key = `grants-${word}`;
      for (const skew of [offsetMs, 0]) {
        expect((await store.take(key, SLOW, 1, (await now()) + skew)).allowed).toBe(true);
      }
      for (const skew of [offsetMs, 0]) {
        expect((await store.peek(key, SLOW, (await now()) + skew)).remaining).toBe(0);
        expect((await store.take(key, SLOW, 1, (await now()) + skew)).allowed).toBe(false);
      }
    });

    test('it stops no refill', async () => {
      const { store, now } = pod();
      const key = `stops-${word}`;
      await store.take(key, QUICK, 2, (await now()) + offsetMs);
      // real-clock: the refill is the server's to measure
      await Bun.sleep(QUICK_TOKEN_MS);
      expect((await store.peek(key, QUICK, await now())).remaining).toBeGreaterThan(0);
      expect((await store.take(key, QUICK, 1, await now())).allowed).toBe(true);
    });
  });

  test('a bucket stamped an hour from now is a full one, not an hour of refusals', async () => {
    const { store, now, stamp } = pod();
    await stamp('rl2:stamped', 0, (await now()) + HOUR_MS);
    expect((await store.peek('stamped', SLOW, await now())).remaining).toBe(2);
    for (const remaining of [1, 0]) {
      expect(await store.take('stamped', SLOW, 1, await now())).toMatchObject({
        allowed: true,
        remaining,
      });
    }
    // One burst, once: the bucket is stamped by the right clock from here on.
    expect((await store.take('stamped', SLOW, 1, await now())).allowed).toBe(false);
  });

  // While a deploy rolls, a pod of 33.2 stamps ITS clock. On one bucket with it, an hour ahead, every
  // take found the bucket stamped ahead, which is full: 60 of 60 allowed, and the limit was off.
  test('a pod of 33.2 beside it, an hour ahead, switches no limit off', async () => {
    const { store, now, stamp, before } = pod();
    let allowed = 0;
    for (let visit = 0; visit < 20; visit += 1) {
      await stamp(`${before}rolled`, 0, (await now()) + HOUR_MS);
      if ((await store.take('rolled', SLOW, 1, await now())).allowed) allowed += 1;
    }
    expect(allowed).toBe(SLOW.capacity);
  });
};

describe.skipIf(pgUrl === '')('live · postgres · a pod with a wrong clock', () => {
  const schema = `x_rl_clock_${RUN}`;
  let sql: Bun.SQL;
  let executor: PgExecutor;
  beforeAll(async () => {
    sql = new Bun.SQL(pgUrl, { max: 2, connection: { search_path: schema } });
    await sql.unsafe(`create schema ${schema}`, []);
    for (const piece of SQL_RATE_LIMIT_TABLE.split(';')) {
      if (piece.trim().length > 0) await sql.unsafe(piece, []);
    }
    executor = {
      query: async <R>(text: string, values: readonly unknown[]): Promise<readonly R[]> =>
        (await sql.unsafe(text, [...values])) as readonly R[],
    };
  });
  afterAll(async () => {
    await sql.unsafe(`drop schema if exists ${schema} cascade`, []);
    await sql.end();
  });
  const store = () =>
    postgresRateLimitStore({ executor, deadlineMs: DEADLINE_MS, timeFrom: 'store' });
  const now = async (): Promise<number> => {
    const rows = await sql.unsafe('select extract(epoch from clock_timestamp()) * 1000 as at', []);
    return Math.floor(Number((rows as { readonly at: string }[])[0]?.at));
  };
  const stamp = (key: string, tokens: number, atMs: number, of: Bucket = SLOW) =>
    sql.unsafe(
      `insert into x_rate_limit (key, tokens, capacity, refill_per_second, last_ms, spent)
       values ($1, $2, $3, $4, $5, true)
       on conflict (key) do update set tokens = excluded.tokens, last_ms = excluded.last_ms`,
      [key, tokens, of.capacity, of.refillPerSecond, atMs],
    );

  speaksAnyClock(() => ({ store: store(), before: '', now, stamp }));

  test('a purge asked by a pod an hour ahead resets nobody', async () => {
    const slow: Bucket = { ...SLOW, capacity: 5 };
    const at = await now();
    await stamp('rl2:throttled', 0, at, slow);
    await stamp('rl2:refilled', 0, at - HOUR_MS, slow);
    await stamp('rl2:from-tomorrow', 0, at + 24 * HOUR_MS, slow);
    // 33.2's own: the one an hour ahead is a caller that pod still refuses, and it goes when that
    // pod's clock would have it full. No row of a release that is gone is left for ever.
    await stamp('throttled', 0, at + HOUR_MS, slow);
    // Spent this moment by a pod an hour behind, which reads as an hour of refill on any other clock.
    await stamp('throttled-behind', 0, at - HOUR_MS, slow);
    await stamp('refilled', 0, at - 25 * HOUR_MS, slow);
    await store().purgeExpired(at + HOUR_MS);
    const rows = await sql.unsafe(
      'select key from x_rate_limit where capacity = 5 order by key',
      [],
    );
    expect((rows as { readonly key: string }[]).map((row) => row.key)).toEqual([
      'rl2:throttled',
      'throttled',
      'throttled-behind',
    ]);
  });
});

describe.skipIf(redisUrl === '')('live · redis · a pod with a wrong clock', () => {
  const prefix = `xlive-rl-clock-${RUN}`;
  const client = redisUrl === '' ? undefined : redisClient(redisUrl);
  const send = (command: string, args: string[]): Promise<unknown> =>
    (client as NonNullable<typeof client>).send(command, args);
  // Connected up front: a command refused while it dials is decided in memory, never by Redis.
  beforeAll(async () => {
    await client?.connect();
  });
  afterAll(async () => {
    const keys = (await send('KEYS', [`${prefix}:*`])) as string[];
    if (keys.length > 0) await send('DEL', keys);
    client?.close();
  });
  speaksAnyClock(() => ({
    store: redisRateLimitStore({
      client: { send },
      prefix,
      deadlineMs: DEADLINE_MS,
      timeFrom: 'store',
    }),
    now: async () => {
      const [seconds] = (await send('TIME', [])) as [string];
      return Number(seconds) * 1000;
    },
    before: 'rl:',
    stamp: (name, tokens, atMs) =>
      send('HSET', [`${prefix}:${name}`, 't', String(tokens), 'l', String(atMs)]),
  }));
});

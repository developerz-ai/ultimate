// Which clock a shared bucket is measured on, as each store asks for it, and what one process does
// with a bucket its own clock stamped before that clock was set back.

import { afterEach, describe, expect, test } from 'bun:test';
import type { Bucket } from './rate-limit';
import { memoryRateLimitStore } from './rate-limit';
import { defaultRateLimitTime } from './rate-limit-clock';
import { postgresRateLimitStore } from './rate-limit-postgres';
import { redisRateLimitStore } from './rate-limit-redis';

const NOW = 1_700_000_000_000;
const HOUR_MS = 3_600_000;
const bucket: Bucket = { capacity: 2, refillPerSecond: 1 };

const declared = Bun.env['ULTIMATE_ENV'];
afterEach(() => {
  if (declared === undefined) delete Bun.env['ULTIMATE_ENV'];
  else Bun.env['ULTIMATE_ENV'] = declared;
});

/** The instant each store hands its server on a take; `null` and `''` ask for the server's own. */
const askedOf = async (): Promise<readonly unknown[]> => {
  const asked: unknown[] = [];
  await postgresRateLimitStore({
    executor: {
      query: (_text, values) => {
        asked.push(values.at(-1));
        return Promise.resolve([{ tokens: 1, spent: true }] as never);
      },
    },
  }).take('k', bucket, 1, NOW);
  await redisRateLimitStore({
    client: {
      send: (_command, args) => {
        asked.push(args.at(-1));
        return Promise.resolve(['1', 1]);
      },
    },
  }).take('k', bucket, 1, NOW);
  return asked;
};

describe('whose clock refills a shared bucket', () => {
  test.each(['production', 'staging', 'development'])('%s: the store its own', async (name) => {
    Bun.env['ULTIMATE_ENV'] = name;
    expect(defaultRateLimitTime()).toBe('store');
    expect(await askedOf()).toEqual([null, '']);
  });

  test('test: the clock the suite froze', async () => {
    Bun.env['ULTIMATE_ENV'] = 'test';
    expect(await askedOf()).toEqual([NOW, String(NOW)]);
  });

  test('an environment nobody can name is a deployment', () => {
    Bun.env['ULTIMATE_ENV'] = 'prod';
    expect(defaultRateLimitTime()).toBe('store');
  });
});

describe('one process whose clock is set back', () => {
  test('an hour back: a spent bucket is a full one, once', async () => {
    const store = memoryRateLimitStore();
    await store.take('k', bucket, 2, NOW + HOUR_MS);
    expect((await store.peek('k', bucket, NOW)).remaining).toBe(2);
    expect(await store.take('k', bucket, 2, NOW)).toMatchObject({ allowed: true, remaining: 0 });
    expect((await store.take('k', bucket, 1, NOW)).allowed).toBe(false);
    expect((await store.take('k', bucket, 1, NOW + 1_000)).allowed).toBe(true);
  });

  test('a few seconds back, as a time server corrects: no free token', async () => {
    const store = memoryRateLimitStore();
    await store.take('k', bucket, 2, NOW + 10_000);
    expect((await store.peek('k', bucket, NOW)).remaining).toBe(0);
    expect((await store.take('k', bucket, 1, NOW)).allowed).toBe(false);
  });
});

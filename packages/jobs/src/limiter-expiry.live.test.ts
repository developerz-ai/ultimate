// The limiter expiry scenarios against the Redis driver and a real server, under a frozen clock:
// this proves the nack script keeps `expiresAt` for them. The Redis driver keeps no lease store, so
// alone it refuses a limiter outright; paired with one, as an embedder may, a refusal defers.
// Skips unless `TEST_REDIS_URL`.

import { afterAll, describe } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { redisJobDriver } from './driver-redis';
import { memoryLeaseStore } from './leases';
import { limiterExpiryScenarios } from './limiter-expiry-fixture';

const url = Bun.env['TEST_REDIS_URL'] ?? '';
const clock = frozenClock('2026-12-23T00:00:00.000Z');
const client = url === '' ? undefined : new Bun.RedisClient(url);
const prefixes: string[] = [];

describe.skipIf(url === '')('a limiter refusal and expiresAt, on the redis driver', () => {
  // `KEYS` over the namespaces this run owns, in a teardown only — never a path the driver takes.
  afterAll(async () => {
    if (client === undefined) return;
    for (const prefix of prefixes) {
      const found: unknown = await client.send('KEYS', [`{${prefix}}:*`]);
      for (const key of Array.isArray(found) ? found : []) await client.send('DEL', [String(key)]);
    }
    client.close();
  });

  limiterExpiryScenarios('redis', {
    driver() {
      const prefix = `xlive-limiter-expiry-${crypto.randomUUID()}`;
      prefixes.push(prefix);
      return Promise.resolve({
        ...redisJobDriver({ prefix, clock, ...(client === undefined ? {} : { client }) }),
        leases: memoryLeaseStore({ clock }),
      });
    },
    now: () => Promise.resolve(clock.now().getTime()),
    elapse: (_driver, ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
  });
});

// The edited-checkout scenarios against the Redis driver and a real server, under a frozen clock: the
// edit recorded on a run, and `start_next` in each script that ends one. Skips unless `TEST_REDIS_URL`.

import { afterAll, describe } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { nextRunScenarios } from './driver-next-run-fixture';
import { redisJobDriver } from './driver-redis';

const url = Bun.env['TEST_REDIS_URL'] ?? '';
const clock = frozenClock('2026-12-23T00:00:00.000Z');
const client = url === '' ? undefined : new Bun.RedisClient(url);
const prefixes: string[] = [];

describe.skipIf(url === '')('an edit onto a compensating retry, on the redis driver', () => {
  // `KEYS` over the namespaces this run owns, in a teardown only — never a path the driver takes.
  afterAll(async () => {
    if (client === undefined) return;
    for (const prefix of prefixes) {
      const found: unknown = await client.send('KEYS', [`{${prefix}}:*`]);
      for (const key of Array.isArray(found) ? found : []) await client.send('DEL', [String(key)]);
    }
    client.close();
  });

  nextRunScenarios('redis', {
    driver() {
      const prefix = `xlive-next-${crypto.randomUUID()}`;
      prefixes.push(prefix);
      return Promise.resolve(
        redisJobDriver({ prefix, clock, ...(client === undefined ? {} : { client }) }),
      );
    },
    elapse: (_driver, ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
  });
});

// Every ending of a compensated run against the Redis driver and a real server, under a frozen
// clock: this proves the scripts under them. Skips unless `TEST_REDIS_URL`.

import { afterAll, describe } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { redisJobDriver } from './driver-redis';
import { useFakeTime } from './fake-time-fixture';
import type { EndingsHarness } from './saga-endings-fixture';
import { sagaEndings } from './saga-endings-fixture';
import { sagaDoubts } from './saga-once-fixture';

const url = Bun.env['TEST_REDIS_URL'] ?? '';
const clock = frozenClock('2026-12-23T00:00:00.000Z');
const client = url === '' ? undefined : new Bun.RedisClient(url);
const prefixes: string[] = [];

describe.skipIf(url === '')('every ending of a compensated run, on the redis driver', () => {
  // `KEYS` over the namespaces this run owns, in a teardown only — never a path the driver takes.
  afterAll(async () => {
    if (client === undefined) return;
    for (const prefix of prefixes) {
      const found: unknown = await client.send('KEYS', [`{${prefix}}:*`]);
      for (const key of Array.isArray(found) ? found : []) await client.send('DEL', [String(key)]);
    }
    client.close();
  });

  const harness: EndingsHarness = {
    driver() {
      const prefix = `xlive-saga-${crypto.randomUUID()}`;
      prefixes.push(prefix);
      return Promise.resolve(
        redisJobDriver({ prefix, clock, ...(client === undefined ? {} : { client }) }),
      );
    },
    now: () => Promise.resolve(clock.now().getTime()),
    elapse: (_driver, ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
    time: useFakeTime(),
  };
  sagaEndings('redis', harness);
  sagaDoubts('redis', harness);
});

// A batch on the redis driver and a real server, under a frozen clock: the scripts under it. Skips
// unless `TEST_REDIS_URL`.

import { afterAll, describe } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { redisJobDriver } from './driver-redis';
import { batches } from './job-batch-fixture';

const url = Bun.env['TEST_REDIS_URL'] ?? '';
const clock = frozenClock('2026-12-29T00:00:00.000Z');
const client = url === '' ? undefined : new Bun.RedisClient(url);
const prefixes: string[] = [];

describe.skipIf(url === '')('a batch of jobs', () => {
  // `KEYS` over the namespaces this run owns, in a teardown only — never a path the driver takes.
  afterAll(async () => {
    if (client === undefined) return;
    for (const prefix of prefixes) {
      const found: unknown = await client.send('KEYS', [`{${prefix}}:*`]);
      const keys = Array.isArray(found) ? found.map(String) : [];
      // In one command: a round trip each was 3,000 of them, and past a hook's time on a busy machine.
      if (keys.length > 0) await client.send('DEL', keys);
    }
    client.close();
  });

  batches('redis', {
    clock,
    driver() {
      const prefix = `xlive-batch-${crypto.randomUUID()}`;
      prefixes.push(prefix);
      return Promise.resolve(
        redisJobDriver({ prefix, clock, ...(client === undefined ? {} : { client }) }),
      );
    },
    elapse: (ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
    purge: async (_driver, id) => void (await client?.del(`{${prefixes.at(-1) ?? ''}}:job:${id}`)),
  });
});

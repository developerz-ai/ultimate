// `JobDriver.behind` on Redis beside thousands of runs that something else waits behind: a look goes over
// them a page at a time, so no script holds the server for all of them. Skips unless `TEST_REDIS_URL`.

import { afterAll, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { NEXT_RUN_STEP } from './driver-enqueue';
import type { RedisSender } from './driver-redis';
import { redisJobDriver } from './driver-redis';
import { BEHIND_PAGE, REDIS_JOBS_BEHIND } from './job-behind';

const url = Bun.env['TEST_REDIS_URL'] ?? '';
const client = url === '' ? undefined : new Bun.RedisClient(url);
const RUNS = 3 * BEHIND_PAGE;

describe.skipIf(url === '')('live · redis · which jobs wait behind a run', () => {
  afterAll(() => client?.close());

  test('found among thousands, with no script given more than a page of them', async () => {
    const redis = client ?? expect.unreachable('skipped without a server');
    const prefix = `xlive-behind-${crypto.randomUUID()}`;
    const ns = `{${prefix}}`;
    const keys = [`${ns}:behind`];
    const seeded: Promise<unknown>[] = [];
    for (let at = 0; at < RUNS; at += 1) {
      const [job, steps] = [`${ns}:job:h${at}`, `${ns}:steps:r${at}`];
      const name = at % 2 === 0 ? 'mail' : 'report';
      keys.push(job, steps);
      seeded.push(redis.send('ZADD', [`${ns}:behind`, String(at), `h${at}`]));
      seeded.push(redis.send('HSET', [job, 'name', name, 'runId', `r${at}`]));
      seeded.push(redis.send('HSET', [steps, NEXT_RUN_STEP, JSON.stringify([`w${at}`, name])]));
    }
    await Promise.all(seeded);
    try {
      /** Runs each script of a look was given, after its hash, its key and the job's name. */
      const pages: number[] = [];
      const hash = new Bun.CryptoHasher('sha1').update(REDIS_JOBS_BEHIND).digest('hex');
      const watched: RedisSender = {
        send: (command, args) => {
          if (args[0] === hash || args[0] === REDIS_JOBS_BEHIND) pages.push(args.length - 5);
          return redis.send(command, args);
        },
      };
      const clock = frozenClock('2026-12-30T00:00:00.000Z');
      const driver = redisJobDriver({ prefix, clock, client: watched });
      // Two of that job, one of another, and one nobody recorded.
      const asked = ['w0', `w${RUNS - 2}`, 'w1', 'nobody'];
      expect(await driver.behind?.('mail', asked)).toEqual(['w0', `w${RUNS - 2}`]);
      expect(pages.length).toBeGreaterThan(1);
      // `COUNT` is a floor: a bucket of the set comes whole.
      expect(Math.max(...pages)).toBeLessThan(2 * BEHIND_PAGE);
      expect(pages.reduce((sum, page) => sum + page, 0)).toBeGreaterThanOrEqual(RUNS);
    } finally {
      await redis.send('DEL', keys);
    }
  });
});

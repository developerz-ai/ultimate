// A step still running when the body beside it is over (`steps-in-flight-fixture.ts`), on the Redis
// driver and a real server, under a frozen clock. Skips unless `TEST_REDIS_URL`.

import { afterAll, describe } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { redisJobDriver } from './driver-redis';
import { useFakeTime } from './fake-time-fixture';
import type { EndingsHarness } from './saga-endings-fixture';
import { stepsCutShort } from './steps-cut-short-fixture';
import { stepsHeldAround } from './steps-held-around-fixture';
import { stepsInFlight } from './steps-in-flight-fixture';
import { stepsLateWrites } from './steps-late-write-fixture';
import { stepsLeftBehind } from './steps-left-behind-fixture';
import { stepsThatLose } from './steps-losers-fixture';
import { stepsInOrder } from './steps-order-fixture';
import { stepsWokenFor } from './steps-woken-for-fixture';

const url = Bun.env['TEST_REDIS_URL'] ?? '';
const clock = frozenClock('2026-12-23T00:00:00.000Z');
const client = url === '' ? undefined : new Bun.RedisClient(url);
const prefixes: string[] = [];

describe.skipIf(url === '')(
  'a step still running when its body is over, on the redis driver',
  () => {
    // `KEYS` over the namespaces this run owns, in a teardown only — never a path the driver takes.
    afterAll(async () => {
      if (client === undefined) return;
      for (const prefix of prefixes) {
        const found: unknown = await client.send('KEYS', [`{${prefix}}:*`]);
        for (const key of Array.isArray(found) ? found : [])
          await client.send('DEL', [String(key)]);
      }
      client.close();
    });

    const harness: EndingsHarness = {
      driver() {
        const prefix = `xlive-in-flight-${crypto.randomUUID()}`;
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
    stepsInFlight('redis', harness);
    stepsLateWrites('redis', harness);
    stepsLeftBehind('redis', harness, { operator: false });
    stepsHeldAround('redis', harness);
    stepsInOrder('redis', harness);
    stepsWokenFor('redis', harness);
    stepsThatLose('redis', harness);
    stepsCutShort('redis', harness);
  },
);

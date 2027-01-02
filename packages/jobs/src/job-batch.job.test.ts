// A batch on the pg driver and the embedded Postgres: the statements under it. Opt-in (`.job.`).

import { afterAll, describe, setDefaultTimeout } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { postgresJobDriver } from './driver-pg';
import { embeddedPg } from './embedded-pg-fixture';
import { batches } from './job-batch-fixture';

/** The embedded Postgres boot rides the first scenario — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

afterAll(async () => {
  await (await embeddedPg()).close();
});

describe('a batch of jobs', () => {
  const clock = frozenClock('2026-12-29T00:00:00.000Z');
  batches('pg', {
    clock,
    async driver() {
      const pg = await embeddedPg();
      await pg.reset();
      return postgresJobDriver({ executor: pg.executor });
    },
    async elapse(ms) {
      clock.advance(ms);
      await (await embeddedPg()).age(ms);
    },
    purge: async (driver, id) => void (await driver.introspect?.remove(id)),
  });
});

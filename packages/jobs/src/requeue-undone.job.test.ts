// A retry of a run whose steps were undone, on the pg driver and the embedded Postgres: the
// statements. Opt-in (`.job.`).

import { afterAll, describe, setDefaultTimeout } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { postgresJobDriver } from './driver-pg';
import { embeddedPg } from './embedded-pg-fixture';
import { requeueUndone } from './requeue-undone-fixture';

/** The embedded Postgres boot rides the first scenario — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

afterAll(async () => {
  await (await embeddedPg()).close();
});

describe('a retry of a run whose steps were undone', () => {
  requeueUndone('pg', {
    clock: frozenClock('2026-12-29T00:00:00.000Z'),
    async driver() {
      const pg = await embeddedPg();
      await pg.reset();
      return postgresJobDriver({ executor: pg.executor });
    },
    async elapse(ms) {
      await (await embeddedPg()).age(ms);
    },
  });
});

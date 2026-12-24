// The edited-checkout scenarios against the pg driver and the embedded Postgres: `SQL_ENQUEUE_AFTER`,
// and the ending settles that start what it recorded. Opt-in (`.job.`): booting Postgres costs seconds.

import { describe, setDefaultTimeout } from 'bun:test';
import { nextRunScenarios } from './driver-next-run-fixture';
import { postgresJobDriver } from './driver-pg';
import { embeddedPg } from './embedded-pg-fixture';

/** The embedded Postgres boot rides the first scenario — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

describe('an edit onto a compensating retry, on the pg driver', () => {
  nextRunScenarios('pg', {
    async driver() {
      const pg = await embeddedPg();
      await pg.reset();
      return postgresJobDriver({ executor: pg.executor });
    },
    async elapse(_driver, ms) {
      await (await embeddedPg()).age(ms);
    },
  });
});

// An occurrence fired twice, over the pg queue on the embedded Postgres, with the watermark kept in
// another store (`scheduler-refire-fixture.ts`). Opt-in (`.job.`).

import { describe, setDefaultTimeout } from 'bun:test';
import { postgresJobDriver } from './driver-pg';
import { embeddedPg } from './embedded-pg-fixture';
import { refireScenarios } from './scheduler-refire-fixture';

/** The embedded Postgres boot rides the first scenario — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

describe('an occurrence fired twice, on the pg driver', () => {
  const open = async () => {
    const pg = await embeddedPg();
    await pg.reset();
    return postgresJobDriver({ executor: pg.executor });
  };
  refireScenarios('pg', open, false);
});

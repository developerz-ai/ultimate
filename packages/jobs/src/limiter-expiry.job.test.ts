// The limiter expiry scenarios against the pg driver and the embedded Postgres: the memory suite
// proves the decision, this proves `SQL_NACK` keeps `expires_at` for it. Opt-in (`.job.`).

import { describe, setDefaultTimeout } from 'bun:test';
import { postgresJobDriver } from './driver-pg';
import { embeddedPg } from './embedded-pg-fixture';
import { limiterExpiryScenarios } from './limiter-expiry-fixture';

/** The embedded Postgres boot rides the first scenario — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

describe('a limiter refusal and expiresAt, on the pg driver', () => {
  limiterExpiryScenarios('pg', {
    async driver() {
      const pg = await embeddedPg();
      await pg.reset();
      return postgresJobDriver({ executor: pg.executor });
    },
    async now() {
      const [row] = await (await embeddedPg()).executor.query<{ ms: string }>(
        'select (extract(epoch from now()) * 1000)::bigint::text as ms',
        [],
      );
      return Number(row?.ms);
    },
    async elapse(_driver, ms) {
      await (await embeddedPg()).age(ms);
    },
  });
});

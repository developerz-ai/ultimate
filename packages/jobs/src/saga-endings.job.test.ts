// Every ending of a compensated run against the pg driver and the embedded Postgres: the memory
// suite proves the decisions, this proves the statements under them. Opt-in (`.job.`).

import { describe, setDefaultTimeout } from 'bun:test';
import { postgresJobDriver } from './driver-pg';
import { embeddedPg } from './embedded-pg-fixture';
import { useFakeTime } from './fake-time-fixture';
import type { EndingsHarness } from './saga-endings-fixture';
import { sagaEndings } from './saga-endings-fixture';
import { sagaDoubts } from './saga-once-fixture';

/** The embedded Postgres boot rides the first scenario — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

describe('every ending of a compensated run, on the pg driver', () => {
  const harness: EndingsHarness = {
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
    time: useFakeTime(),
  };
  sagaEndings('pg', harness);
  sagaDoubts('pg', harness);
});

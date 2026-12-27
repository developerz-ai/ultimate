// A step still running when the body beside it is over (`steps-in-flight-fixture.ts`), on the pg
// driver and the embedded Postgres. Opt-in (`.job.`).

import { describe, setDefaultTimeout } from 'bun:test';
import { postgresJobDriver } from './driver-pg';
import { embeddedPg } from './embedded-pg-fixture';
import { postgresEventBus } from './events-pg';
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

/** The embedded Postgres boot rides the first scenario — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

describe('a step still running when its body is over, on the pg driver', () => {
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
  stepsInFlight('pg', harness);
  stepsLateWrites('pg', harness);
  stepsLeftBehind('pg', harness);
  stepsHeldAround('pg', harness);
  stepsInOrder('pg', harness);
  stepsWokenFor('pg', harness);
  stepsThatLose('pg', harness);
  stepsCutShort('pg', harness, {
    bus: async () => postgresEventBus({ executor: (await embeddedPg()).executor, wakes: true }),
  });
});

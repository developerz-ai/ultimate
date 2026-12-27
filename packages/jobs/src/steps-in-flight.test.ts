// A step still running when the body beside it is over (`steps-in-flight-fixture.ts`), on the memory
// driver under an injected clock. Postgres: `.job.test.ts`. Redis: `.live.test.ts`.

import { describe } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { memoryJobDriver } from './driver-memory';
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

const clock = frozenClock('2026-12-23T00:00:00.000Z');

describe('a step still running when its body is over, on the memory driver', () => {
  const harness: EndingsHarness = {
    driver: () => Promise.resolve(memoryJobDriver({ clock })),
    now: () => Promise.resolve(clock.now().getTime()),
    elapse: (_driver, ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
    time: useFakeTime(),
  };
  stepsInFlight('memory', harness);
  stepsLateWrites('memory', harness);
  stepsLeftBehind('memory', harness);
  stepsHeldAround('memory', harness);
  stepsInOrder('memory', harness);
  stepsWokenFor('memory', harness);
  stepsThatLose('memory', harness);
  stepsCutShort('memory', harness);
});

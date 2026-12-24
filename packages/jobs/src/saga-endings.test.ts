// Every ending of a compensated run on the memory driver, under an injected clock. The Postgres
// half is `saga-endings.job.test.ts`, the Redis half `saga-endings.live.test.ts`.

import { describe } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { memoryJobDriver } from './driver-memory';
import { useFakeTime } from './fake-time-fixture';
import type { EndingsHarness } from './saga-endings-fixture';
import { sagaEndings } from './saga-endings-fixture';
import { sagaDoubts } from './saga-once-fixture';

const clock = frozenClock('2026-12-23T00:00:00.000Z');

describe('every ending of a compensated run, on the memory driver', () => {
  const harness: EndingsHarness = {
    driver: () => Promise.resolve(memoryJobDriver({ clock })),
    now: () => Promise.resolve(clock.now().getTime()),
    elapse: (_driver, ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
    time: useFakeTime(),
  };
  sagaEndings('memory', harness);
  sagaDoubts('memory', harness);
});

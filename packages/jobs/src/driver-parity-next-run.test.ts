// The edited-checkout scenarios on the memory driver, under an injected clock. The Postgres half is
// `driver-pg-next-run.job.test.ts`, the Redis half `driver-redis-next-run.live.test.ts`.

import { describe } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { memoryJobDriver } from './driver-memory';
import { nextRunScenarios } from './driver-next-run-fixture';

const clock = frozenClock('2026-12-23T00:00:00.000Z');

describe('an edit onto a compensating retry, on the memory driver', () => {
  nextRunScenarios('memory', {
    driver: () => Promise.resolve(memoryJobDriver({ clock })),
    elapse: (_driver, ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
  });
});

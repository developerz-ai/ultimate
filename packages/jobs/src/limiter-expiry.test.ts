// The limiter expiry scenarios on the memory driver, under an injected clock. The Postgres half is
// `limiter-expiry.job.test.ts`, the Redis half `limiter-expiry.live.test.ts`.

import { describe } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { memoryJobDriver } from './driver-memory';
import { limiterExpiryScenarios } from './limiter-expiry-fixture';

const clock = frozenClock('2026-12-23T00:00:00.000Z');

describe('a limiter refusal and expiresAt, on the memory driver', () => {
  limiterExpiryScenarios('memory', {
    driver: () => Promise.resolve(memoryJobDriver({ clock })),
    now: () => Promise.resolve(clock.now().getTime()),
    elapse: (_driver, ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
  });
});

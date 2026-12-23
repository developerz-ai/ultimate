// The limiter expiry scenarios on the memory driver, under an injected clock. The Postgres half is
// `limiter-expiry.job.test.ts`, the Redis half `limiter-expiry.live.test.ts`.

import { describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { memoryJobDriver } from './driver-memory';
import { memoryLeaseStore } from './leases';
import { limiter, resetLimiters } from './limiter';
import { limiterExpiryScenarios } from './limiter-expiry-fixture';
import { limiterGate, limiterLeaseKey } from './limiter-gate';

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

  test('a refusal names the run it kept from starting, and a call names none', async () => {
    const store = memoryLeaseStore({ clock });
    await store.acquire(limiterLeaseKey('vendor', 'concurrency'), 1, 60_000, 'peer');
    const vendor = limiter('vendor', { concurrency: 1 });
    const gate = limiterGate(vendor, { leases: () => ({ store, driver: 'memory' }), clock });
    const refusal = (run: Promise<unknown>) => run.catch((error: unknown) => error);
    expect(await refusal(gate.run('charge', 'run-1', async () => 'ran'))).toMatchObject({
      code: 'X_RATE_LIMITED',
      unstarted: { job: 'charge', runId: 'run-1' },
    });
    expect(await refusal(gate.spend('charge', async () => 'ran'))).toMatchObject({
      code: 'X_RATE_LIMITED',
      unstarted: undefined,
    });
    resetLimiters();
  });
});

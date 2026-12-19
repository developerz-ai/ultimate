// A fan-out on a lent admission queues in linear work: each sibling's cycle check walks direct wait
// edges, never copies the queue ahead of it, so N parallel calls cost O(N) checks, not O(N³).

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { installJobDriver, resetJobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { resetJobs } from './job';
import { memoryLeaseStore } from './leases';
import { limiter, resetLimiters } from './limiter';
import { limiterGateFor } from './limiter-gate';
import { withLimiter } from './limiter-spend';

const clock = frozenClock('2026-12-18T00:00:00Z');
const SIBLINGS = 2_000;

afterEach(() => {
  resetJobDriver();
  resetLimiters();
  resetJobs();
});

/** Milliseconds of synchronous work to queue `SIBLINGS` calls, every one of which then runs. */
const fanOut = async (nested: boolean): Promise<number> => {
  installJobDriver(memoryJobDriver({ clock, leases: memoryLeaseStore({ clock }) }));
  const vendor = limiter('vendor', { concurrency: 1 });
  let ran = 0;
  let queued = 0;
  const siblings = () => {
    const started = performance.now();
    const calls = Array.from({ length: SIBLINGS }, () =>
      withLimiter(vendor, () => {
        ran += 1;
      }),
    );
    queued = performance.now() - started;
    return Promise.all(calls);
  };
  // Nested: the siblings are queued inside a borrow, so each has an enclosing borrow to check.
  await limiterGateFor(vendor).run('sync', 'run-1', () =>
    nested ? withLimiter(vendor, siblings) : siblings(),
  );
  expect(ran).toBe(SIBLINGS);
  return queued;
};

describe('a wide fan-out on a held limiter', () => {
  for (const nested of [false, true]) {
    test(`${nested ? 'inside a borrow' : 'on the holder'}: ${SIBLINGS} siblings queue in linear work`, async () => {
      // Linear work is single-digit milliseconds here; the cubic walk took seconds.
      expect(await fanOut(nested)).toBeLessThan(500);
    });
  }
});

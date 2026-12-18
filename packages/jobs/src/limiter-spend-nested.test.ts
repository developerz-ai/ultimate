// `withLimiter(L)` inside code that already holds L — a `job({ limiter: L })` body, or an outer
// `withLimiter(L)` — reuses the held admission: no second slot, no second rate stamp. Refusing it
// was `X_RATE_LIMITED`, a retry that is never counted, so the run deferred forever.

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock, isUltimateError } from '@ultimat3/core';
import { installJobDriver, resetJobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { resetJobs } from './job';
import { memoryLeaseStore } from './leases';
import { limiter, resetLimiters } from './limiter';
import { limiterGateFor, limiterLeaseKey } from './limiter-gate';
import { withLimiter } from './limiter-spend';

const clock = frozenClock('2026-12-18T00:00:00Z');

const install = () => {
  const leases = memoryLeaseStore({ clock });
  installJobDriver(memoryJobDriver({ clock, leases }));
  return leases;
};

const codeOf = async (run: Promise<unknown>): Promise<string | undefined> => {
  try {
    await run;
  } catch (error) {
    if (isUltimateError(error)) return error.code;
    throw error;
  }
  return undefined;
};

afterEach(() => {
  resetJobDriver();
  resetLimiters();
  resetJobs();
});

describe('withLimiter inside a holder of the same limiter', () => {
  test('a job({ limiter: L }) body calling withLimiter(L) at concurrency 1 runs, once', async () => {
    const leases = install();
    const vendor = limiter('vendor', { concurrency: 1 });
    const ran = await limiterGateFor(vendor).run('sync', 'run-1', async () => {
      const held = await leases.held(limiterLeaseKey('vendor', 'concurrency'));
      return withLimiter(vendor, () => held);
    });
    expect(ran).toBe(1);
    expect(await leases.held(limiterLeaseKey('vendor', 'concurrency'))).toBe(0);
  });

  test('the run spent the rate: the nested call spends none (limit 1 still admits it)', async () => {
    const leases = install();
    const vendor = limiter('vendor', { rate: { limit: 1, windowMs: 60_000 } });
    const ran = await limiterGateFor(vendor).run('sync', 'run-1', () =>
      withLimiter(vendor, () => withLimiter(vendor, () => 'ran')),
    );
    expect(ran).toBe('ran');
    expect(await leases.held(limiterLeaseKey('vendor', 'rate'))).toBe(1);
  });

  test('a DIFFERENT limiter inside the run still spends its own budget', async () => {
    install();
    const vendor = limiter('vendor', { concurrency: 1 });
    const other = limiter('other', { concurrency: 1 });
    let release = (): void => undefined;
    const outer = withLimiter(other, () => new Promise<void>((done) => (release = done)));
    const code = await limiterGateFor(vendor).run('sync', 'run-1', () =>
      codeOf(withLimiter(other, () => 'ran')),
    );
    expect(code).toBe('X_RATE_LIMITED');
    release();
    await outer;
  });

  test('parallel nested calls share NO slot: one reuses, siblings acquire their own or are refused', async () => {
    const leases = install();
    const vendor = limiter('vendor', { concurrency: 2 });
    let peak = 0;
    const call = (n: number) =>
      withLimiter(vendor, async () => {
        peak = Math.max(peak, await leases.held(limiterLeaseKey('vendor', 'concurrency')));
        await Promise.resolve();
        return n;
      }).then(
        (value) => `ran ${value}`,
        async (error: unknown) => (isUltimateError(error) ? error.code : 'other'),
      );
    const outcomes = await limiterGateFor(vendor).run('sync', 'run-1', () =>
      Promise.all([call(1), call(2), call(3)]),
    );
    // The first reuses the run's slot, the second takes the fleet's other one, the third is over.
    expect(outcomes).toEqual(['ran 1', 'ran 2', 'X_RATE_LIMITED']);
    expect(peak).toBe(2);
    expect(await leases.held(limiterLeaseKey('vendor', 'concurrency'))).toBe(0);
  });

  test('a nested call that has ended frees the reuse for the next sequential one', async () => {
    install();
    const vendor = limiter('vendor', { concurrency: 1 });
    const ran = await limiterGateFor(vendor).run('sync', 'run-1', async () => [
      await withLimiter(vendor, () => 'a'),
      await withLimiter(vendor, () => 'b'),
    ]);
    expect(ran).toEqual(['a', 'b']);
  });

  test('the hold ends with the body: a later call outside it spends again', async () => {
    install();
    const vendor = limiter('vendor', { rate: { limit: 1, windowMs: 60_000 } });
    expect(await withLimiter(vendor, () => 'first')).toBe('first');
    expect(await codeOf(withLimiter(vendor, () => 'second'))).toBe('X_RATE_LIMITED');
  });
});

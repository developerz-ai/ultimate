// `withLimiter(L)` inside code that already holds L — a `job({ limiter: L })` body, or an outer
// `withLimiter(L)` — reuses the held admission: no second slot, no second rate stamp. Refusing it
// was `X_RATE_LIMITED`, a retry that is never counted, so the run deferred forever. Parallel
// siblings wait their turn on it rather than being refused.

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

  test('parallel nested calls WAIT for the lent admission: one at a time, every one runs', async () => {
    const leases = install();
    const vendor = limiter('vendor', { concurrency: 2 });
    let active = 0;
    let peak = 0;
    let slots = 0;
    const call = (n: number) =>
      withLimiter(vendor, async () => {
        active += 1;
        peak = Math.max(peak, active);
        slots = Math.max(slots, await leases.held(limiterLeaseKey('vendor', 'concurrency')));
        await Promise.resolve();
        active -= 1;
        return `ran ${n}`;
      });
    const outcomes = await limiterGateFor(vendor).run('sync', 'run-1', () =>
      Promise.all([call(1), call(2), call(3)]),
    );
    // One slot never covers N parallel calls: they serialise on it, and none takes a second.
    expect(outcomes).toEqual(['ran 1', 'ran 2', 'ran 3']);
    expect(peak).toBe(1);
    expect(slots).toBe(1);
    expect(await leases.held(limiterLeaseKey('vendor', 'concurrency'))).toBe(0);
  });

  for (const [label, limits] of [
    ['concurrency 1', { concurrency: 1 }],
    ['rate-only limit 1', { rate: { limit: 1, windowMs: 60_000 } }],
  ] as const) {
    test(`${label}: a body running Promise.all of two calls completes, each call once`, async () => {
      install();
      const vendor = limiter('vendor', limits);
      const runs = { a: 0, b: 0 };
      const ran = await limiterGateFor(vendor).run('sync', 'run-1', () =>
        Promise.all([
          withLimiter(vendor, async () => {
            runs.a += 1;
            await Promise.resolve();
            return 'a';
          }),
          withLimiter(vendor, () => {
            runs.b += 1;
            return 'b';
          }),
        ]),
      );
      expect(ran).toEqual(['a', 'b']);
      expect(runs).toEqual({ a: 1, b: 1 });
    });
  }

  test('a sibling that failed hands the admission on: the next one still runs', async () => {
    install();
    const vendor = limiter('vendor', { concurrency: 1 });
    const outcomes = await limiterGateFor(vendor).run('sync', 'run-1', () =>
      Promise.allSettled([
        withLimiter(vendor, () => Promise.reject(new TypeError('vendor down'))),
        withLimiter(vendor, () => 'b'),
      ]),
    );
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled']);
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

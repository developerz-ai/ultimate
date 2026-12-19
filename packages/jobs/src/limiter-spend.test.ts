// `withLimiter` spends a declared limiter from any code through the gate `job({ limiter })` uses:
// concurrency and rate hold across concurrent callers, a call and a job share one budget, a call is
// always a fresh start (a worker's re-entry never exempts it), and a refusal names the caller.

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock, isUltimateError, UltimateError } from '@ultimat3/core';
import { installJobDriver, resetJobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { resetJobs } from './job';
import { memoryLeaseStore } from './leases';
import type { JobLimiter } from './limiter';
import { limiter, resetLimiters } from './limiter';
import { withLimiterFrame } from './limiter-frame';
import { limiterGateFor, limiterLeaseKey } from './limiter-gate';
import { withLimiter } from './limiter-spend';

const clock = frozenClock('2026-12-18T00:00:00Z');

const install = () => {
  const leases = memoryLeaseStore({ clock });
  installJobDriver(memoryJobDriver({ clock, leases }));
  return leases;
};

const refusalOf = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (error) {
    if (isUltimateError(error)) return { code: error.code, meta: error.meta, cause: error.cause };
    throw error;
  }
  return undefined;
};

const held = () => {
  let release = (): void => undefined;
  const done = new Promise<string>((resolve) => {
    release = () => resolve('ran');
  });
  return { body: () => done, release: () => release() };
};

afterEach(() => {
  resetJobDriver();
  resetLimiters();
  resetJobs();
});

describe('withLimiter', () => {
  test('concurrency holds across concurrent callers, and a slot frees when a call ends', async () => {
    const leases = install();
    const vendor = limiter('vendor', { concurrency: 2 });
    const bodies = [held(), held()];
    const running = bodies.map((body) => withLimiter(vendor, body.body));
    const refusals = await Promise.all(
      [1, 2, 3].map(() => refusalOf(withLimiter(vendor, async () => 'ran'))),
    );
    for (const refusal of refusals) {
      expect(refusal).toEqual(
        expect.objectContaining({
          code: 'X_RATE_LIMITED',
          meta: expect.objectContaining({ refusal: 'concurrency', limiter: 'vendor' }),
        }),
      );
    }
    expect(await leases.held(limiterLeaseKey('vendor', 'concurrency'))).toBe(2);
    for (const body of bodies) body.release();
    expect(await Promise.all(running)).toEqual(['ran', 'ran']);
    expect(await leases.held(limiterLeaseKey('vendor', 'concurrency'))).toBe(0);
    expect(await withLimiter(vendor, () => 'again')).toBe('again');
  });

  test('the rate counts every call as a start, fleet-wide, across concurrent callers', async () => {
    install();
    const vendor = limiter('vendor', { rate: { limit: 3, windowMs: 60_000 } });
    const outcomes = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        withLimiter(vendor, async () => n).then(
          () => 'ran',
          (error: unknown) => (isUltimateError(error) ? error.code : 'other'),
        ),
      ),
    );
    expect(outcomes.filter((outcome) => outcome === 'ran')).toHaveLength(3);
    expect(outcomes.filter((outcome) => outcome === 'X_RATE_LIMITED')).toHaveLength(2);
  });

  test('a call inside a re-entered worker run still spends the rate: a call is always a start', async () => {
    install();
    const vendor = limiter('vendor', { rate: { limit: 1, windowMs: 60_000 } });
    const frame = { ttlMs: 30_000, renewIntervalMs: 10_000, schedule: undefined, reentered: true };
    expect(await withLimiterFrame(frame, () => withLimiter(vendor, () => 'first'))).toBe('first');
    const refusal = await withLimiterFrame(frame, () =>
      refusalOf(withLimiter(vendor, () => 'second')),
    );
    expect(refusal?.meta).toEqual(expect.objectContaining({ refusal: 'rate' }));
  });

  test('a call and a job spend ONE budget: the job path holds the slot a call is refused', async () => {
    install();
    const vendor = limiter('vendor', { concurrency: 1 });
    const job = held();
    const running = limiterGateFor(vendor).run('charge', 'run-1', job.body);
    expect((await refusalOf(withLimiter(vendor, () => 'ran')))?.code).toBe('X_RATE_LIMITED');
    job.release();
    expect(await running).toBe('ran');
    expect(await withLimiter(vendor, () => 'ran')).toBe('ran');
  });

  test('a refusal names the caller and says nothing ran — never a deferred job run', async () => {
    install();
    const vendor = limiter('vendor', { concurrency: 1 });
    const first = held();
    const running = withLimiter(vendor, first.body, { caller: 'checkout.charge' });
    const refusal = await refusalOf(withLimiter(vendor, () => 'x', { caller: 'checkout.charge' }));
    expect(refusal?.cause).toContain('withLimiter caller "checkout.charge"');
    expect(refusal?.cause).not.toContain('deferred');
    first.release();
    await running;
  });

  test('a throwing body releases its slot and rethrows', async () => {
    const leases = install();
    const vendor = limiter('vendor', { concurrency: 1 });
    // The body's own failure, as a vendor client throws it: input to the subject, never a verdict.
    const down = new UltimateError({
      code: 'X_DRIVER_UNAVAILABLE',
      cause: 'the vendor is down',
      fix: 'retry once the vendor answers',
    });
    const boom = await refusalOf(
      withLimiter(vendor, () => {
        throw down;
      }),
    );
    expect(boom?.code).toBe('X_DRIVER_UNAVAILABLE');
    expect(await leases.held(limiterLeaseKey('vendor', 'concurrency'))).toBe(0);
  });

  test('no driver installed is X_JOB_CONCURRENCY_UNENFORCEABLE, never a per-process budget', async () => {
    const vendor = limiter('vendor', { concurrency: 1 });
    const refusal = await refusalOf(withLimiter(vendor, () => 'ran', { caller: 'sync' }));
    expect(refusal?.code).toBe('X_JOB_CONCURRENCY_UNENFORCEABLE');
    expect(refusal?.cause).toContain('withLimiter caller "sync"');
  });

  test('a value limiter() did not build is refused before anything runs', async () => {
    install();
    const fake = { kind: 'limiter', name: 'vendor', rate: undefined, concurrency: 0 } as JobLimiter;
    let ran = false;
    const refusal = await refusalOf(
      withLimiter(fake, () => {
        ran = true;
      }),
    );
    expect(refusal?.code).toBe('X_JOB_DECLARATION_INVALID');
    expect(ran).toBe(false);
  });
});

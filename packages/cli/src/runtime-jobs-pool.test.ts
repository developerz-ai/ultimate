// The worker's start judges the pool the boot already built against the slots it now knows — every
// registered job's queue counted, which the boot's sizing (before the app loaded) could not.

import { afterEach, describe, expect, test } from 'bun:test';
import { defineConfig, installLogSink, resetInstrumentation, subscribe } from '@ultimat3/core';
import type { PoolShortfall } from '@ultimat3/db';
import { baseClient, type PostgresClient, postgresClient, setDbClient } from '@ultimat3/db';
import { job, resetJobs, t } from '@ultimat3/jobs';
import { workerConfigOf, workerOptionsFor } from './runtime-jobs';
import { recheckWorkerPool, slotsOf } from './runtime-jobs-pool';

afterEach(() => {
  setDbClient(undefined);
  resetJobs();
  resetInstrumentation();
});

const capture = () => {
  const seen: PoolShortfall[] = [];
  return { seen, warn: (shortfall: PoolShortfall) => seen.push(shortfall) };
};

describe('slotsOf', () => {
  test('per queue, summed; a table by own key, the rest at the default; capped by maxInFlight', () => {
    expect(slotsOf({ queues: ['a', 'b'], concurrency: 4 })).toBe(8);
    expect(slotsOf({ queues: ['a', 'b'], concurrency: { a: 2 } })).toBe(2 + 8);
    expect(slotsOf({ queues: ['a', 'b'], concurrency: 4, maxInFlight: 5 })).toBe(5);
    expect(slotsOf({})).toBe(8);
  });
});

describe('recheckWorkerPool', () => {
  test('slots that outgrew what the boot sized, on a pool now short, are warned', () => {
    // The boot sized `a` alone (4 + 3 = 7); the app's jobs also enqueue on `mail`.
    const { seen, warn } = capture();
    const shortfall = recheckWorkerPool({ queues: ['a', 'mail'], concurrency: 4 }, 4, 7, warn);
    expect(shortfall?.code).toBe('X_DB_POOL_BELOW_CONCURRENCY');
    expect(seen.map((s) => [s.max, s.slots])).toEqual([[7, 8]]);
    expect(seen[0]?.fix).toContain('DATABASE_POOL_MAX=11');
  });

  test('the slots the boot sized for are the boot line, never a second one', () => {
    // DATABASE_POOL_MAX=4 under 4 slots: the boot already warned (`workerPoolFor`).
    const { seen, warn } = capture();
    expect(recheckWorkerPool({ queues: ['a'], concurrency: 4 }, 4, 4, warn)).toBeUndefined();
    expect(seen).toEqual([]);
  });

  test('a pool that fits, or no pool to judge, says nothing', () => {
    const { seen, warn } = capture();
    expect(recheckWorkerPool({ queues: ['a', 'b'], concurrency: 4 }, 4, 11, warn)).toBeUndefined();
    expect(
      recheckWorkerPool({ queues: ['a'], concurrency: 40 }, 4, undefined, warn),
    ).toBeUndefined();
    expect(seen).toEqual([]);
  });
});

describe('recheckWorkerPool — a supervised child', () => {
  // `DATABASE_POOL_MAX` is the container's: set, the supervisor splits it evenly and stops sizing
  // each child (`childPools`), so the fix is the container total whose even split covers them all.
  test("the fix is the container's total, never this child's own slots + 3", () => {
    // Container `a` + `mail` at 4 each over 2 children: 2 + 2 slots per child, 7 each, 14 in all.
    const { seen, warn } = capture();
    recheckWorkerPool({ queues: ['a', 'mail'], concurrency: 4 }, 2, 5, warn, {
      index: 0,
      count: 2,
    });
    expect(seen.map((s) => [s.max, s.slots])).toEqual([[5, 4]]);
    expect(seen[0]?.fix).toStartWith('export DATABASE_POOL_MAX=14');
  });

  test('an uneven split asks for what the even split needs, more than the children summed', () => {
    // { a: 3, b: 3 } over 2: child 0 runs 2 + 2 (needs 7), child 1 runs 1 + 1 (needs 5). Their sum,
    // 12, splits 6 + 6 and leaves child 0 short; 13 splits 7 + 6.
    const { seen, warn } = capture();
    const table = { queues: ['a', 'b'], concurrency: { a: 3, b: 3 } };
    recheckWorkerPool(table, 2, 5, warn, { index: 0, count: 2 });
    expect(seen[0]?.fix).toStartWith('export DATABASE_POOL_MAX=13');
  });
});

describe('workerOptionsFor — the start re-check', () => {
  // Lazy: no socket opens, the profile is all the start reads.
  const booted = (max: number) =>
    setDbClient(
      postgresClient({ url: 'postgres://pool.invalid/app', role: 'worker', profile: { max } }),
    );
  const mailJob = () =>
    job({
      name: 'recheck-mail',
      queue: 'mail',
      input: t.object({}),
      tenant: 'none' as const,
      idempotencyKey: () => 'recheck-mail',
      retry: { attempts: 1 },
      run: () => Promise.resolve(),
    });
  const codes = (fn: () => void): unknown[] => {
    const seen: unknown[] = [];
    subscribe('log.record', (event) => seen.push(event.payload.fields?.['code']));
    const release = installLogSink(() => undefined);
    try {
      fn();
    } finally {
      release();
    }
    return seen;
  };
  const config = defineConfig({ name: 'recheck', jobs: { queues: ['a'], concurrency: 5 } });

  test('a job registered after the boot is counted at start: a pool the operator set is warned', () => {
    // Read at boot: `a` alone, 5 slots. The operator's 8 is kept; the app then registers `mail`: 10.
    const worker = workerConfigOf(config, { ROLE: 'worker', DATABASE_POOL_MAX: '8' });
    expect(worker.sizedSlots).toBe(5);
    booted(8);
    mailJob();
    expect(codes(() => workerOptionsFor(worker))).toEqual(['X_DB_POOL_BELOW_CONCURRENCY']);
  });

  test("a supervised child's start names the container's total", () => {
    // `a` and `mail` at 5 over 2 children: child 0 runs 3 + 3 (needs 9), child 1 runs 2 + 2 (needs
    // 7). The supervisor sized child 0 for `a` alone (3 + 3). 17 splits 9 + 8; 9 would split 5 + 4.
    const worker = workerConfigOf(config, { ROLE: 'worker', ULTIMATE_CHILD: '0/2' });
    expect(worker.sizedSlots).toBe(3);
    booted(6);
    mailJob();
    const fixes: unknown[] = [];
    subscribe('log.record', (event) => fixes.push(event.payload.fields?.['fix']));
    const release = installLogSink(() => undefined);
    try {
      workerOptionsFor(worker);
    } finally {
      release();
    }
    expect(String(fixes[0])).toStartWith('export DATABASE_POOL_MAX=17');
  });

  test('a pool the framework sized grows at start: queues [default] + a mail job, 11 → 19', () => {
    const defaults = defineConfig({ name: 'grow', jobs: { queues: ['default'] } });
    const worker = workerConfigOf(defaults, { ROLE: 'worker' });
    expect(worker.sizedSlots).toBe(8);
    booted(11);
    mailJob();
    expect(codes(() => workerOptionsFor(worker))).toEqual([]);
    expect((baseClient() as PostgresClient).profile.max).toBe(19);
  });

  test("a supervised child's pool is the supervisor's number: warned, never grown", () => {
    const worker = workerConfigOf(config, { ROLE: 'worker', ULTIMATE_CHILD: '0/2' });
    booted(6);
    mailJob();
    expect(codes(() => workerOptionsFor(worker))).toEqual(['X_DB_POOL_BELOW_CONCURRENCY']);
    expect((baseClient() as PostgresClient).profile.max).toBe(6);
  });

  test('x dev — every role on one pool — is never judged as a worker', () => {
    const worker = workerConfigOf(config, {});
    expect(worker.sizedSlots).toBeUndefined();
    booted(8);
    mailJob();
    expect(codes(() => workerOptionsFor(worker))).toEqual([]);
  });
});

// The boot's pool for a worker: its job slots read off `jobs.*` (and `WORKER_QUEUES`, and a
// supervised child's share), plus the reserve — the production shape was concurrency 4, pool 4.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AppConfigInput } from '@ultimat3/core';
import { defineConfig, installLogSink, resetInstrumentation, subscribe } from '@ultimat3/core';
import { job, resetJobs, t } from '@ultimat3/jobs';
import { bootPoolProfile, workerSlots } from './runtime-queue-pool';

beforeEach(() => resetJobs());
afterEach(() => {
  resetInstrumentation();
  resetJobs();
});

const config = (jobs: AppConfigInput['jobs']) => defineConfig({ name: 'pool-probe', jobs });
const WORKER = { ROLE: 'worker' } as const;

/** The `log.record` messages `fn` wrote, the process sink silenced. */
function warnings(fn: () => void): readonly string[] {
  const seen: string[] = [];
  subscribe('log.record', (event) => {
    if (event.payload.level === 'warn') seen.push(String(event.payload.fields?.['code']));
  });
  const release = installLogSink(() => undefined);
  try {
    fn();
  } finally {
    release();
  }
  return seen;
}

describe('workerSlots', () => {
  test('no config is one queue at the default 8', () => {
    expect(workerSlots(undefined, {})).toBe(8);
  });

  test('a number is per queue, summed over the served queues', () => {
    expect(workerSlots(config({ queues: ['a', 'b'], concurrency: 4 }), {})).toBe(8);
  });

  test('a table names its queues; one it leaves out runs at the default', () => {
    const table = config({ queues: ['a', 'b'], concurrency: { a: 2 } });
    expect(workerSlots(table, {})).toBe(2 + 8);
  });

  test("a registered job's queue is served, so its slots are counted", () => {
    job({
      name: 'pool-probe-mail',
      queue: 'mail',
      input: t.object({}),
      tenant: 'none' as const,
      idempotencyKey: () => 'pool-probe-mail',
      retry: { attempts: 1 },
      run: () => Promise.resolve(),
    });
    expect(workerSlots(config({ queues: ['a'], concurrency: 4 }), {})).toBe(8);
  });

  test('WORKER_QUEUES serves exactly what it names', () => {
    const table = config({ queues: ['a', 'b'], concurrency: { a: 2, b: 5 } });
    expect(workerSlots(table, { WORKER_QUEUES: 'b' })).toBe(5);
  });

  test('maxInFlight caps the sum', () => {
    expect(workerSlots(config({ queues: ['a', 'b'], concurrency: 4, maxInFlight: 5 }), {})).toBe(5);
  });

  test('a supervised child counts its own share, not the container total', () => {
    const four = config({ queues: ['a'], concurrency: 4 });
    expect(workerSlots(four, { ULTIMATE_CHILD: '0/2' })).toBe(2);
  });
});

describe('bootPoolProfile', () => {
  test('a worker with no DATABASE_POOL_MAX gets its slots + 3, not the profile default', () => {
    const four = config({ concurrency: 4 });
    expect(bootPoolProfile({ ...WORKER }, four)).toEqual({ max: 7 });
  });

  test('the production shape — concurrency 4, DATABASE_POOL_MAX=4 — keeps 4 and warns once', () => {
    const four = config({ concurrency: 4 });
    const codes = warnings(() => {
      expect(bootPoolProfile({ ...WORKER, DATABASE_POOL_MAX: '4' }, four)).toEqual({ max: 4 });
    });
    expect(codes).toEqual(['X_DB_POOL_BELOW_CONCURRENCY']);
  });

  test("a supervised child short at boot is told the container's total, not its own need", () => {
    // 4 per container over 2 children: 2 slots each, 5 each, 10 in all. The child's share is 3.
    const fixes: unknown[] = [];
    subscribe('log.record', (event) => fixes.push(event.payload.fields?.['fix']));
    const release = installLogSink(() => undefined);
    try {
      const env = { ...WORKER, ULTIMATE_CHILD: '0/2', DATABASE_POOL_MAX: '3' };
      expect(bootPoolProfile(env, config({ queues: ['a'], concurrency: 4 }))).toEqual({ max: 3 });
    } finally {
      release();
    }
    expect(String(fixes[0])).toStartWith('export DATABASE_POOL_MAX=10');
  });

  test('every other role is DATABASE_POOL_MAX or its profile, and never warns', () => {
    const four = config({ concurrency: 4 });
    const codes = warnings(() => {
      expect(bootPoolProfile({ ROLE: 'web' }, four)).toEqual({});
      expect(bootPoolProfile({ ROLE: 'web', DATABASE_POOL_MAX: '2' }, four)).toEqual({ max: 2 });
    });
    expect(codes).toEqual([]);
  });
});

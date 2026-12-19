// A worker's pool sized from the job slots it serves: derived when `DATABASE_POOL_MAX` is unset,
// the operator's number when set, and one coded warning when that number leaves no reserve.

import { afterEach, describe, expect, test } from 'bun:test';
import { installLogSink, resetInstrumentation, subscribe } from '@ultimat3/core';
import { poolAcquireTimeout } from './errors';
import type { PoolShortfall } from './pool-worker';
import {
  notePoolShortfall,
  POOL_BELOW_CONCURRENCY,
  poolBelowConcurrency,
  workerPoolFor,
  workerPoolMax,
} from './pool-worker';

afterEach(() => resetInstrumentation());

/** The warnings `workerPoolFor` would have logged, captured instead. */
const capture = (): {
  readonly seen: PoolShortfall[];
  readonly warn: (w: PoolShortfall) => void;
} => {
  const seen: PoolShortfall[] = [];
  return { seen, warn: (warning) => seen.push(warning) };
};

describe('workerPoolMax', () => {
  test('is the slots plus the reserve', () => {
    expect(workerPoolMax(4)).toBe(7);
    expect(workerPoolMax(0)).toBe(3);
  });

  test('refuses a slot count that is not a whole number', () => {
    expect(() => workerPoolMax(Number.NaN)).toThrow('X_INVARIANT');
    expect(() => workerPoolMax(-1)).toThrow('X_INVARIANT');
  });
});

describe('workerPoolFor', () => {
  test('derives the pool from the slots when DATABASE_POOL_MAX is unset, and warns nothing', () => {
    const { seen, warn } = capture();
    expect(workerPoolFor({ slots: 4, env: {}, warn })).toEqual({ max: 7 });
    expect(seen).toEqual([]);
  });

  test("the operator's number wins, and a sufficient one warns nothing", () => {
    const { seen, warn } = capture();
    expect(workerPoolFor({ slots: 4, env: { DATABASE_POOL_MAX: '20' }, warn })).toEqual({
      max: 20,
    });
    expect(workerPoolFor({ slots: 4, env: { DATABASE_POOL_MAX: '7' }, warn })).toEqual({ max: 7 });
    expect(seen).toEqual([]);
  });

  test('a number below slots + reserve is kept, and warned once with the size that fits', () => {
    // The production shape: concurrency 4, DATABASE_POOL_MAX=4.
    const { seen, warn } = capture();
    expect(workerPoolFor({ slots: 4, env: { DATABASE_POOL_MAX: '4' }, warn })).toEqual({ max: 4 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.code).toBe('X_DB_POOL_BELOW_CONCURRENCY');
    expect(seen[0]?.fix).toContain('DATABASE_POOL_MAX=7');
    expect(seen[0]?.cause).toContain('4 job slot(s)');
  });

  test('uncaptured, the warning is one process-logger line, never a throw', () => {
    const lines: { message: string; fields: unknown }[] = [];
    subscribe('log.record', (event) => lines.push(event.payload));
    const release = installLogSink(() => undefined);
    try {
      expect(workerPoolFor({ slots: 8, env: { DATABASE_POOL_MAX: '8' } })).toEqual({ max: 8 });
    } finally {
      release();
    }
    expect(lines.map((line) => line.message)).toEqual([POOL_BELOW_CONCURRENCY]);
    expect(lines[0]?.fields).toMatchObject({
      code: 'X_DB_POOL_BELOW_CONCURRENCY',
      max: 8,
      slots: 8,
    });
  });

  test('an unparseable number still refuses, before any sizing', () => {
    expect(() => workerPoolFor({ slots: 4, env: { DATABASE_POOL_MAX: 'lots' } })).toThrow(
      'X_ENV_MISSING',
    );
  });
});

describe('poolBelowConcurrency', () => {
  test('silent at exactly slots + reserve, coded one below', () => {
    expect(poolBelowConcurrency(11, 8)).toBeUndefined();
    expect(poolBelowConcurrency(10, 8)?.code).toBe('X_DB_POOL_BELOW_CONCURRENCY');
  });

  test('offers capping jobs.maxInFlight only when a slot would be left', () => {
    // `jobs.concurrency` is per queue: at 3 over two queues it still runs six. The cap is the total.
    expect(poolBelowConcurrency(6, 8)?.fix).toContain('jobs.maxInFlight: 3');
    expect(poolBelowConcurrency(6, 8)?.fix).not.toContain('jobs.concurrency:');
    expect(poolBelowConcurrency(3, 8)?.fix).not.toContain('jobs.maxInFlight');
  });
});

describe('X_DB_POOL_EXHAUSTED', () => {
  test("its fix names the worker's floor, not only the fleet's ceiling", () => {
    // The production burst was a worker at concurrency 4 with DATABASE_POOL_MAX=4, well under
    // max_connections: the fix that said only "lower it" pointed the wrong way.
    const fix = poolAcquireTimeout(10_000, 4).fix;
    expect(fix).toContain('max_connections / replicas');
    expect(fix).toContain('jobs.concurrency + 3');
  });
});

describe('notePoolShortfall', () => {
  // No process memo: a second boot in one process (a re-run, a restart) is told again, never
  // silenced by the first. `bun test --rerun-each` is the second boot that caught it.
  test('logs every shortfall it is asked about, and nothing for a pool that fits', () => {
    const lines: unknown[] = [];
    subscribe('log.record', (event) => lines.push(event.payload.fields?.['slots']));
    const release = installLogSink(() => undefined);
    try {
      expect(notePoolShortfall(5, 6)?.code).toBe('X_DB_POOL_BELOW_CONCURRENCY');
      expect(notePoolShortfall(5, 6)?.code).toBe('X_DB_POOL_BELOW_CONCURRENCY');
      notePoolShortfall(5, 7);
      expect(notePoolShortfall(9, 6)).toBeUndefined();
    } finally {
      release();
    }
    expect(lines).toEqual([6, 6, 7]);
  });
});

describe('a supervised child', () => {
  // `DATABASE_POOL_MAX` is the CONTAINER's: set, the supervisor splits it evenly across its children
  // and stops sizing each one, so the fix names the container figure, never this child's own need.
  const child = { processes: 2, max: 14 } as const;

  test("its fix names the container's total, not the child's own need", () => {
    const shortfall = poolBelowConcurrency(5, 4, child);
    expect(shortfall?.fix).toStartWith('export DATABASE_POOL_MAX=14');
    expect(shortfall?.fix).not.toContain('DATABASE_POOL_MAX=7');
    expect(shortfall?.cause).toContain('2 processes');
  });

  test('never offers jobs.concurrency at the child share: the setting is per container', () => {
    expect(poolBelowConcurrency(5, 4, child)?.fix).not.toContain('jobs.concurrency');
  });

  test('the boot carries the container figure through workerPoolFor', () => {
    const { seen, warn } = capture();
    workerPoolFor({ slots: 4, env: { DATABASE_POOL_MAX: '5' }, warn, container: child });
    expect(seen[0]?.fix).toStartWith('export DATABASE_POOL_MAX=14');
  });

  test('a pool that fits says nothing, child or not', () => {
    expect(poolBelowConcurrency(7, 4, child)).toBeUndefined();
  });
});

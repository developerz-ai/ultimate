// The container's pool the supervisor splits: a worker container's is its job slots plus the
// reserve for EACH process, since every child announces, heartbeats and claims the outbox itself.

import { beforeEach, describe, expect, test } from 'bun:test';
import { defineConfig } from '@ultimat3/core';
import { resetJobs } from '@ultimat3/jobs';
import type { ServeOptions } from './serve-types';
import { childPools, containerPool, heldPool } from './supervise-pool';

// A served queue is also every registered job's: none may leak in from a file run before this one.
beforeEach(() => resetJobs());

const options = (env: ServeOptions['env'] = {}): ServeOptions => ({ root: '/nowhere', env });
const four = defineConfig({ name: 'pool-probe', jobs: { queues: ['default'], concurrency: 4 } });

describe('containerPool', () => {
  test('a worker container is its slots + 3 per process', () => {
    expect(containerPool(options(), 'worker', { config: four, processes: 2 })).toBe(4 + 3 * 2);
    expect(containerPool(options(), 'worker', { config: four, processes: 1 })).toBe(4 + 3);
  });

  test("the container's own slots, never one child's share", () => {
    const child = options({ ULTIMATE_CHILD: '0/2' });
    expect(containerPool(child, 'worker', { config: four, processes: 2 })).toBe(4 + 3 * 2);
  });

  test('DATABASE_POOL_MAX wins, sized or not', () => {
    const capped = options({ DATABASE_POOL_MAX: '5' });
    expect(containerPool(capped, 'worker', { config: four, processes: 2 })).toBe(5);
    expect(containerPool(capped, 'web')).toBe(5);
  });

  test('unsized, and every other role, is the profile', () => {
    expect(containerPool(options(), 'worker')).toBe(8 + 3);
    expect(containerPool(options(), 'web', { config: four, processes: 2 })).toBe(20);
  });
});

describe('childPools', () => {
  test("each child is its own slots + 3: an uneven table's children are not an even split", () => {
    const uneven = defineConfig({
      name: 'pool-probe',
      jobs: { queues: ['a', 'b'], concurrency: { a: 1, b: 1 } },
    });
    // 2 slots over 2 children: child 0 runs both queues' one slot, child 1 runs none.
    expect(childPools(options(), 'worker', uneven, 2)).toEqual([2 + 3, 0 + 3]);
    expect(childPools(options(), 'worker', four, 2)).toEqual([2 + 3, 2 + 3]);
  });

  test("DATABASE_POOL_MAX, or any other role, keeps the supervisor's even share", () => {
    expect(childPools(options({ DATABASE_POOL_MAX: '9' }), 'worker', four, 2)).toBeUndefined();
    expect(childPools(options(), 'web', four, 2)).toBeUndefined();
  });
});

describe('heldPool', () => {
  test("a sized worker container holds its children's pools, summed", () => {
    expect(heldPool(options(), 'worker', four, 2)).toBe(4 + 3 * 2);
    expect(heldPool(options(), 'worker', undefined, 2)).toBe(8 + 3 * 2);
  });

  test('DATABASE_POOL_MAX and every other role hold the container pool', () => {
    expect(heldPool(options({ DATABASE_POOL_MAX: '9' }), 'worker', four, 2)).toBe(9);
    expect(heldPool(options(), 'web', four, 2)).toBe(20);
  });
});

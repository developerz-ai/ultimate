// The per-role pool table, read by a role that arrives untyped from a JS caller, and the worker's
// default sized from the job slots it serves rather than set beside them.

import { describe, expect, test } from 'bun:test';
import type { Role } from '@ultimat3/core';
import { JOBS_CONCURRENCY_DEFAULT } from '@ultimat3/core';
import { POOL_PROFILES, poolProfileFor, WORKER_POOL_RESERVE } from './pool-profile';

describe('poolProfileFor', () => {
  test('answers each role its own profile', () => {
    expect(poolProfileFor('worker')).toBe(POOL_PROFILES.worker);
  });

  test('refuses a prototype member rather than answering the Object function as a pool', () => {
    // `POOL_PROFILES['constructor']` is `Object` — a "profile" with no `max`, which a pool would
    // open with no ceiling at all.
    for (const role of ['constructor', 'toString', '__proto__']) {
      expect(() => poolProfileFor(role as Role)).toThrow('X_ROLE_INVALID');
    }
  });
});

describe('the worker default', () => {
  test('is the default job slots plus the reserve the worker itself queries on', () => {
    // Set independently until 32.x, both at 8: every slot busy left the announce, heartbeat and
    // outbox claim waiting on a full pool, and the registry logged `announce-failed`.
    expect(WORKER_POOL_RESERVE).toBe(3);
    expect(POOL_PROFILES.worker.max).toBe(JOBS_CONCURRENCY_DEFAULT + WORKER_POOL_RESERVE);
  });
});

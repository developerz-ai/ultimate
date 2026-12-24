// A start that lost a RACE is not a start that found the budget spent. Two workers reach for the
// lowest free slot, one gets it, and the loser's answer is the same `undefined` a full table gives.
// It was read as "spent" after one retry, and dated from the oldest stamp: with 2 of 100 daily
// starts used, a run was put off for 24 hours.

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock, isUltimateError, type UltimateError } from '@ultimat3/core';
import { useFakeTime } from './fake-time-fixture';
import { type LeaseStore, memoryLeaseStore } from './leases';
import { limiter, resetLimiters } from './limiter';
import { LIMITER_CONCURRENCY_RETRY_SECONDS, limiterGate, limiterLeaseKey } from './limiter-gate';
import { GRANT_TRIES } from './limiter-grant';

const DAY = 86_400_000;
const clock = frozenClock('2026-12-23T00:00:00Z');

// The pauses between two tries of a contended grant are timers: moved, never waited for.
const time = useFakeTime();

afterEach(() => resetLimiters());

/** A store where another worker wins the slot this one reached for, the first `races` times. */
const contended = (races: number) => {
  const inner = memoryLeaseStore({ clock });
  let asked = 0;
  const store: LeaseStore = {
    ...inner,
    acquire: async (key, limit, ttlMs, holder) => {
      asked += 1;
      if (asked > races) return inner.acquire(key, limit, ttlMs, holder);
      const at = clock.now().getTime();
      await inner.acquire(key, limit, ttlMs, `${at + ttlMs}|peer-${asked}|x`);
      return undefined;
    },
  };
  return { store, inner, asked: () => asked };
};

const refusalOf = async (run: Promise<unknown>): Promise<UltimateError> => {
  try {
    await run;
  } catch (error) {
    if (isUltimateError(error)) return error;
    throw error;
  }
  return expect.unreachable('the run was admitted');
};

const gateOver = (
  store: LeaseStore,
  numbers: { rate?: { limit: number; windowMs: number }; concurrency?: number },
) => limiterGate(limiter('vendor', numbers), { leases: () => ({ store, driver: 'pg' }), clock });

describe('a grant lost to contention', () => {
  test('is asked for again while the budget has starts left, however many races it loses', async () => {
    const { store, inner } = contended(9);
    const gate = gateOver(store, { rate: { limit: 100, windowMs: DAY } });
    expect(await time.settles(gate.run('charge', 'run-b', async () => 'ran'))).toBe('ran');
    // Nine peers and this run: every start that ran is counted, and nothing else is.
    expect(await inner.held(limiterLeaseKey('vendor', 'rate'))).toBe(10);
  });

  test('still contended at the bound, it is put off a second, never the window, and says why', async () => {
    const { store, asked } = contended(Number.POSITIVE_INFINITY);
    for (const member of ['rate', 'concurrency'] as const) {
      resetLimiters();
      const before = asked();
      const gate = gateOver(
        store,
        member === 'rate' ? { rate: { limit: 500, windowMs: DAY } } : { concurrency: 500 },
      );
      const refusal = await refusalOf(time.settles(gate.run('charge', 'run-b', async () => 'ran')));
      expect(refusal.code).toBe('X_RATE_LIMITED');
      expect(refusal.meta).toMatchObject({
        refusal: member,
        retryAfterSeconds: LIMITER_CONCURRENCY_RETRY_SECONDS,
      });
      // Neither sentence is true of a budget with room in it, and raising it would not help.
      expect(refusal.cause).toContain('has room left');
      expect(refusal.cause).not.toContain('has spent its rate');
      expect(refusal.cause).not.toContain('already holds its concurrency');
      expect(refusal.fix).not.toContain('limiter(');
      expect(asked() - before).toBe(GRANT_TRIES);
    }
  });

  test('a budget the race itself used up is spent: dated from its oldest start', async () => {
    const { store, asked } = contended(3);
    const gate = gateOver(store, { rate: { limit: 3, windowMs: DAY } });
    const refusal = await refusalOf(time.settles(gate.run('charge', 'run-b', async () => 'ran')));
    expect(refusal.cause).toContain('has spent its rate');
    expect(refusal.meta).toMatchObject({ retryAfterSeconds: DAY / 1_000 });
    expect(asked()).toBe(3);
  });
});

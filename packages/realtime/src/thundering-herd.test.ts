import { describe, expect, spyOn, test } from 'bun:test';
import { frozenClock, UltimateError } from '@ultimat3/core';
import {
  AcceptBudget,
  defaultBackoff,
  drainPlan,
  policyDelay,
  timeoutScheduler,
} from './thundering-herd';

describe('thundering herd', () => {
  test('jittered backoff produces a spread of delays, not one value', () => {
    const samples = Array.from({ length: 200 }, () => policyDelay(defaultBackoff, 4));
    const factor =
      defaultBackoff.factor ?? expect.unreachable('defaultBackoff declares its factor');
    const ceiling = Math.min(defaultBackoff.max, defaultBackoff.base * factor ** 3);

    expect(new Set(samples).size).toBeGreaterThan(50);
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...samples)).toBeLessThanOrEqual(ceiling);
    // Full jitter must actually reach both halves of the window, or it is not decorrelating.
    expect(samples.some((delay) => delay < ceiling / 2)).toBe(true);
    expect(samples.some((delay) => delay > ceiling / 2)).toBe(true);
  });

  test('backoff is capped and monotonic in the attempt number', () => {
    const none = { ...defaultBackoff, jitter: 'none' as const };
    expect(policyDelay(none, 1)).toBe(500);
    expect(policyDelay(none, 2)).toBe(1_000);
    expect(policyDelay(none, 99)).toBe(none.max);
  });

  // Core's counting, not a second one: the wait after the FIRST failure is attempt 1 and is the
  // base. The 0-based copy this replaced answered 1_000 here, doubling every delay by one step.
  test('attempt is 1-based, the same count as core backoffDelay', () => {
    const none = { ...defaultBackoff, jitter: 'none' as const };
    expect([1, 2, 3, 4].map((attempt) => policyDelay(none, attempt))).toEqual([
      500, 1_000, 2_000, 4_000,
    ]);
    expect(policyDelay(none, 0)).toBe(500);
    expect(policyDelay({ ...defaultBackoff, jitter: 'full' }, 3, () => 0.25)).toBe(500);
  });

  test('the package barrel no longer exports a second backoffDelay', async () => {
    const barrel: Record<string, unknown> = await import('./index');
    expect(Object.hasOwn(barrel, 'backoffDelay')).toBe(false);
  });

  // 31.0.0: the policy is core's `RetryPolicy` fields, so its `curve` is read too — `BackoffPolicy`
  // had no curve and `policyDelay` pinned `exponential` whatever a caller meant.
  test("the curve is the policy's own, core-named, not a pinned exponential", () => {
    const none = { ...defaultBackoff, jitter: 'none' as const };
    expect(defaultBackoff).toEqual({ base: 500, max: 30_000, factor: 2, jitter: 'full' });
    expect([1, 2, 3].map((attempt) => policyDelay({ ...none, curve: 'linear' }, attempt))).toEqual([
      500, 1_000, 1_500,
    ]);
    expect(policyDelay({ ...none, curve: 'fixed' }, 9)).toBe(500);
  });

  test('a drain assigns every socket its own slot instead of one shared delay', () => {
    const ids = Array.from({ length: 20 }, (_, index) => `s${index}`);
    const plan = drainPlan(ids, { spreadMs: 10_000, rng: () => 0.5 });

    expect(plan).toHaveLength(20);
    expect(new Set(plan.map((entry) => entry.afterMs)).size).toBe(20);
    for (const entry of plan) {
      expect(entry.afterMs).toBeGreaterThanOrEqual(0);
      expect(entry.afterMs).toBeLessThanOrEqual(10_000);
    }
    // Slot i is strictly later than slot i-1: the herd is spread, not reshuffled.
    const delays = plan.map((entry) => entry.afterMs);
    expect([...delays].sort((a, b) => a - b)).toEqual(delays);
  });

  test('the accept budget sheds load and hands back a retry delay', () => {
    const clock = frozenClock(0);
    const budget = new AcceptBudget({ perSecond: 10, burst: 2, clock });

    expect(budget.tryAccept()).toBe(true);
    expect(budget.tryAccept()).toBe(true);
    expect(budget.tryAccept()).toBe(false);

    clock.advance(1_000);
    expect(budget.tryAccept()).toBe(true);
    expect(budget.retryAfterMs(() => 0)).toBe(100);
  });

  // A reservation taken before `authenticate` and handed back when no socket is taken: the herd
  // stays bounded at `burst` in flight, and a dial with no credential costs nobody a token.
  test('refund hands a reserved token back, never past the burst', () => {
    const budget = new AcceptBudget({ perSecond: 10, burst: 2, clock: frozenClock(0) });
    expect(budget.tryAccept()).toBe(true);
    expect(budget.tryAccept()).toBe(true);
    budget.refund();
    expect(budget.tokens).toBe(1);
    budget.refund();
    budget.refund();
    expect(budget.tokens).toBe(2);
  });
});

/**
 * The production scheduler. Ordering, never duration: both assertions are settled by a second
 * timer queued AFTER the one under test, so a slow machine cannot change the answer — a `setTimeout`
 * queued first with an equal-or-earlier deadline runs first.
 */
describe('timeoutScheduler', () => {
  const nextTick = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

  test('runs the callback it was given', async () => {
    let fired = 0;
    timeoutScheduler(() => {
      fired += 1;
    }, 0);
    await nextTick();
    expect(fired).toBe(1);
  });

  test('the canceller it returns stops the callback from ever running', async () => {
    let fired = 0;
    const cancel = timeoutScheduler(() => {
      fired += 1;
    }, 0);
    cancel();
    await nextTick();
    expect(fired).toBe(0);
    // Cancelling twice is not a second failure — a reconnect races its own teardown.
    cancel();
    await nextTick();
    expect(fired).toBe(0);
  });

  test('cancelling one scheduled callback leaves the others alone', async () => {
    const fired: string[] = [];
    timeoutScheduler(() => fired.push('a'), 0);
    const cancelB = timeoutScheduler(() => fired.push('b'), 0);
    timeoutScheduler(() => fired.push('c'), 0);
    cancelB();
    await nextTick();
    expect(fired).toEqual(['a', 'c']);
  });

  /**
   * The bound is load-bearing: past a signed 32-bit ms count `setTimeout` arms ~1 ms, so a remote
   * `reconnect.afterMs` of Infinity or 2^31 would otherwise redial the instant it arrived. Capture
   * the delay instead of sleeping, and release the timer we arm so it cannot fire after the test.
   */
  test('supported delays reach setTimeout unchanged, and out-of-range delays are clamped', () => {
    const realSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      delays.push(ms);
      return realSetTimeout(fn, 0);
    }) as typeof setTimeout;
    const MAX_TIMER_MS = 2_147_483_647;
    try {
      const cancel = [
        timeoutScheduler(() => {}, 4_000),
        timeoutScheduler(() => {}, MAX_TIMER_MS),
        timeoutScheduler(() => {}, MAX_TIMER_MS + 1),
        timeoutScheduler(() => {}, Number.POSITIVE_INFINITY),
        // Non-finite delays use the upper bound, while finite negative delays clamp to zero.
        timeoutScheduler(() => {}, Number.NaN),
        timeoutScheduler(() => {}, Number.NEGATIVE_INFINITY),
        timeoutScheduler(() => {}, -1),
      ];
      for (const stop of cancel) stop();
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(delays).toEqual([
      4_000,
      MAX_TIMER_MS,
      MAX_TIMER_MS,
      MAX_TIMER_MS,
      MAX_TIMER_MS,
      MAX_TIMER_MS,
      0,
    ]);
  });

  test('the canceller still clears a clamped timer', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const clear = spyOn(globalThis, 'clearTimeout');
    let handle: ReturnType<typeof setTimeout> | undefined;
    globalThis.setTimeout = ((fn: () => void) => {
      // Arm the real timer at 0 only so a leak surfaces immediately, then cancel it below.
      handle = realSetTimeout(fn, 0);
      return handle;
    }) as typeof setTimeout;
    let fired = 0;
    try {
      const cancel = timeoutScheduler(() => {
        fired += 1;
      }, Number.POSITIVE_INFINITY);
      expect(handle).toBeDefined();
      expect(clear).not.toHaveBeenCalled();
      cancel();
      expect(clear).toHaveBeenCalledTimes(1);
      expect(clear).toHaveBeenCalledWith(handle);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      clear.mockRestore();
      if (handle !== undefined) clearTimeout(handle);
    }
    await nextTick();
    expect(fired).toBe(0);
  });
});

describe('a budget built on a number that is not a number', () => {
  /** Every shape `Number(...)` / `parseInt` / JSON hands a config reader that no `??` can catch. */
  const NOT_A_RATE = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

  test('a non-finite perSecond is refused, because the bucket would admit EVERY accept', () => {
    // MEASURED before the guard: `Math.max(1, NaN)` is `NaN`, so `#tokens` is `NaN`; `tryAccept`
    // asks `this.#tokens < 1` and `NaN < 1` is FALSE, so it never refuses. The shed that exists
    // for a reconnect herd let the whole herd through, and `retryAfterMs()` answered `NaN` —
    // which `JSON.stringify` writes as `null` in the `reconnect` frame. Both call sites are the
    // ones that matter: the node's accept path and `SyncSocket`'s per-socket frame flood budget.
    for (const perSecond of NOT_A_RATE) {
      expect(() => new AcceptBudget({ perSecond })).toThrow(UltimateError);
    }
  });

  test('a non-finite burst is refused too — it is the bucket depth, not a hint', () => {
    for (const burst of NOT_A_RATE) {
      expect(() => new AcceptBudget({ perSecond: 10, burst })).toThrow(UltimateError);
    }
  });

  test('the refusal names the option and the call, so it is one edit', () => {
    let thrown: unknown;
    try {
      new AcceptBudget({ perSecond: Number.NaN });
    } catch (error: unknown) {
      thrown = error;
    }
    const rendered = thrown instanceof UltimateError ? `${thrown.cause} ${thrown.fix}` : '';
    expect(rendered).toContain('perSecond');
    expect(rendered).toContain('AcceptBudget');
  });

  test('a finite budget still sheds — the guard refuses numbers, not budgets', () => {
    // Non-vacuity: a constructor that threw on everything would satisfy every assertion above.
    const clock = frozenClock();
    const budget = new AcceptBudget({ perSecond: 1, burst: 2, clock });
    expect(budget.tryAccept()).toBe(true);
    expect(budget.tryAccept()).toBe(true);
    expect(budget.tryAccept()).toBe(false);
    expect(budget.retryAfterMs(() => 0)).toBe(1000);
  });
});

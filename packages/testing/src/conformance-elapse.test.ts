// Time passing for a conformance check: bounded by real time whatever the subject does, a read that
// hangs told as one, and the process's clock put back.

import { describe, expect, test } from 'bun:test';
import { withPassingTime } from './conformance-elapse';
import {
  captureDeterminism,
  isDeterminismInstalled,
  realPerformanceNow,
  restoreCapturedDeterminism,
  restoreDeterminism,
} from './determinism';
import { failureOf } from './failure-of';
import { testName } from './test-types';

/** Milliseconds past the `ms` asked for that a subject gets here; the suites give it seconds. */
const GRACE = 30;

describe(testName('unit', 'time passing for a conformance check'), () => {
  test('a read that never answers fails the check and says so, inside the bound', async () => {
    const failure = await failureOf(
      withPassingTime(({ pass }) => pass(10, () => new Promise<boolean>(() => {})), GRACE),
    );
    expect(failure.message).toContain('did not answer a read within 40ms');
  });

  test('a subject that never gets there ends the wait: the assertion after it speaks', async () => {
    let reads = 0;
    const alone = await withPassingTime(
      ({ pass }) =>
        pass(10, async () => {
          reads += 1;
          return false;
        }),
      GRACE,
    );
    expect(alone).toBe(false);
    expect(reads).toBeGreaterThan(0);
  });

  test('says whether this process’s clock alone did it, and puts that clock back', async () => {
    const before = Date.now();
    const alone = await withPassingTime(({ pass }) =>
      pass(3_600_000, async () => Date.now() - before >= 3_600_000),
    );
    expect(alone).toBe(true);
    expect(Date.now()).toBe(before);
  });

  test('a ttl that ran out for real is no work of this clock, however it was counted', async () => {
    // Given 20 ms before the wait began and out a little early by its server: the wait alone says 10.
    const ttlMs = 30;
    const alone = await withPassingTime(async ({ pass }) => {
      const given = realPerformanceNow();
      while (realPerformanceNow() - given < 20) await new Promise((next) => setImmediate(next));
      return pass(ttlMs, async () => realPerformanceNow() - given >= ttlMs - 1);
    });
    expect(alone).toBe(false);
  });

  test('two at once share the clock, and the last one to end puts it back', async () => {
    const outer = captureDeterminism();
    restoreDeterminism();
    try {
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      const one = withPassingTime(() => first.promise);
      const two = withPassingTime(async ({ skip }) => {
        const at = Date.now();
        await second.promise;
        skip(60_000);
        return Date.now() - at;
      });
      first.resolve();
      await one;
      expect(isDeterminismInstalled()).toBe(true);
      second.resolve();
      expect(await two).toBe(60_000);
      expect(isDeterminismInstalled()).toBe(false);
    } finally {
      restoreCapturedDeterminism(outer);
    }
  });

  test('stops a clock nobody froze, for the check alone', async () => {
    const outer = captureDeterminism();
    restoreDeterminism();
    try {
      const { random } = Math;
      await withPassingTime(async ({ skip }) => {
        const at = Date.now();
        skip(60_000);
        expect(Date.now() - at).toBe(60_000);
        // A bus names its inboxes off it: seeded alike, two checks on one server would meet.
        expect(Math.random).toBe(random);
      });
      expect(isDeterminismInstalled()).toBe(false);
    } finally {
      restoreCapturedDeterminism(outer);
    }
  });
});

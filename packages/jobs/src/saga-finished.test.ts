// A compensated run whose process or release changed under it (`saga-finished-fixture.ts`), on the
// memory driver under an injected clock.

import { describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { memoryJobDriver } from './driver-memory';
import { useFakeTime } from './fake-time-fixture';
import type { EndingsHarness } from './saga-endings-fixture';
import { sagaFinished } from './saga-finished-fixture';
import { stepRunner } from './steps';
import { memoryStepStore } from './steps-memory';
import { OWES_UNDO } from './steps-owed';
import { UNWIND_SETTLE_MS } from './steps-unwind';

const clock = frozenClock('2026-12-23T00:00:00.000Z');

describe('a compensated run that had finished, on the memory driver', () => {
  const harness: EndingsHarness = {
    driver: () => Promise.resolve(memoryJobDriver({ clock })),
    now: () => Promise.resolve(clock.now().getTime()),
    elapse: (_driver, ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
    time: useFakeTime(),
  };
  sagaFinished('memory', harness);
});

describe('a body that returned before a step it owes an undo for', () => {
  const time = useFakeTime();
  /** An attempt past the policy's last, whose body asked for nothing. */
  const returned = async (undoTimeoutMs?: number) => {
    const store = memoryStepStore();
    const owed = { runId: 'r', name: 'charge', status: 'completed', event: OWES_UNDO } as const;
    await store.put({ ...owed, startedAt: 0, completedAt: 0, attempts: 1 });
    const deadline = undoTimeoutMs === undefined ? {} : { undoTimeoutMs };
    return stepRunner({
      runId: 'r',
      jobName: 'checkout',
      store,
      compensates: true,
      unwind: true,
      ...deadline,
    });
  };
  /** What `work` answered, and the fake time that took. */
  const timed = async (work: Promise<unknown>): Promise<readonly [unknown, number]> => {
    const from = performance.now();
    const answer = await time.settles(work, UNWIND_SETTLE_MS * 3, 100);
    return [answer, performance.now() - from];
  };

  test('is waited for within the deadline of its attempt', async () => {
    const runner = await returned(1_000);
    const [undone, took] = await timed(runner.undoesReturned());
    expect(undone).toBe(true);
    expect(took).toBeLessThanOrEqual(1_100);
  });

  test('is waited for once, by the verdict and the unwind behind it together', async () => {
    const runner = await returned();
    const [, verdict] = await timed(runner.undoesReturned());
    const [, unwind] = await timed(runner.unwind('lost').catch((error: unknown) => error));
    expect(verdict + unwind).toBeGreaterThanOrEqual(UNWIND_SETTLE_MS);
    expect(verdict + unwind).toBeLessThanOrEqual(UNWIND_SETTLE_MS + 200);
  });
});

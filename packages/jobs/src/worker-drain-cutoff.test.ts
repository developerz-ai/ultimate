// The cut-off's arithmetic: measured back from where core's in-flight wait ends
// (`ShutdownReason.inflightUntil`), so a job told to stop has the margin to unwind before that wait
// gives up — never the same instant, which a nack's round trip loses (`X_SHUTDOWN_TIMEOUT`, exit 70).

import { describe, expect, test } from 'bun:test';
import { createDrainBudget } from './drain-wait';
import { useFakeTime } from './fake-time-fixture';
import { armDrainCutoff, cutoffTimes, DRAIN_CANCEL_MARGIN_MS } from './worker-drain-cutoff';

describe('cutoffTimes', () => {
  test('with no in-flight end, the margin is measured back from the deadline', () => {
    expect(cutoffTimes(10_000, 0)).toEqual({ cancelAt: 8_000, handBackAt: 9_000 });
  });

  test('the hand-back lands a margin before the in-flight wait ends, not at it', () => {
    const times = cutoffTimes(10_000, 0, 8_000);
    expect(times).toEqual({ cancelAt: 6_000, handBackAt: 7_000 });
    expect(8_000 - times.cancelAt).toBe(DRAIN_CANCEL_MARGIN_MS);
  });

  test('a small budget still keeps half of what is left before the wait ends', () => {
    expect(cutoffTimes(300, 0, 240)).toEqual({ cancelAt: 120, handBackAt: 180 });
  });

  test('an in-flight end past the deadline is the deadline', () => {
    expect(cutoffTimes(10_000, 0, 12_000)).toEqual(cutoffTimes(10_000, 0));
  });
});

describe('armDrainCutoff', () => {
  const time = useFakeTime();

  // The runs wait with their verdicts for as long as they were told they had.
  test('what the runs were told about the hand-back holds, though a tighter deadline is bound', async () => {
    const budget = createDrainBudget();
    const heard: string[] = [];
    const cutoff = armDrainCutoff(budget, {
      cancel: (handBackInMs) => heard.push(`cancel, ${handBackInMs} ms left`),
      handBack: async () => void heard.push('hand back'),
    });
    const now = performance.now();
    budget.bind(now + 20_000);
    budget.bind(now + 10_000);
    await time.advance(8_000, 100);
    expect(heard).toEqual(['cancel, 1000 ms left']);
    budget.bind(performance.now() + 100);
    await time.advance(900, 100);
    expect(heard).toHaveLength(1);
    await time.advance(100, 100);
    expect(heard).toEqual(['cancel, 1000 ms left', 'hand back']);
    cutoff.dispose();
  });
});

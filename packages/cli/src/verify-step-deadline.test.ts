// The number a gate step runs under: declared per step class or written by the repo, at this
// machine's pace, and always a timer that can fire.

import { describe, expect, test } from 'bun:test';
import { VERIFY_STEP_NAMES } from './verify-step';
import {
  CHECK_STEP_TIMEOUT_MS,
  MAX_DEADLINE_MS,
  MAX_PACE_FACTOR,
  readStepTimeouts,
  SUITE_DEADLINE_CEILING_MS,
  SUITE_STEP_TIMEOUT_MS,
  stepDeadline,
  withinRun,
} from './verify-step-deadline';

describe('the deadline a step runs under', () => {
  test('a suite gets the suite number, a check the check number', () => {
    const suite = { ms: SUITE_STEP_TIMEOUT_MS, declaredMs: SUITE_STEP_TIMEOUT_MS };
    const check = { ms: CHECK_STEP_TIMEOUT_MS, declaredMs: CHECK_STEP_TIMEOUT_MS };
    expect(stepDeadline('unit', [], 1)).toEqual(suite);
    expect(stepDeadline('e2e', [], 1)).toEqual(suite);
    expect(stepDeadline('lint', [], 1)).toEqual(check);
    expect(stepDeadline('manifest', [], 1)).toEqual(check);
  });

  test('the first table that names the step wins, and one that does not is passed over', () => {
    expect(stepDeadline('unit', [{ unit: 50 }, { unit: 900 }], 1)).toEqual({
      ms: 50,
      declaredMs: 50,
    });
    expect(stepDeadline('unit', [undefined, { unit: 900 }], 1)).toEqual({
      ms: 900,
      declaredMs: 900,
    });
    expect(stepDeadline('unit', [{ lint: 7 }, undefined], 1)).toEqual({
      ms: SUITE_STEP_TIMEOUT_MS,
      declaredMs: SUITE_STEP_TIMEOUT_MS,
    });
  });

  test('a slower machine stretches the declared number', () => {
    expect(stepDeadline('manifest', [], 2.5)).toEqual({
      ms: CHECK_STEP_TIMEOUT_MS * 2.5,
      declaredMs: CHECK_STEP_TIMEOUT_MS,
      pace: 2.5,
    });
  });

  // #1416: this repo's unit number, 1500000 ms, taken as written on a box twice as slow killed an
  // honest unit run at 25 minutes that needed 50.
  test('and the number a repo wrote down, measured at pace 1 like the declared ones', () => {
    expect(stepDeadline('unit', [undefined, { unit: 1_500_000 }], 2)).toEqual({
      ms: 3_000_000,
      declaredMs: 1_500_000,
      pace: 2,
    });
    expect(stepDeadline('unit', [{ unit: 900 }], 1)).toEqual({ ms: 900, declaredMs: 900 });
  });

  test('whatever the pace, the deadline stays a finite timer that can fire', () => {
    // Capped, the number written is still carried: the finding never divides the cap back by the
    // pace into a declared number nobody wrote.
    expect(stepDeadline('unit', [{ unit: 2 ** 40 }], 1)).toEqual({
      ms: MAX_DEADLINE_MS,
      declaredMs: 2 ** 40,
      capped: true,
    });
    // A cold probe can measure a factor past the ceiling; that is a measurement artifact, not a
    // machine that needs days. The deadline stays bounded and the number written is still carried.
    expect(MAX_PACE_FACTOR).toBe(10);
    expect(stepDeadline('unit', [{ unit: 1_500_000 }], 1e9)).toEqual({
      ms: 1_500_000 * MAX_PACE_FACTOR,
      declaredMs: 1_500_000,
      pace: MAX_PACE_FACTOR,
    });
    // A pace that is not a number stretches nothing: the deadline is the one written.
    for (const pace of [Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
      expect(stepDeadline('unit', [{ unit: 900 }], pace)).toEqual({ ms: 900, declaredMs: 900 });
    }
  });

  test('x.verify.json: a whole positive number per declared step, anything else refused', () => {
    expect(readStepTimeouts({ stepTimeoutMs: { unit: 900_000 } }, VERIFY_STEP_NAMES)).toEqual({
      timeouts: { unit: 900_000 },
      problems: [],
    });
    expect(readStepTimeouts({}, VERIFY_STEP_NAMES)).toEqual({ problems: [] });
    const bad = readStepTimeouts(
      { stepTimeoutMs: { unit: '15m', units: 5, lint: 0, e2e: 1.5 } },
      VERIFY_STEP_NAMES,
    );
    expect(bad.timeouts).toBeUndefined();
    expect(bad.problems).toHaveLength(4);
    expect(bad.problems.join('\n')).toContain('names units, which x verify does not run');
    expect(readStepTimeouts({ stepTimeoutMs: 5 }, VERIFY_STEP_NAMES).problems).toHaveLength(1);
  });
});

describe('a run that ends before its step would', () => {
  const live = stepDeadline('live', [{ live: 900_000 }], 1.5);

  test('the step ends with the run, whatever the pace made of its number', () => {
    expect(withinRun(live, 420_000, 0)).toEqual({ ...live, ms: 420_000, within: 420_000 });
    // The steps before it have used some of that.
    expect(withinRun(live, 420_000, 100_000).ms).toBe(320_000);
  });

  test('and never later than its own number', () => {
    expect(withinRun(live, 2_000_000, 100_000)).toEqual(live);
    expect(withinRun(live, undefined, 100_000)).toEqual(live);
  });

  test('with nothing left it is still a timer that fires', () => {
    expect(withinRun(live, 420_000, 430_000).ms).toBe(1);
  });
});

describe('a suite step sized by its suite', () => {
  test('a 2,000-file first run runs past the fixed 480 s, stretched to this machine', () => {
    const suite = { ms: SUITE_STEP_TIMEOUT_MS * 5, measured: false };
    expect(stepDeadline('unit', [], 1, suite).ms).toBe(2_400_000);
    expect(stepDeadline('unit', [], 2, suite)).toEqual({
      ms: SUITE_DEADLINE_CEILING_MS,
      declaredMs: 2_400_000,
      pace: 2,
      capped: true,
    });
  });

  test('a measured number is this machine already, so the pace does not stretch it again', () => {
    expect(stepDeadline('unit', [], 3, { ms: 900_000, measured: true })).toEqual({
      ms: 900_000,
      declaredMs: 900_000,
    });
  });

  test('a number the repo or the caller wrote still beats the measured one', () => {
    const suite = { ms: 900_000, measured: true };
    expect(stepDeadline('unit', [{ unit: 60_000 }], 1, suite).ms).toBe(60_000);
    expect(stepDeadline('unit', [undefined, { unit: 70_000 }], 1, suite).ms).toBe(70_000);
  });

  test('a check step ignores a suite number', () => {
    expect(stepDeadline('lint', [], 1, { ms: 900_000, measured: true }).ms).toBe(
      CHECK_STEP_TIMEOUT_MS,
    );
  });
});

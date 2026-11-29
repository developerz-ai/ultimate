// A declared test deadline at the pace `x verify` measured: unchanged at pace 1, stretched above
// it, and a pace that is not one refused by name. On core's subpath so every tier can read it.

import { describe, expect, test } from 'bun:test';
import { hasErrorCode } from './error-codes';
import * as barrel from './index';
import { paced, TEST_PACE_ENV, testPace } from './test-pace';

describe('a test deadline at this machine’s pace', () => {
  test('absent or blank is pace 1: a hand-run bun test keeps the declared number', () => {
    expect(testPace({})).toBe(1);
    expect(testPace({ [TEST_PACE_ENV]: ' ' })).toBe(1);
    expect(paced(90_000, {})).toBe(90_000);
    expect(paced(90_000, { [TEST_PACE_ENV]: '1' })).toBe(90_000);
  });

  test('the pace x verify measured stretches the declared number', () => {
    expect(testPace({ [TEST_PACE_ENV]: '2.75' })).toBe(2.75);
    expect(paced(90_000, { [TEST_PACE_ENV]: '2.75' })).toBe(247_500);
    expect(paced(5_000, { [TEST_PACE_ENV]: '1.333' })).toBe(6_665);
  });

  test('read from the process environment when none is handed in', () => {
    const before = Bun.env[TEST_PACE_ENV];
    try {
      Bun.env[TEST_PACE_ENV] = '3';
      expect(paced(120_000)).toBe(360_000);
    } finally {
      if (before === undefined) delete Bun.env[TEST_PACE_ENV];
      else Bun.env[TEST_PACE_ENV] = before;
    }
  });

  test('a value that does not parse, or one below 1, is refused by name — never read as 1', () => {
    for (const bad of ['fast', 'NaN', 'Infinity', '0.5', '0', '-2']) {
      expect(() => testPace({ [TEST_PACE_ENV]: bad })).toThrow('X_TEST_PACE_INVALID');
    }
    expect(hasErrorCode('X_TEST_PACE_INVALID')).toBe(true);
  });

  test('on its own subpath: the barrel, in every bundle graph, exports none of it', () => {
    for (const name of ['paced', 'testPace', 'TEST_PACE_ENV', 'TestPaceInvalidError']) {
      expect(Object.keys(barrel)).not.toContain(name);
    }
  });
});

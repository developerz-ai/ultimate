// `increment(n)` itself: the step it accepts, the identity that makes it an increment, and which
// columns `$parsePatch` lets one move — before any driver is involved.

import { afterAll, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { increment, incrementedColumns, isIncrement } from './patch-increment';
import { counted } from './patch-increment-fixture';
import { clearRegistry } from './registry';

afterAll(() => {
  clearRegistry();
});

const codeOf = (work: () => unknown): string => {
  try {
    work();
    return 'returned';
  } catch (error) {
    return isUltimateError(error) ? error.code : 'not an UltimateError';
  }
};

describe('unit · increment()', () => {
  test('a whole step in the int4 range, negative and zero included', () => {
    expect(increment(1).by).toBe(1);
    expect(increment(-3).by).toBe(-3);
    expect(increment(0).by).toBe(0);
    expect(increment(2_147_483_647).by).toBe(2_147_483_647);
  });

  test('a fractional, non-finite or out-of-range step is refused with an edit', () => {
    for (const by of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, -2_147_483_649]) {
      expect(codeOf(() => increment(by))).toBe('X_INVARIANT_VIOLATED');
    }
  });

  test('only a minted value is an increment: a look-alike object is not', () => {
    expect(isIncrement(increment(1))).toBe(true);
    expect(isIncrement({ by: 1 })).toBe(false);
    expect(isIncrement(Object.freeze({ by: 1 }))).toBe(false);
    expect(isIncrement(1)).toBe(false);
    expect(incrementedColumns({ a: increment(1), b: 2, c: { by: 1 } })).toEqual(['a']);
  });

  test('$parsePatch keeps an increment on a NOT NULL integer() and refuses it elsewhere', () => {
    const step = increment(2);
    const parsed = counted.$parsePatch({ failures: step, note: 'x' });
    expect(parsed.failures).toBe(step);
    for (const column of ['label', 'spare', 'id', 'orgId']) {
      expect(codeOf(() => counted.$parsePatch({ [column]: increment(1) }))).toBe(
        'X_INVARIANT_VIOLATED',
      );
    }
  });
});

// The one Bun version ordering every floor editor shares: precise where the version is precise,
// floating where it names only a series.

import { describe, expect, test } from 'bun:test';
import { isBelow } from './upgrade-bun-order';

describe('unit · isBelow', () => {
  test('an exact version below, at and above the floor', () => {
    expect(isBelow('1.4.4', '1.5.0')).toBe(true);
    expect(isBelow('1.5.0', '1.5.0')).toBe(false);
    expect(isBelow('1.10.0', '1.5.0')).toBe(false);
  });

  test('a series floats: 1.5 reaches 1.5.0 and 1.4 reaches 1.4.4, but 1.4 is below 1.5.0', () => {
    expect(isBelow('1.5', '1.5.0')).toBe(false);
    expect(isBelow('1.4', '1.4.4')).toBe(false);
    expect(isBelow('1.4', '1.5.0')).toBe(true);
  });
});

// The switch between a warning and a red test: what an app gets, what this repository holds itself
// to, and that a misspelt value never weakens either.

import { expect, test } from 'bun:test';
import { DEFAULT_TEST_PROOF, isStrictProof, TEST_PROOF_ENV } from './test-proof';

test('an app that says nothing gets the default, a warning until the next major', () => {
  expect(DEFAULT_TEST_PROOF).toBe('warn');
  expect(isStrictProof({})).toBe(false);
});

test.each([
  ['strict', true],
  ['warn', false],
])('ULTIMATE_TEST_PROOF=%s is what it says', (value, strict) => {
  expect(isStrictProof({ [TEST_PROOF_ENV]: value })).toBe(strict);
});

test('a value that is neither is the default, whichever that is', () => {
  for (const value of ['', 'Strict', '1', 'constructor']) {
    expect(isStrictProof({ [TEST_PROOF_ENV]: value })).toBe(isStrictProof({}));
  }
});

test('this repository runs its own suites strict', () => {
  expect(isStrictProof()).toBe(true);
});

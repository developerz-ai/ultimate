// `failureOf` hands back what a call was refused with, and is red when it was not refused: the hole
// in the `.catch((error) => error)` it replaces, which answers the call's own result.

import { describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import { failureOf } from './failure-of';
import './matchers';

const refusal = (): UltimateError =>
  new UltimateError({
    code: 'X_FORBIDDEN',
    cause: 'the actor may not',
    fix: 'x actions show publish --json',
    meta: { reason: 'role' },
  });

/** What the assertion library is told, for a claim that must be red. */
const redness = async (claim: Promise<unknown>): Promise<string> =>
  claim.then(
    () => 'green',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

describe('failureOf', () => {
  test('answers the error itself, off a promise, an async call and a throwing one', async () => {
    const error = refusal();
    expect(await failureOf(Promise.reject(error))).toBe(error);
    expect(await failureOf(async () => Promise.reject(error))).toBe(error);
    const throws = () => {
      throw error;
    };
    expect(await failureOf(throws)).toBe(error);
  });

  test('is read without a cast: code, fix and meta are the error’s own', async () => {
    const failure = await failureOf(Promise.reject(refusal()));
    expect(failure).toBeUltimateError('X_FORBIDDEN');
    const code: string | number | undefined = failure.code;
    const fix: string | undefined = failure.fix;
    expect([code, fix, failure.meta?.['reason']]).toEqual([
      'X_FORBIDDEN',
      'x actions show publish --json',
      'role',
    ]);
    const plain = await failureOf(() => JSON.parse('{'));
    expect([plain.name, plain.code]).toEqual(['SyntaxError', undefined]);
  });

  test('a call that answered is a failed test that says what it answered', async () => {
    expect(await redness(failureOf(Promise.resolve({ id: 7 })))).toContain('answered');
    expect(await redness(failureOf(() => 'published'))).toContain('published');
    expect(await redness(failureOf(async () => undefined))).toContain('undefined');
  });

  test('a thrown value that is no Error is a failed test too: nothing on it to assert', async () => {
    expect(await redness(failureOf(Promise.reject('nope')))).toContain('no Error');
  });
});

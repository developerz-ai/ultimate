// `await failureOf(call)`: the error a call was refused with, for the assertions `.rejects` cannot
// make on one line (the cause, the fix, the meta). Hand-written it is `.catch((error) => error)`,
// which answers the RESULT of a call nobody refused, and the test reads `undefined` off it.

import { expect } from 'bun:test';
import { renderCauseValue } from '@ultimat3/core';

/** What was thrown, with the fields an `UltimateError` adds to an `Error` readable without a cast. */
export type Failure = Error & {
  readonly code?: string | number | undefined;
  readonly fix?: string | undefined;
  readonly meta?: Readonly<Record<string, unknown>> | undefined;
};

/** A promise, or a call to make: a function is run here, so one that throws at once is caught too. */
export async function failureOf(call: PromiseLike<unknown> | (() => unknown)): Promise<Failure> {
  let answer: unknown;
  try {
    answer = await (typeof call === 'function' ? call() : call);
  } catch (thrown) {
    if (thrown instanceof Error) return thrown;
    return expect.unreachable(
      `failureOf(): the call threw ${renderCauseValue(thrown)}, which is no Error, so it has no code, cause or stack`,
    );
  }
  return expect.unreachable(
    `failureOf(): the call was not refused, it answered ${renderCauseValue(answer)}`,
  );
}

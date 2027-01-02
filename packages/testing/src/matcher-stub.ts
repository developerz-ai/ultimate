// Single responsibility: `expect(stubbed).toHaveBeenCalledWith(input)` on a `stub()` — the expected
// input parsed by the primitive's own input schema first, so an assertion no call could ever have
// matched is a coded refusal, not a red that reads like a missing call. Every other receiver (a
// `mock()`, a `spyOn`) is judged as bun's own matcher judges it: one name, one meaning.

import { expect, mock } from 'bun:test';
import { isJsonObject, renderCauseValue } from '@ultimat3/core';
import type { MatcherResult } from './matcher-result';
import { TestExpectedInputInvalidError } from './stub-errors';
import type { Stub } from './stub-script';
import { stubInputSchema } from './stub-script';

type Builtin = (this: unknown, ...expected: unknown[]) => void;

/**
 * Bun's own, captured before this module replaces it. Kept on `globalThis` under a registered
 * symbol: a second copy of this module (source and `dist/` in one process) would otherwise capture
 * the FIRST copy's replacement as "the original" and recurse.
 */
const ORIGINAL = Symbol.for('ultimate.testing.toHaveBeenCalledWith');
const slots = globalThis as unknown as Record<symbol, Builtin | undefined>;
slots[ORIGINAL] ??= (
  Object.getPrototypeOf(expect(0)) as { toHaveBeenCalledWith: Builtin }
).toHaveBeenCalledWith;
const builtin = slots[ORIGINAL] as Builtin;

interface MatcherContext {
  readonly isNot: boolean;
  equals(received: unknown, expected: unknown): boolean;
}

/** The expected input as the stubbed body would have received it — or a coded refusal. */
function parsed(stub: Stub<unknown, unknown>, raw: unknown): unknown {
  const schema = stubInputSchema(stub);
  if (schema === undefined) return raw;
  const result = schema['~standard'].validate(raw);
  if (result instanceof Promise) {
    throw new TestExpectedInputInvalidError('toHaveBeenCalledWith', stub.name, [
      'an async input schema cannot be checked inside a synchronous matcher',
    ]);
  }
  if (result.issues !== undefined) {
    throw new TestExpectedInputInvalidError('toHaveBeenCalledWith', stub.name, result.issues);
  }
  return result.value;
}

/** Bun's verdict on a receiver that is not a stub, as a matcher result rather than a throw. */
function delegated(context: MatcherContext, received: unknown, args: unknown[]): MatcherResult {
  try {
    builtin.apply(context.isNot ? expect(received).not : expect(received), args);
    return { pass: !context.isNot, message: () => 'bun toHaveBeenCalledWith' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { pass: context.isNot, message: () => message };
  }
}

/** Bun's words for an assertion that failed, or ours where its own look at the arguments found others. */
function wordsFor(context: MatcherContext, received: unknown, args: unknown[]): string {
  const theirs = delegated(context, received, args);
  if (theirs.pass === context.isNot) return theirs.message();
  const not = context.isNot ? 'not ' : '';
  return `expected a mock ${not}to have been called with these arguments; one of them changes as it is read, and the first look is the verdict`;
}

/** Bun's own reading of a watched function, which refuses any other receiver. */
const historyOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mock()), 'mock')?.get;

/** The arguments of each call of a `mock()` or a `spyOn`; `undefined` for a value that is neither. */
function callsOf(received: unknown): readonly (readonly unknown[])[] | undefined {
  if (typeof received !== 'function') return undefined;
  let history: unknown;
  try {
    history = historyOf?.call(received);
  } catch {
    // Not one Bun made: a `mock` property of its own proves no call, and Bun says so in its words.
    return undefined;
  }
  return isJsonObject(history) && Array.isArray(history['calls']) ? history['calls'] : undefined;
}

const isStub = (value: unknown): value is Stub<unknown, unknown> =>
  stubInputSchema(value) !== undefined;

expect.extend({
  toHaveBeenCalledWith(received: unknown, ...args: unknown[]): MatcherResult {
    const context = this as unknown as MatcherContext;
    if (!isStub(received)) {
      const pass = callsOf(received)?.some(
        (call) =>
          call.length === args.length && args.every((arg, at) => context.equals(call[at], arg)),
      );
      // This comparison is the verdict. Bun is asked where the assertion fails, and for its words alone:
      // each `expect` in here is one more for `expect.assertions`, and each comparison reads the arguments
      // again. `matcher-called-with.test.ts` holds the two to the same verdict.
      return pass === undefined
        ? delegated(context, received, args)
        : { pass, message: () => wordsFor(context, received, args) };
    }
    const expected = parsed(received, args[0]);
    const inputs = received.calls.map((call) => call.input);
    return {
      pass: inputs.some((input) => Bun.deepEquals(input, expected)),
      message: () =>
        context.isNot
          ? `expected "${received.name}" not to have been called with ${renderCauseValue(expected)}`
          : `expected "${received.name}" to have been called with ${renderCauseValue(expected)}; its ${String(inputs.length)} call(s): ${renderCauseValue(inputs)}`,
    };
  },
});

/** Imported for its side effect by `matchers.ts`. */
export const stubMatcherInstalled = true;

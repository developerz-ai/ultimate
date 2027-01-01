// `toMatchObject` compares what Bun's own leaves out (Bun 1.5.0, oven-sh/bun#44405). It walks the
// expected value by its keys, and a Date, a Set, a Map, a RegExp, an Error or a function has none it
// looks at: any two match, and `{}` matches each. Here every such value is handed to Bun as a matcher
// of ours that compares it as `toEqual` does. The verdict, `.not`, a promise and the diff stay Bun's.

import { expect } from 'bun:test';
import type { MatcherResult } from './matcher-result';

type Builtin = (this: unknown, expected: unknown) => unknown;
type Matchers = Record<'toMatchObject' | 'toEqual', Builtin>;

const matchers = Object.getPrototypeOf(expect(0)) as Matchers;
/**
 * Bun's own, captured before this module replaces it. Kept on `globalThis` under a registered
 * symbol, as in `matcher-stub.ts`: a second copy of this module would capture the first's.
 */
const ORIGINAL = Symbol.for('ultimate.testing.toMatchObject');
const slots = globalThis as unknown as Record<symbol, Builtin | undefined>;
slots[ORIGINAL] ??= matchers.toMatchObject;
const builtin = slots[ORIGINAL] as Builtin;

/** What one call of `toMatchObject` came upon: the value that differs, and where it stood. */
interface Found {
  differs?: { readonly place: string; readonly received: unknown; readonly expected: unknown };
  /** An object of the expectation stands in more than one place, so a whole path may name the wrong one. */
  shared?: true;
}
type SameValue = (expected: unknown, place: string, found: Found) => unknown;

// Bun makes each extension an asymmetric matcher too, which is the form it is used in. It is not
// declared on `UltimateMatchers`: a test writes the value itself.
expect.extend({
  sameValue(received: unknown, expected: unknown, place: string, found: Found): MatcherResult {
    const pass = this.equals(received, expected);
    if (!pass) found.differs = { place, received, expected };
    return { pass, message: () => `expected the value${place} to equal ${Bun.inspect(expected)}` };
  },
});
const { sameValue } = expect as unknown as { sameValue: SameValue };

const tagOf = (value: object): string => Object.prototype.toString.call(value);

/** Whether Bun compares `value` key by key. By its tag: an object of another realm has another prototype. */
const readByKey = (value: object): boolean =>
  Array.isArray(value) || tagOf(value) === '[object Object]';

/** `expected` with each value Bun passes over in a matcher that reads it. `seen` keeps a cycle one. */
function readable(
  expected: unknown,
  place: string,
  found: Found,
  seen: Map<object, object>,
): unknown {
  if (typeof expected === 'function') return sameValue(expected, place, found);
  if (typeof expected !== 'object' || expected === null) return expected;
  // `expect.any(Date)` and its kind: Bun's to ask.
  if (tagOf(expected).startsWith('[object Expect')) return expected;
  if (!readByKey(expected)) return sameValue(expected, place, found);
  const known = seen.get(expected);
  if (known !== undefined) {
    found.shared = true;
    return known;
  }
  const list = Array.isArray(expected);
  const copy: object = list
    ? new Array<unknown>(expected.length)
    : (Object.create(Object.getPrototypeOf(expected)) as object);
  seen.set(expected, copy);
  for (const key of Reflect.ownKeys(expected)) {
    if (!Object.prototype.propertyIsEnumerable.call(expected, key)) continue;
    const at = list ? `${place}[${String(key)}]` : `${place}.${String(key)}`;
    // `defineProperty`, never assignment: a key named `__proto__` must stay a key.
    Object.defineProperty(copy, key, {
      value: readable((expected as Record<PropertyKey, unknown>)[key], at, found, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/** Bun's error with what differs in it: its own diff holds our matcher in place of every such value. */
function named(error: unknown, { differs, shared }: Found): unknown {
  if (differs === undefined || !(error instanceof Error)) return error;
  const place =
    shared === true ? (/(\.[^.[]*|\[\d+\])$/.exec(differs.place)?.[0] ?? '') : differs.place;
  error.message = `expect(received).toMatchObject(expected)

At ${place}
Expected: ${Bun.inspect(differs.expected)}
Received: ${Bun.inspect(differs.received)}`;
  return error;
}

/**
 * Put in the place of Bun's own rather than through `expect.extend`: an extension is handed the
 * received value alone, and asking `expect` again inside it counts twice for `expect.assertions`.
 */
matchers.toMatchObject = function toMatchObject(this: unknown, expected: unknown): unknown {
  // Alone at the top Bun reads none of these, its own `expect.any` included.
  const whole =
    typeof expected === 'function' ||
    (typeof expected === 'object' && expected !== null && !readByKey(expected));
  if (whole) return matchers.toEqual.call(this, expected);
  const found: Found = {};
  // A refusal is asked again as it was written: where a key differs, that throws Bun's own plain
  // diff. Where it does not, the difference is the value that Bun passed over.
  const asWritten = (): unknown => builtin.call(this, expected);
  try {
    const answer = builtin.call(this, readable(expected, '', found, new Map()));
    if (!(answer instanceof Promise)) return answer;
    return answer.catch(async (error: unknown) => {
      await asWritten();
      throw named(error, found);
    });
  } catch (error) {
    asWritten();
    throw named(error, found);
  }
};

/** Imported for its side effect by `matchers.ts`. */
export const objectMatcherInstalled = true;

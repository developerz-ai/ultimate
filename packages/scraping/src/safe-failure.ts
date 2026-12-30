// The error a run ends with, without the run's secrets. A refusal quotes the address it refused,
// and a key in a query string is in that address: from there it was the job's log line, the
// dead-letter row and every `x jobs show`. Done where the error LEAVES the run, so it holds for an
// error the body wrote itself as well as for each of this package's own.

import type { ScrapeSecrets } from './secrets';
import { redactSecrets, SECRET_PLACEHOLDER } from './secrets';

/** Read off every error, own or inherited: a `DOMException` keeps its message on the prototype. */
const ERROR_TEXT = ['message', 'stack', 'cause'] as const;
/** What a classifier reads, and never a value: a secret spelled like part of a code must not break it. */
const IDENTITY: ReadonlySet<string> = new Set(['name', 'code', 'retry']);
/** Objects looked into per failure. One larger than this is dropped whole rather than let through. */
const MAX_OBJECTS = 2_000;

interface Pass {
  readonly clean: (text: string) => string;
  /** What each object became, which ends a cycle as well. */
  readonly seen: Map<object, unknown>;
}

const isPlain = (value: object): value is Record<string, unknown> => {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const read = (owner: object, key: string): unknown => {
  try {
    return Reflect.get(owner, key);
  } catch {
    // A getter that throws has nothing for a reader either.
    return undefined;
  }
};

/** The same error, or a copy with the same prototype and fields when that one is frozen. */
function safeError(error: Error, pass: Pass): Error {
  const changed = new Map<string, unknown>();
  for (const key of new Set([...ERROR_TEXT, ...Object.getOwnPropertyNames(error)])) {
    if (IDENTITY.has(key)) continue;
    const value = read(error, key);
    const safe = safeValue(value, pass);
    if (safe !== value) changed.set(key, safe);
  }
  if (changed.size === 0) return error;
  // In place: the class, the code and the retry decision are the error's.
  let kept = true;
  for (const [key, safe] of changed) kept = Reflect.set(error, key, safe) && kept;
  if (kept) return error;
  const copy = Object.create(Object.getPrototypeOf(error)) as Error;
  for (const key of new Set<string | symbol>([...Reflect.ownKeys(error), ...changed.keys()])) {
    const value =
      typeof key === 'string' && changed.has(key) ? changed.get(key) : Reflect.get(error, key);
    Object.defineProperty(copy, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  return copy;
}

/** The value itself when nothing in it matched, so an error with no secret keeps its own `meta`. */
function safeValue(value: unknown, pass: Pass): unknown {
  if (typeof value === 'string') return pass.clean(value);
  if (typeof value !== 'object' || value === null) return value;
  if (pass.seen.has(value)) return pass.seen.get(value);
  if (pass.seen.size >= MAX_OBJECTS) return SECRET_PLACEHOLDER;
  if (value instanceof URL) {
    const text = pass.clean(value.href);
    return text === value.href ? value : text;
  }
  if (value instanceof Error) {
    pass.seen.set(value, value);
    const safe = safeError(value, pass);
    pass.seen.set(value, safe);
    return safe;
  }
  if (!Array.isArray(value) && !isPlain(value)) return value;
  // Filed before it is filled: a cycle then leads to the copy, never back to the original.
  const copy: unknown[] | Record<string, unknown> = Array.isArray(value) ? [] : {};
  pass.seen.set(value, copy);
  let same = true;
  for (const key of Object.keys(value)) {
    const item = read(value, key);
    const safe = safeValue(item, pass);
    same = same && safe === item;
    Object.defineProperty(copy, key, {
      value: safe,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  if (!same) return copy;
  pass.seen.set(value, value);
  return value;
}

/** `thrown` with its text redacted by value, in every spelling (`redactSecrets`). */
export const safeFailure = (thrown: unknown, secrets: ScrapeSecrets): unknown =>
  safeValue(thrown, { clean: (text) => redactSecrets(text, secrets), seen: new Map() });

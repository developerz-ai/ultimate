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

const read = (owner: object, key: string | symbol): unknown => {
  try {
    return Reflect.get(owner, key);
  } catch {
    // A getter that throws has nothing for a reader either.
    return undefined;
  }
};

/** Defined over what is there, never assigned: a setter of the driver's own may throw. */
const redefine = (owner: object, key: string, value: unknown): boolean => {
  const enumerable = Reflect.getOwnPropertyDescriptor(owner, key)?.enumerable ?? false;
  return Reflect.defineProperty(owner, key, { ...OPEN, value, enumerable });
};

const OPEN = { writable: true, configurable: true } as const;

/** Whether every field can be redefined where it is: not on a frozen error, or a sealed one's own. */
const canRewrite = (error: Error): boolean =>
  Object.isExtensible(error) &&
  Reflect.ownKeys(error).every(
    (key) => Reflect.getOwnPropertyDescriptor(error, key)?.configurable === true,
  );

/** The same error, or a copy with the same prototype and fields when that one is closed. */
function safeError(error: Error, pass: Pass): Error {
  // Filed before a field is read, as below: a cause that leads back here finds the safe one.
  const safe = canRewrite(error) ? error : (Object.create(Object.getPrototypeOf(error)) as Error);
  pass.seen.set(error, safe);
  const changed = new Map<string | symbol, unknown>();
  for (const key of new Set([...ERROR_TEXT, ...Object.getOwnPropertyNames(error)])) {
    if (IDENTITY.has(key)) continue;
    const value = read(error, key);
    const clean = safeValue(value, pass);
    if (clean !== value) changed.set(key, clean);
  }
  if (changed.size === 0) {
    pass.seen.set(error, error);
    return error;
  }
  // In place when it can be: the class, the code and the retry decision are the error's.
  if (safe !== error) {
    for (const key of Reflect.ownKeys(error)) {
      if (changed.has(key)) continue;
      const enumerable = Reflect.getOwnPropertyDescriptor(error, key)?.enumerable === true;
      Reflect.defineProperty(safe, key, { ...OPEN, value: read(error, key), enumerable });
    }
  }
  for (const [key, value] of changed) redefine(safe, String(key), value);
  return safe;
}

type Collection = ReadonlyMap<unknown, unknown> | ReadonlySet<unknown>;

/** A `Map` or a `Set`, its keys and values cleaned; the same one when nothing matched. */
function safeCollection(value: Collection, pass: Pass): unknown {
  const copy = value instanceof Map ? new Map<unknown, unknown>() : new Set<unknown>();
  pass.seen.set(value, copy);
  let same = true;
  for (const [name, item] of value.entries()) {
    const cleanName = safeValue(name, pass);
    const cleanItem = safeValue(item, pass);
    same = same && cleanName === name && cleanItem === item;
    if (copy instanceof Map) copy.set(cleanName, cleanItem);
    else copy.add(cleanItem);
  }
  if (!same) return copy;
  pass.seen.set(value, value);
  return value;
}

/**
 * An array or an object by its own fields. One of a class becomes a plain record when a field held
 * a secret: a copy with its prototype would have methods whose private half is missing.
 */
function safeFields(value: object, pass: Pass): unknown {
  // Filed before it is filled: a cycle then leads to the copy, never back to the original.
  const copy: unknown[] | Record<string, unknown> = Array.isArray(value) ? [] : {};
  pass.seen.set(value, copy);
  let same = true;
  for (const key of Reflect.ownKeys(value)) {
    if (key === 'length' && Array.isArray(value)) continue;
    const item = read(value, key);
    const safe = safeValue(item, pass);
    same = same && safe === item;
    const enumerable = Reflect.getOwnPropertyDescriptor(value, key)?.enumerable === true;
    Reflect.defineProperty(copy, key, { ...OPEN, value: safe, enumerable });
  }
  if (!same) return copy;
  pass.seen.set(value, value);
  return value;
}

/** What a built-in shows that it does not hold in a field, or nothing for one that shows none. */
const shownBy = (value: object): string | readonly unknown[] | undefined => {
  if (value instanceof URL) return value.href;
  if (value instanceof ArrayBuffer) return new TextDecoder().decode(value);
  if (ArrayBuffer.isView(value)) return new TextDecoder().decode(value);
  if (value instanceof Headers || value instanceof URLSearchParams) return [...value.entries()];
  if (value instanceof FormData) return [...value.entries()];
  if (value instanceof Response) return [value.url, [...value.headers.entries()]];
  if (value instanceof Request) return [value.url, [...value.headers.entries()]];
  return undefined;
};

/** The value itself when nothing in it matched, so an error with no secret keeps its own `meta`. */
function safeValue(value: unknown, pass: Pass): unknown {
  if (typeof value === 'string') return pass.clean(value);
  if (typeof value !== 'object' || value === null) return value;
  if (pass.seen.has(value)) return pass.seen.get(value);
  if (pass.seen.size >= MAX_OBJECTS) return SECRET_PLACEHOLDER;
  if (value instanceof Error) return safeError(value, pass);
  if (value instanceof Map || value instanceof Set) return safeCollection(value, pass);
  // A body nobody read yet is not looked into: only what the object shows of itself.
  const shown = shownBy(value);
  if (shown === undefined) return safeFields(value, pass);
  const safe = safeValue(shown, pass);
  return safe === shown ? value : safe;
}

/** `thrown` with its text redacted by value, in every spelling (`redactSecrets`). */
export const safeFailure = (thrown: unknown, secrets: ScrapeSecrets): unknown =>
  safeValue(thrown, { clean: (text) => redactSecrets(text, secrets), seen: new Map() });

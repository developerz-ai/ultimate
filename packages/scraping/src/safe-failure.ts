// The error a run ends with, without the run's secrets. A refusal quotes the address it refused,
// and a key in a query string is in that address: from there it was the job's log line, the
// dead-letter row and every `x jobs show`. Done where the error LEAVES the run, so it holds for an
// error the body wrote itself as well as for each of this package's own.
//
// The error stays the object it is: its class, its code and its retry decision. What it CARRIES is
// built again as data, by the kinds listed in `asData`. A kind nobody listed leaves as its fields
// and never as itself, so an object that hides something hides it from the reader too.

import { ERROR_RETRY_KINDS, hasErrorCode, isSecret } from '@ultimat3/core';
import type { ScrapeSecrets } from './secrets';
import { redactorOf, SECRET_PLACEHOLDER } from './secrets';

type Key = string | symbol;

/** Read off every error, own or inherited: a `stack` may be either. */
const ERROR_TEXT = ['message', 'stack', 'cause'] as const;
/** The names a reader of an error asks for. A secret that is one of these words is not in them. */
const FIELD_NAMES: ReadonlySet<Key> = new Set(
  'name message stack cause code retry title fix callerFix docs meta sourceError errors'.split(' '),
);
const RETRIES: ReadonlySet<unknown> = new Set(ERROR_RETRY_KINDS);
/** Objects built per failure. One larger than this is dropped whole rather than let through. */
const MAX_OBJECTS = 2_000;

interface Pass {
  readonly clean: (text: string) => string;
  /** What each object became, which ends a cycle as well. */
  readonly seen: Map<object, unknown>;
}

const read = (owner: object, key: Key): unknown => {
  try {
    return Reflect.get(owner, key);
  } catch {
    // A getter that throws has nothing for a reader either.
    return undefined;
  }
};

/** Defined over what is there, never assigned: a setter of the driver's own may throw. */
const define = (owner: object, key: Key, value: unknown, enumerable: boolean): boolean =>
  Reflect.defineProperty(owner, key, { writable: true, configurable: true, value, enumerable });

const isEnumerable = (owner: object, key: Key): boolean =>
  Reflect.getOwnPropertyDescriptor(owner, key)?.enumerable === true;

/**
 * What the retry classifier reads: a code this process knows, or a kind of retry. Neither came from
 * a site, and a secret spelled like part of one must not turn a refused login into a retry.
 */
const isClassified = (key: Key, value: unknown): boolean =>
  key === 'code'
    ? typeof value === 'string' && hasErrorCode(value)
    : key === 'retry' && RETRIES.has(value);

/** A field's own name, the same one when it holds no secret. */
const safeKey = (key: Key, pass: Pass): Key => {
  if (FIELD_NAMES.has(key)) return key;
  const name = typeof key === 'symbol' ? (key.description ?? '') : key;
  const clean = pass.clean(name);
  if (clean === name) return key;
  return typeof key === 'symbol' ? Symbol(clean) : clean;
};

/** Whether every field can be redefined where it is: not on a frozen error, or a sealed one's own. */
const canRewrite = (error: Error): boolean =>
  Object.isExtensible(error) &&
  Reflect.ownKeys(error).every(
    (key) => Reflect.getOwnPropertyDescriptor(error, key)?.configurable === true,
  );

/** Every field a reader can ask for, what a class answers from a private one included. */
function fieldsOf(error: Error): ReadonlySet<Key> {
  const keys = new Set<Key>([...ERROR_TEXT, ...Reflect.ownKeys(error)]);
  let proto: object | null = Object.getPrototypeOf(error);
  while (proto !== null && proto !== Error.prototype && proto !== Object.prototype) {
    for (const key of Reflect.ownKeys(proto)) {
      if (Reflect.getOwnPropertyDescriptor(proto, key)?.get !== undefined) keys.add(key);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return keys;
}

/** The same error, or a copy with the same prototype and fields when that one is closed. */
function safeError(error: Error, pass: Pass): Error {
  const safe = canRewrite(error) ? error : (Object.create(Object.getPrototypeOf(error)) as Error);
  // Filed before a field is read, as below: a cause that leads back here finds the safe one.
  pass.seen.set(error, safe);
  for (const key of fieldsOf(error)) {
    const value = read(error, key);
    if (value === undefined && !Object.hasOwn(error, key)) continue;
    // Its methods stay, as those of its class do: they are how it is rendered.
    const kept = typeof value === 'function' || isClassified(key, value);
    const next = kept ? value : safeValue(value, pass);
    const name = safeKey(key, pass);
    if (safe === error && name === key && next === value) continue;
    const enumerable = isEnumerable(error, key);
    if (name !== key) Reflect.deleteProperty(safe, key);
    define(safe, name, next, enumerable);
  }
  return safe;
}

/** A built-in as the data a reader wants of it, a body that nobody read left out. */
const asData = (value: object): unknown => {
  if (value instanceof URL) return value.href;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return new TextDecoder().decode(value);
  }
  if (value instanceof Headers || value instanceof URLSearchParams || value instanceof FormData) {
    return [...value.entries()];
  }
  if (value instanceof Request) return { url: value.url, headers: value.headers };
  if (value instanceof Response) {
    return { url: value.url, status: value.status, headers: value.headers };
  }
  return value;
};

/** An array as an array and anything else as a plain record, with a name for each field. */
function safeFields(value: object, pass: Pass): object {
  const copy: object = Array.isArray(value) ? [] : {};
  // Filed before it is filled: a cycle then leads to the copy, never back to the original.
  pass.seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    if (key === 'length' && Array.isArray(value)) continue;
    const item = read(value, key);
    const safe = isClassified(key, item) ? item : safeValue(item, pass);
    define(copy, safeKey(key, pass), safe, isEnumerable(value, key));
  }
  return copy;
}

function safeObject(value: object, pass: Pass): unknown {
  if (value instanceof Error) return safeError(value, pass);
  // It prints as `[redacted]` wherever it goes.
  if (isSecret(value)) return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof Map) {
    const copy = new Map<unknown, unknown>();
    pass.seen.set(value, copy);
    for (const [key, item] of value) copy.set(safeValue(key, pass), safeValue(item, pass));
    return copy;
  }
  if (value instanceof Set) {
    const copy = new Set<unknown>();
    pass.seen.set(value, copy);
    for (const item of value) copy.add(safeValue(item, pass));
    return copy;
  }
  const data = asData(value);
  if (data === value) return safeFields(value, pass);
  const safe = safeValue(data, pass);
  pass.seen.set(value, safe);
  return safe;
}

function safeValue(value: unknown, pass: Pass): unknown {
  if (typeof value === 'string') return pass.clean(value);
  if (typeof value === 'symbol') return safeKey(value, pass);
  if (typeof value === 'function') return undefined;
  if (typeof value === 'number' || typeof value === 'bigint') {
    // Only one that is the secret from end to end: a count that happens to hold its digits is not.
    return pass.clean(String(value)) === SECRET_PLACEHOLDER ? SECRET_PLACEHOLDER : value;
  }
  if (typeof value !== 'object' || value === null) return value;
  if (pass.seen.has(value)) return pass.seen.get(value);
  return pass.seen.size >= MAX_OBJECTS ? SECRET_PLACEHOLDER : safeObject(value, pass);
}

/**
 * `thrown` with its text redacted by value, in every spelling (`redactSecrets`), and what it
 * carries as data. Untouched when the run holds nothing to redact.
 */
export function safeFailure(thrown: unknown, secrets: ScrapeSecrets): unknown {
  const clean = redactorOf(secrets);
  return clean === undefined ? thrown : safeValue(thrown, { clean, seen: new Map() });
}

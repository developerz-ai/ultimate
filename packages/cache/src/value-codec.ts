// The ONE encoding every cache tier stores a value in: JSON, plus a tag for each built-in JSON
// flattens (`Date`, `bigint`, `Map`, `Set`, bytes, `URL`, `NaN`…). One codec is what makes a hit the same shape whichever rung answered it — and since
// every tier stores TEXT, no two readers ever share one mutable object. Lives here, not in
// `@ultimat3/query`'s cursor codec: query is tier 3, and this package is tier 1.

import { isJsonObject, logger, renderThrowable } from '@ultimat3/core';
import { CacheValueUnencodableError } from './errors';

/** The member that marks a tagged value. Only this codec writes it; an app's own is escaped. */
const TAG = '$x';
/** `$x`, `$$x`, `$$$x`…: an app key that could be read as a tag, written with one more `$`. */
const ESCAPABLE = /^\$+x$/;
/** What an escaped app key looks like on the way back: two or more `$`. */
const ESCAPED = /^\$\$+x$/;
const DIGITS = /^-?\d+$/;

/**
 * The deepest a cached value may nest. `JSON.parse` with a reviver recurses, and overflows the
 * stack somewhere between 5k and 20k levels that `JSON.stringify` wrote without complaint — so a
 * deeper value was stored and then unreadable on every hit until its TTL. Refused at the write.
 */
export const MAX_CACHE_VALUE_DEPTH = 512;

/**
 * The longest `bigint` a cached value may hold, in characters. `BigInt(text)` is super-linear: a
 * million digits throws a `RangeError`, 300k take over a second. 4096 is far past any column type
 * (`numeric` aside) and costs microseconds.
 */
export const MAX_CACHE_BIGINT_DIGITS = 4096;

/**
 * Prefixed to every text this codec writes. No JSON text starts with `x`, so an unmarked entry —
 * a Redis value written by a pod from before the codec — is read with plain `JSON.parse`, and app
 * data that happens to look like a tag (`{"$x":"bigint","v":"12"}`) or an escape (`$$x`) is
 * handed back exactly as it was stored, never revived or renamed.
 */
export const CACHE_CODEC_MARK = 'x1:';

/**
 * The mark of a text holding a tag newer than `CACHE_CODEC_MARK`'s four. A pod from before those
 * tags reads this as no JSON at all, so its Redis tier answers a miss and loads the real value;
 * under the mark it knows it would hand the app `{ $x, v }`. Written only when such a tag is.
 */
export const CACHE_BUILTIN_MARK = 'x2:';

type Tagged = { readonly [TAG]: string; readonly v: unknown };

/** The numbers JSON writes as `null` or `0`, as `Number()` reads them back. */
const UNWRITABLE_NUMBERS: ReadonlySet<unknown> = new Set(['NaN', 'Infinity', '-Infinity', '-0']);

/** Every view over an `ArrayBuffer`, each built back by `new <name>(buffer)`. */
const VIEW_NAMES: ReadonlySet<string> = new Set([
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
  'DataView',
]);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** `Uint8Array`, `RegExp`, `Error`… whatever its constructor is called; an app's class: `Object`. */
const builtinName = (value: object): string => Object.prototype.toString.call(value).slice(8, -1);

/** The tag of a value only `CACHE_BUILTIN_MARK` text carries, or `undefined` for any other. */
function tagBuiltin(raw: unknown): Tagged | undefined {
  if (typeof raw === 'number') {
    if (Object.is(raw, -0)) return { [TAG]: 'number', v: '-0' };
    return Number.isFinite(raw) ? undefined : { [TAG]: 'number', v: String(raw) };
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  if (ArrayBuffer.isView(raw)) {
    const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    // A `Buffer` is a `Uint8Array` with its own `toString('hex')`, which a caller may read.
    return {
      [TAG]: Buffer.isBuffer(raw) ? 'Buffer' : builtinName(raw),
      v: bytes.toString('base64'),
    };
  }
  if (raw instanceof ArrayBuffer) {
    return { [TAG]: 'ArrayBuffer', v: Buffer.from(raw).toString('base64') };
  }
  return raw instanceof URL ? { [TAG]: 'url', v: raw.href } : undefined;
}

/** The bytes back under the name they were written with, or `undefined` when they are not that. */
function untagBytes(tag: string, v: unknown): { readonly revived: unknown } | undefined {
  if (tag !== 'Buffer' && tag !== 'ArrayBuffer' && !VIEW_NAMES.has(tag)) return undefined;
  if (typeof v !== 'string' || v.length % 4 !== 0 || !BASE64.test(v)) return undefined;
  // Copied: a small `Buffer` is a window into a shared pool, at an offset a wider view refuses.
  const { buffer } = new Uint8Array(Buffer.from(v, 'base64'));
  if (tag === 'ArrayBuffer') return { revived: buffer };
  if (tag === 'Buffer') return { revived: Buffer.from(buffer) };
  const View = Reflect.get(globalThis, tag) as (new (
    of: ArrayBuffer,
  ) => object) &
    Partial<Record<'BYTES_PER_ELEMENT', number>>;
  return buffer.byteLength % (View.BYTES_PER_ELEMENT ?? 1) === 0
    ? { revived: new View(buffer) }
    : undefined;
}

function untagBuiltin(value: Record<string, unknown>): { readonly revived: unknown } | undefined {
  if (!isTagged(value)) return undefined;
  const { [TAG]: tag, v } = value;
  if (tag === 'undefined') return { revived: undefined };
  if (tag === 'number') return UNWRITABLE_NUMBERS.has(v) ? { revived: Number(v) } : undefined;
  if (tag === 'url') {
    return typeof v === 'string' && URL.canParse(v) ? { revived: new URL(v) } : undefined;
  }
  return untagBytes(tag, v);
}

const isTagged = (value: Record<string, unknown>): value is Record<string, unknown> & Tagged =>
  Object.keys(value).length === 2 && Object.hasOwn(value, 'v') && typeof value[TAG] === 'string';

/** Not lost: an app's object or class is its members, and JSON unboxes the other three. */
const KEPT: ReadonlySet<string> = new Set(['Object', 'Number', 'String', 'Boolean']);

/** Kinds already named by `warnLost` in this process. */
const LOST = new Set<string>();

/** Test seam: forget what this process warned about. Production never forgets. */
export const resetLossWarnings = (): void => {
  LOST.clear();
};

/**
 * Says once per kind that a hit answers `{}` where the miss answered an `Error`, a `RegExp`, a
 * `Promise`…: a built-in whose content no enumerable member holds. Still stored on this major, as
 * it always was. An app's own class is documented to come back as its plain members.
 */
function warnLost(raw: object, at: { readonly key: string; readonly tier: string }): void {
  const kind = builtinName(raw);
  if (KEPT.has(kind) || LOST.has(kind)) return;
  if (kind !== 'Error' && Object.keys(raw).length > 0) return;
  LOST.add(kind);
  logger.warn('cache.value.lossy', {
    code: 'X_CACHE_VALUE_UNENCODABLE',
    kind,
    ...at,
    cause: `a cached value holds a built-in (${kind}) no cache tier can store: the read that loads it answers the ${kind}, and every hit answers a plain object without its content; the next major refuses the write`,
    fix: `load: () => ({ name: value.name, text: String(value) }) — cache the fields the reader needs in place of the ${kind}`,
  });
}

/** A copy with every tag-shaped key given one more `$`, or the object itself when it has none. */
const escapeKeys = (value: Record<string, unknown>): Record<string, unknown> => {
  const keys = Object.keys(value);
  if (!keys.some((key) => ESCAPABLE.test(key))) return value;
  return Object.fromEntries(keys.map((key) => [ESCAPABLE.test(key) ? `$${key}` : key, value[key]]));
};

const unescapeKeys = (value: Record<string, unknown>): Record<string, unknown> => {
  const keys = Object.keys(value);
  if (!keys.some((key) => ESCAPED.test(key))) return value;
  return Object.fromEntries(
    keys.map((key) => [ESCAPED.test(key) ? key.slice(1) : key, value[key]]),
  );
};

const isPlain = (value: unknown): value is Record<string, unknown> =>
  isJsonObject(value) && Object.getPrototypeOf(value) === Object.prototype;

/**
 * `this[key]`, not `value`: `JSON.stringify` calls `Date#toJSON` BEFORE the replacer sees it, so
 * the argument is already a string — the holder still has the `Date`.
 */
function transform(holder: unknown, key: string, value: unknown, seen: Encoding): unknown {
  const raw =
    isJsonObject(holder) || Array.isArray(holder)
      ? (holder as Record<string, unknown>)[key]
      : value;
  // Nearly every node of a cached page: none of the built-ins below.
  if (value === raw && isPlain(value)) return escapeKeys(value);
  if (raw instanceof Date) {
    return { [TAG]: 'date', v: Number.isNaN(raw.getTime()) ? null : raw.toISOString() };
  }
  if (typeof raw === 'bigint') {
    const digits = raw.toString();
    if (digits.length > MAX_CACHE_BIGINT_DIGITS) {
      throw new CacheCodecLimit(
        `a bigint of ${digits.length} characters, over the ${MAX_CACHE_BIGINT_DIGITS} a cache holds`,
      );
    }
    return { [TAG]: 'bigint', v: digits };
  }
  if (raw instanceof Map) return { [TAG]: 'map', v: [...raw.entries()] };
  if (raw instanceof Set) return { [TAG]: 'set', v: [...raw] };
  // `undefined` as a member is dropped, which reads the same; in an array it was a `null`.
  const tagged =
    raw === undefined && Array.isArray(holder) ? { [TAG]: 'undefined', v: null } : tagBuiltin(raw);
  if (tagged !== undefined) {
    seen.builtin = true;
    return tagged;
  }
  if (!isJsonObject(value)) return value;
  // `value` is `raw` only when no `toJSON` answered for it.
  if (value === raw) warnLost(value, seen.at);
  return escapeKeys(value);
}

/** One `encodeCacheValue` call: where it writes, and whether it needed a newer tag. */
interface Encoding {
  readonly at: { readonly key: string; readonly tier: string };
  builtin: boolean;
}

/** A limit this codec refuses at, carried out of `JSON.stringify` to `encodeCacheValue`. */
class CacheCodecLimit {
  constructor(readonly reason: string) {}
}

/**
 * A replacer that knows how deep it is: every container it hands back is filed under its depth,
 * and `JSON.stringify` calls it with that container as `this` for each member — one map lookup
 * per node, no second walk. A cycle never reaches the cap: `JSON.stringify` refuses it first.
 */
const replacerWithDepth = (
  seen: Encoding,
): ((this: unknown, key: string, value: unknown) => unknown) => {
  const depths = new WeakMap<object, number>();
  return function replace(this: unknown, key: string, value: unknown): unknown {
    const out = transform(this, key, value, seen);
    if (typeof out !== 'object' || out === null) return out;
    const depth = (typeof this === 'object' && this !== null ? (depths.get(this) ?? 0) : 0) + 1;
    if (depth > MAX_CACHE_VALUE_DEPTH) {
      throw new CacheCodecLimit(
        `nested deeper than the ${MAX_CACHE_VALUE_DEPTH} levels a cache reads back`,
      );
    }
    depths.set(out, depth);
    return out;
  };
};

const isEntryList = (value: unknown): value is [unknown, unknown][] =>
  Array.isArray(value) && value.every((entry) => Array.isArray(entry) && entry.length === 2);

/** The tagged value back, or `undefined` when `value` is not one this codec wrote. */
const untag = (value: Record<string, unknown>): { readonly revived: unknown } | undefined => {
  if (!isTagged(value)) return undefined;
  const { v } = value;
  switch (value[TAG]) {
    case 'date':
      return v === null || typeof v === 'string'
        ? { revived: new Date(v ?? Number.NaN) }
        : undefined;
    case 'bigint':
      // Length first: text past the cap was not written by `encodeCacheValue`, and `BigInt` on it
      // is the expensive call.
      return typeof v === 'string' && v.length <= MAX_CACHE_BIGINT_DIGITS && DIGITS.test(v)
        ? { revived: BigInt(v) }
        : undefined;
    case 'map':
      return isEntryList(v) ? { revived: new Map(v) } : undefined;
    case 'set':
      return Array.isArray(v) ? { revived: new Set(v) } : undefined;
    default:
      return undefined;
  }
};

/** Bottom-up, so a tagged value's members are already revived when the tag itself is read. */
const revive = (_key: string, value: unknown): unknown => {
  if (!isJsonObject(value)) return value;
  const tagged = untag(value);
  return tagged === undefined ? unescapeKeys(value) : tagged.revived;
};

/** `revive`, for text that may hold the newer tags. */
const reviveBuiltins = (key: string, value: unknown): unknown => {
  // A reviver answering `undefined` DELETES the element, so an array it did that to has a hole.
  if (Array.isArray(value)) return Array.from(value);
  const tagged = isJsonObject(value) ? untagBuiltin(value) : undefined;
  return tagged === undefined ? revive(key, value) : tagged.revived;
};

/**
 * `payload` as the text a tier stores, marked with `CACHE_CODEC_MARK`, or `CACHE_BUILTIN_MARK` when
 * it holds a tag older readers do not know. A cycle, a throwing
 * `toJSON`, nesting past `MAX_CACHE_VALUE_DEPTH` or a bigint past `MAX_CACHE_BIGINT_DIGITS` is
 * `X_CACHE_VALUE_UNENCODABLE`, naming the key and the tier: what is written is always readable.
 */
export function encodeCacheValue(payload: unknown, at: { key: string; tier: string }): string {
  const seen: Encoding = { at, builtin: false };
  try {
    // `?? 'null'`: a top-level `undefined` or function is no JSON text at all.
    const json = JSON.stringify(payload, replacerWithDepth(seen)) ?? 'null';
    return `${seen.builtin ? CACHE_BUILTIN_MARK : CACHE_CODEC_MARK}${json}`;
  } catch (error) {
    const reason = error instanceof CacheCodecLimit ? error.reason : renderThrowable(error);
    throw new CacheValueUnencodableError({ ...at, reason });
  }
}

/**
 * The inverse. Marked text is revived — only an object of exactly `{ $x, v }` with a tag this
 * codec knows. Unmarked text predates the codec and is plain `JSON.parse`. Throws what
 * `JSON.parse` throws; a tier reading text it did not write decides what a corrupt entry means.
 */
export function decodeCacheValue(text: string): unknown {
  if (text.startsWith(CACHE_CODEC_MARK)) {
    return JSON.parse(text.slice(CACHE_CODEC_MARK.length), revive);
  }
  if (text.startsWith(CACHE_BUILTIN_MARK)) {
    return JSON.parse(text.slice(CACHE_BUILTIN_MARK.length), reviveBuiltins);
  }
  return JSON.parse(text);
}

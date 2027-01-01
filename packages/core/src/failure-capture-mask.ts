// Single responsibility: what a failure bundle may keep of a value — every key the app declared
// secret (`redactKeys`), every `Secret` and every field a schema already masked, replaced by
// `REDACTED` and LISTED by path, so `x repro` can say which fields it had to invent.

import { isRedactedKey } from './logger';
import { describeBytes, INVALID_DATE, UNREADABLE } from './logger-redact';
import {
  appendRedactionPath,
  EMPTY_REDACTION_PATH,
  type RedactionPath,
  redactedScalar,
  redactedValue,
} from './redact-values';
import { isSecret, REDACTED } from './secret';

/** Deep enough for any input that is a request and not a document; past it the subtree is cut. */
const MAX_DEPTH = 8;

export interface CapturedValue {
  readonly value: unknown;
  /** Dotted paths (`card.pan`, `items[]`) whose value is `REDACTED` in `value`. */
  readonly masked: readonly string[];
}

const join = (at: string, key: string): string => (at === '' ? key : `${at}.${key}`);

/**
 * TOTAL, as the log line's own walk is: a throw here leaves the read being recorded, a 500 only a
 * captured request answers. What cannot be read says so in its place, and what is beside it is kept.
 */
function walk(
  value: unknown,
  at: string,
  path: RedactionPath,
  depth: number,
  masked: string[],
): unknown {
  try {
    return walked(value, at, path, depth, masked);
  } catch {
    return UNREADABLE;
  }
}

/** A field as it is read: a getter's throw is that field's, never the record's or the list's. */
function fieldOf(source: object, key: string | number): unknown {
  try {
    return (source as Record<string | number, unknown>)[key];
  } catch {
    return UNREADABLE;
  }
}

function walked(
  value: unknown,
  at: string,
  path: RedactionPath,
  depth: number,
  masked: string[],
): unknown {
  const noted = (kept: unknown): unknown => {
    if (kept === REDACTED) masked.push(at === '' ? '(the value)' : at);
    return kept;
  };
  if (value === REDACTED || isSecret(value)) return noted(REDACTED);
  // A bundle is replayed by `x repro` and shown in the dashboard: the app's value patterns apply.
  if (typeof value === 'string' || typeof value === 'number') {
    return noted(redactedScalar(value, path));
  }
  // JSON-safe is the promise: a bundle holding a bigint could not be stored at all.
  if (typeof value === 'bigint') return noted(redactedValue(String(value), path, 'number'));
  // JSON has no function, and a `toJSON` kept on the copy would be asked for the record before it was masked.
  if (typeof value === 'function') return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) {
    const text = Number.isNaN(value.getTime()) ? INVALID_DATE : value.toISOString();
    return walk(text, at, path, depth, masked);
  }
  if (ArrayBuffer.isView(value)) return walk(describeBytes(value), at, path, depth, masked);
  if (depth >= MAX_DEPTH) return '[depth-limit]';
  if (Array.isArray(value)) {
    // By index and not `map`, which reads the entry itself, before anything here could catch.
    return Array.from({ length: value.length }, (_, index) =>
      walk(fieldOf(value, index), `${at}[]`, appendRedactionPath(path, index), depth + 1, masked),
    );
  }
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    const next = join(at, key);
    const maskedByKey = isRedactedKey(key);
    const kept = walk(
      maskedByKey ? REDACTED : fieldOf(source, key),
      next,
      maskedByKey ? path : appendRedactionPath(path, key),
      depth + 1,
      masked,
    );
    // `defineProperty`, never assignment: an input key named `__proto__` must stay a key.
    Object.defineProperty(out, key, {
      value: kept,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * A JSON-safe copy of `value` with every secret masked and listed. `value` may already carry
 * `REDACTED` where a schema's `.sensitive()` masked it (`maskSensitive`); those are listed too.
 * Paths are deduplicated: one masked field in every element of a list is one path, `items[].pan`.
 */
export function captureValue(value: unknown): CapturedValue {
  const masked: string[] = [];
  const kept = walk(value, '', EMPTY_REDACTION_PATH, 0, masked);
  return { value: kept, masked: [...new Set(masked)] };
}

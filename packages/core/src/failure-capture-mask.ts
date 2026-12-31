// Single responsibility: what a failure bundle may keep of a value — every key the app declared
// secret (`redactKeys`), every `Secret` and every field a schema already masked, replaced by
// `REDACTED` and LISTED by path, so `x repro` can say which fields it had to invent.

import { isRedactedKey } from './logger';
import { describeBytes, INVALID_DATE } from './logger-redact';
import {
  appendRedactionPath,
  EMPTY_REDACTION_PATH,
  type RedactionPath,
  redactedScalar,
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

function walk(
  value: unknown,
  at: string,
  path: RedactionPath,
  depth: number,
  masked: string[],
): unknown {
  if (value === REDACTED || isSecret(value)) {
    masked.push(at === '' ? '(the value)' : at);
    return REDACTED;
  }
  // A bundle is replayed by `x repro` and shown in the dashboard: the app's value patterns apply.
  if (typeof value === 'string' || typeof value === 'number') {
    const kept = redactedScalar(value, path);
    if (kept === REDACTED) masked.push(at === '' ? '(the value)' : at);
    return kept;
  }
  // JSON-safe is the promise: a bundle holding a bigint could not be stored at all, and an invalid
  // Date threw out of the read being recorded, a 500 only a captured request answered.
  if (typeof value === 'bigint') return walk(String(value), at, path, depth, masked);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) {
    const text = Number.isNaN(value.getTime()) ? INVALID_DATE : value.toISOString();
    return walk(text, at, path, depth, masked);
  }
  if (ArrayBuffer.isView(value)) return walk(describeBytes(value), at, path, depth, masked);
  if (depth >= MAX_DEPTH) return '[depth-limit]';
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      walk(entry, `${at}[]`, appendRedactionPath(path, index), depth + 1, masked),
    );
  }
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    const next = join(at, key);
    const maskedByKey = isRedactedKey(key);
    const kept = walk(
      maskedByKey ? REDACTED : source[key],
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

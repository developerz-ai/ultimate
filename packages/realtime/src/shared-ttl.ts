// Single responsibility: how long the shared set may be asked to keep a key. One rule for the bus that
// has a stream to ask, and refuses (`nats-kv.ts`), and the one in the heap, which would keep anything
// and says what the other refuses (`fanout-portable.ts`).

import { POSITION_KEY_PREFIX, POSITION_RETENTION_MS } from './channel-position';

/** Member TTL. A client heartbeats at a third of it, so one lost beat is never a false leave. */
export const DEFAULT_PRESENCE_TTL_MS = 30_000;

/** A bucket made for a shorter presence TTL keeps its keys this long all the same. */
const MIN_BUCKET_AGE_MS = 60_000;

/** The `max_age` a bucket is created with, for the longest TTL it is made for. */
export const bucketAgeMs = (ttlMs: number): number => Math.max(ttlMs, MIN_BUCKET_AGE_MS);

/** Device state predates the presence guard. Match only the canonical internal keys. */
export function isDeviceKey(key: string): boolean {
  const prefix = /^device\.(?:open\.|nodes\.)?/.exec(key)?.[0];
  if (prefix === undefined) return false;
  const suffix = key.slice(prefix.length);
  try {
    const value: unknown = JSON.parse(suffix);
    const matches =
      prefix === 'device.'
        ? Array.isArray(value) &&
          value.length === 3 &&
          value.every((item) => typeof item === 'string')
        : typeof value === 'string';
    return matches && JSON.stringify(value) === suffix;
  } catch {
    return false;
  }
}

/** The longest TTL for `key` that the buckets this app's own boot makes would take. */
export function longestTtlMs(key: string, presenceTtlMs: number): number {
  if (isDeviceKey(key)) return Number.POSITIVE_INFINITY;
  return bucketAgeMs(key.startsWith(POSITION_KEY_PREFIX) ? POSITION_RETENTION_MS : presenceTtlMs);
}

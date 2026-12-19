// Single responsibility: what the development issuer remembers between two requests — capped and
// expiring, because `x dev` stays up for days and anyone on the LAN can open its authorize URL.

import type { Clock } from '@ultimat3/core';

/** Entries one store holds before the oldest goes: far past one developer, far below a leak. */
export const OIDC_DEV_STORE_MAX = 1_000;

export interface OidcDevStore<T> {
  /** Remembers `value`, first dropping what expired and, at the cap, the oldest entry. */
  put(key: string, value: T): void;
  /** The live entry, or `undefined` once it expired or was dropped. */
  get(key: string): T | undefined;
  /** `get`, and the entry is gone whatever it answered: a single-use code. */
  take(key: string): T | undefined;
}

/**
 * Insertion order is expiry order — one `ttlMs` for every entry — so both trims stop early. Read on
 * the MONOTONIC clock: a wall clock stepped back would make a newer entry expire before the oldest.
 */
export function oidcDevStore<T>(clock: Clock, ttlMs: number): OidcDevStore<T> {
  const held = new Map<string, { readonly value: T; readonly until: number }>();
  const now = (): number => clock.monotonic();
  const get = (key: string): T | undefined => {
    const entry = held.get(key);
    return entry === undefined || entry.until <= now() ? undefined : entry.value;
  };
  return {
    put(key, value) {
      const at = now();
      for (const [oldest, entry] of held) {
        if (entry.until > at && held.size < OIDC_DEV_STORE_MAX) break;
        held.delete(oldest);
      }
      held.set(key, { value, until: at + ttlMs });
    },
    get,
    take(key) {
      const value = get(key);
      held.delete(key);
      return value;
    },
  };
}

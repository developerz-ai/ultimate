// Single responsibility: one slot of a limiter's budget, asked of the lease store — and the three
// answers it can end on, because the store gives only two. `acquire` says "no" both for a budget
// that is used up and for a slot another worker took a moment sooner; only the holders tell them
// apart, and a run put off for a budget nobody had spent waited out the whole window.

import type { Random } from '@ultimat3/core';
import { backoffDelay } from '@ultimat3/core';
import type { HeldLease, LeaseStore } from './leases';

/**
 * How often a contended grant is asked for. A lost race means another start was admitted, so each
 * round shrinks the crowd; past the bound the run is put off a second, never the window.
 */
export const GRANT_TRIES = 32;

/** The longest wait between two tries: a grant is one short statement, so the crowd turns over fast. */
const LONGEST_WAIT_MS = 32;

export type Grant =
  | { readonly outcome: 'granted'; readonly lease: HeldLease }
  /** Every slot is held: `holders` are who by. */
  | { readonly outcome: 'spent'; readonly holders: readonly string[] }
  /** Slots are free, and every one this run reached for went to somebody else. */
  | { readonly outcome: 'contended' };

/**
 * Full jitter, so a crowd that lost one race together does not run the next one together too: the
 * store hands out the LOWEST free slot, and workers asking in step all ask for the same one.
 */
const pause = (tries: number, random: Random): Promise<void> =>
  new Promise((resolve) => {
    const delay = { attempt: tries, base: 2, max: LONGEST_WAIT_MS, jitter: 'full' } as const;
    setTimeout(resolve, backoffDelay({ ...delay, random }));
  });

export async function grant(
  store: LeaseStore,
  key: string,
  limit: number,
  ttlMs: number,
  holder: string,
  random: Random = Math.random,
): Promise<Grant> {
  for (let tries = 1; ; tries += 1) {
    const lease = await store.acquire(key, limit, ttlMs, holder);
    if (lease !== undefined) return { outcome: 'granted', lease };
    const holders = await store.holders(key);
    if (holders.length >= limit) return { outcome: 'spent', holders };
    if (tries >= GRANT_TRIES) return { outcome: 'contended' };
    await pause(tries, random);
  }
}

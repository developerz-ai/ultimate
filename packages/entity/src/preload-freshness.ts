// Single responsibility: when a preloaded row stops being worth serving for a reason this request
// did not cause. Its own writes are counted in `jit-preload.ts`; another process's are not visible
// here at all, so a job that polled a row with `findById` read the first answer until its attempt
// ended. Three signals bound that: a cache bust, the end of a transaction, and age.

import { subscribe, subscribed } from '@ultimat3/core';
import { currentTx } from '@ultimat3/db';
import { entityNow } from './clock';

/**
 * How long a preloaded row may be served, by the context's own clock. A page's loop is over in
 * milliseconds and is what the preload is for; a poll waits longer than this between two reads.
 * Long enough that a loaded machine never splits a loop's one statement into two.
 */
export const MAX_PRELOAD_AGE_MS = 5_000;

/**
 * The same, once some OTHER request or process has busted a cache tag since. Not zero: a busy
 * server busts many times a second and a tag need not name its table (`tag.post`, `posts`), so
 * dropping every page at every bust would send each loop back to one statement per row.
 */
export const MAX_AGE_AFTER_BUST_MS = 250;

/** Every cache bust this process ran or was told of: some row somewhere has just been rewritten. */
let busts = 0;
let watching = false;

/**
 * On the first bucket, never at import: an app that reads no page subscribes to nothing. Once per
 * process, and once more when `resetInstrumentation()`, a test's, has dropped it: the flag alone
 * went on saying it was there, and no bust was heard by any suite after that one.
 *
 * `forget` drops what the request that ran the bust itself preloaded, at once: it is saying that
 * something it just did changed rows, a raw statement's included.
 */
const watchBusts = (forget: () => void): void => {
  if (watching && subscribed('cache.invalidate')) return;
  watching = true;
  subscribe('cache.invalidate', () => {
    busts += 1;
    forget();
  });
};

/** What a bucket remembers of the moment it was opened. */
export interface Opened {
  readonly at: number;
  readonly busts: number;
}

export const openedNow = (forget: () => void): Opened => {
  watchBusts(forget);
  return { at: entityNow().getTime(), busts };
};

/** Whether rows read when `opened` was taken may still be served. A clock set back never may. */
export const isFresh = (opened: Opened): boolean => {
  const age = entityNow().getTime() - opened.at;
  return age >= 0 && age < (opened.busts === busts ? MAX_PRELOAD_AGE_MS : MAX_AGE_AFTER_BUST_MS);
};

/** Whether the request's last repository call ran inside a transaction. */
export interface TransactionTrail {
  inTransaction: boolean;
}

/**
 * Called on every read this file's caller serves or indexes. `true` when the transaction the last
 * one ran in has ended: what a page held from before it was read before whatever it did — a raw
 * statement included, which counts as no write here — or saw a snapshot that is gone.
 */
export const transactionEnded = (trail: TransactionTrail): boolean => {
  const inside = currentTx() !== undefined;
  const ended = trail.inTransaction && !inside;
  trail.inTransaction = inside;
  return ended;
};

// Single responsibility: when a preloaded row stops being worth serving for a reason this request
// did not cause. Its own writes are counted in `jit-preload.ts`; another process's are not visible
// here at all, so a job that polled a row with `findById` read the first answer until its attempt
// ended.
//
// Three signals bound that: a cache bust, the end of a transaction, and age. A cache fill asks more
// (`mayFill`): its answer is served to everyone, for the entry's whole lease.

import { asyncContext, subscribe, subscribed } from '@ultimat3/core';
import { currentTx, readsPrimary } from '@ultimat3/db';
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

/** The moment before rows were read. */
export interface Moment {
  /** Which of two moments of this process came first: a clock's milliseconds tie. */
  readonly order: number;
  /** Read from the primary. A standby may not have replayed the write behind the last bust. */
  readonly primary: boolean;
}

let moments = 0;

export const momentNow = (): Moment => {
  moments += 1;
  return { order: moments, primary: readsPrimary() };
};

/** What a bucket remembers of the moment it was opened. */
export interface Opened extends Moment {
  readonly at: number;
  readonly busts: number;
}

export const openedNow = (forget: () => void): Opened => {
  watchBusts(forget);
  return { ...momentNow(), at: entityNow().getTime(), busts };
};

/** One answer made while an entry is filled, and those it is made for. */
interface Answer {
  /** `Moment.order` of the oldest thing in it so far. */
  oldest: number;
  readonly outer: Answer | undefined;
}

interface Filling {
  /** Nothing older may be part of the entry. */
  readonly began: number;
  readonly answer: Answer | undefined;
}

const filling = asyncContext<Filling>('a cache fill');

/**
 * `load`, whose answer is stored for everyone: made of no row read before `began`. One inside another
 * is part of its answer too, so it takes none the outer may not.
 */
export const cacheFill = <T>(began: number, load: () => T): T => {
  const held = filling.get();
  return filling.run({ began: Math.max(began, held?.began ?? began), answer: held?.answer }, load);
};

/** What an answer made here is no older than: the fill it is made in. Outside one, 0: of any age. */
export const madeHere = (): Moment => ({
  order: filling.get()?.began ?? 0,
  primary: readsPrimary(),
});

/** Something read at `order` is part of every answer being made here. */
export const usedFrom = (order: number): void => {
  for (let at = filling.get()?.answer; at !== undefined; at = at.outer) {
    at.oldest = Math.min(at.oldest, order);
  }
};

/**
 * `run`, and how old its answer is, which is known once it has settled: when it was started, or the
 * oldest thing it used. Another fill that began later than this one may still take it by that.
 */
export const answered = <T>(
  run: () => T,
): { readonly answer: T; readonly madeAt: () => Moment } => {
  const held = filling.get();
  const made = madeHere();
  // Outside a fill what it uses is not followed, and may be of any age.
  if (held === undefined) return { answer: run(), madeAt: () => made };
  const own: Answer = { oldest: momentNow().order, outer: held.answer };
  return {
    answer: filling.run({ began: held.began, answer: own }, run),
    madeAt: () => ({ ...made, order: own.oldest }),
  };
};

/**
 * Whether what was read, or made, at `read` may be part of the answer being made, which it then is.
 * Always, outside a fill.
 */
export const mayFill = (read: Moment): boolean => {
  const began = filling.get()?.began;
  if (began === undefined) return true;
  if (read.order < began || !(read.primary || !readsPrimary())) return false;
  usedFrom(read.order);
  return true;
};

/** Whether rows read when `opened` was taken may still be served. A clock set back never may. */
export const isFresh = (opened: Opened): boolean => {
  if (!mayFill(opened)) return false;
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

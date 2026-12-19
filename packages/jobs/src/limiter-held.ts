// Which `limiter()`s the code in progress already holds an admission for: a `job({ limiter })`
// body, or an outer `withLimiter`. A nested `withLimiter` of a held limiter reuses that admission —
// a second slot would refuse its own holder (`X_RATE_LIMITED`, deferred uncounted, forever).
//
// But ONE nested call at a time: parallel siblings queue for it, so a fan-out never runs N vendor
// calls under one slot and one rate stamp — and never refuses the slot's own holder either.

import { asyncContext } from '@ultimat3/core';
import type { JobLimiter } from './limiter';

/** One nested call on a lent admission: queued, then running, until its body settles. */
interface Borrow {
  /** The admission it is queued on, until its turn comes; then `undefined`. */
  waitingOn: HeldAdmission | undefined;
  /** The borrows it runs inside, outermost first: they settle only after it does. */
  readonly within: readonly Borrow[];
}

/** One holder's admission, lent to one nested call at a time; `turn` settles when it is free. */
interface HeldAdmission {
  turn: Promise<void>;
  /** Closed once the holder's body settled: a later call is no longer covered by its slot. */
  open: boolean;
  /** The borrows accepted and not yet settled, in turn order. */
  readonly queue: Borrow[];
}

interface Holding {
  readonly admissions: ReadonlyMap<JobLimiter, HeldAdmission>;
  readonly within: readonly Borrow[];
}

const held = asyncContext<Holding>('the held limiters');

/** Every borrow still queued, across limiters: the edges a wait cycle would run along. */
const waiting = new Set<Borrow>();

/**
 * Run `fn` as a holder of `limiter`: nested calls inside may borrow this admission. Settles only
 * once every borrow it accepted has: the slot stays this holder's until no call runs on it, even
 * when `Promise.all` rejected on a first failure with a sibling still in flight.
 */
export function whileHolding<T>(limiter: JobLimiter, fn: () => Promise<T>): Promise<T> {
  return holding(limiter, fn, held.get()?.within ?? []);
}

/** `whileHolding`, inside the borrows `within`: what a nested holder is. */
async function holding<T>(
  limiter: JobLimiter,
  fn: () => Promise<T>,
  within: readonly Borrow[],
): Promise<T> {
  const admission: HeldAdmission = { turn: Promise.resolve(), open: true, queue: [] };
  const admissions = new Map([...(held.get()?.admissions ?? []), [limiter, admission]]);
  try {
    return await held.run({ admissions, within }, fn);
  } finally {
    admission.open = false;
    await admission.turn;
  }
}

/**
 * Would `borrow`, queued behind everything on `admission`, wait on itself? Each borrow ahead
 * settles only after every borrow running inside it, and one of those still queued waits on the
 * borrows ahead of IT: a path back to `borrow` or a borrow it runs inside is a cycle.
 */
const closesCycle = (borrow: Borrow, admission: HeldAdmission): boolean => {
  const mine = new Set([borrow, ...borrow.within]);
  const ahead = [...admission.queue];
  const seen = new Set<Borrow>();
  for (let next = ahead.pop(); next !== undefined; next = ahead.pop()) {
    if (mine.has(next)) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    for (const other of waiting) {
      if (other !== next && !other.within.includes(next)) continue;
      const queue = other.waitingOn?.queue ?? [];
      ahead.push(...queue.slice(0, queue.indexOf(other)));
    }
  }
  return false;
};

/**
 * `body` on the held admission of `limiter`, or `undefined` when this code holds none — or holds
 * one whose wait would close a cycle with a sibling's, so the caller admits it afresh instead. Lent
 * to a sibling still in flight, it WAITS its turn: queued synchronously, so calls started in one
 * tick run in call order, one at a time, each after the one before settles (fulfilled or not).
 */
export function onHeldAdmission<T>(
  limiter: JobLimiter,
  body: () => Promise<T>,
): Promise<T> | undefined {
  const outer = held.get();
  const admission = outer?.admissions.get(limiter);
  if (outer === undefined || admission === undefined || !admission.open) return undefined;
  const borrow: Borrow = { waitingOn: admission, within: outer.within };
  if (closesCycle(borrow, admission)) return undefined;
  const before = admission.turn;
  let handBack = (): void => undefined;
  admission.turn = new Promise<void>((done) => (handBack = done));
  admission.queue.push(borrow);
  waiting.add(borrow);
  const run = async (): Promise<T> => {
    try {
      await before;
      waiting.delete(borrow);
      borrow.waitingOn = undefined;
      // The borrower is itself a holder: its own nested calls borrow from it in turn.
      return await holding(limiter, body, [...outer.within, borrow]);
    } finally {
      waiting.delete(borrow);
      admission.queue.splice(admission.queue.indexOf(borrow), 1);
      handBack();
    }
  };
  return run();
}

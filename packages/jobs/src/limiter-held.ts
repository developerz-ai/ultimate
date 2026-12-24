// Which `limiter()`s the code in progress already holds an admission for: a `job({ limiter })`
// body, or an outer `withLimiter`. A nested `withLimiter` of a held limiter reuses that admission —
// a second slot would refuse its own holder (`X_RATE_LIMITED`, deferred uncounted, forever).
//
// But ONE nested call at a time: parallel siblings queue for it, so a fan-out never runs N vendor
// calls under one slot and one rate stamp — and never refuses the slot's own holder either.
//
// A nested call is waited for until it settles OR its job gives up on it. `stepTimeout` ends a step
// whose body never reads its signal; a holder that went on waiting for that body kept the whole run
// from settling, and the fleet's slot with it, for the life of the process.

import { asyncContext } from '@ultimat3/core';
import type { JobLimiter } from './limiter';
import { onGivenUp, refuseIfOver } from './step-scope';

/** One nested call on a lent admission: queued, then running, until its body settles. */
interface Borrow {
  /** Still queued for its turn: it waits on `ahead`. */
  queued: boolean;
  settled: boolean;
  /** The borrow queued just before it on the same admission, until its own turn comes. */
  ahead: Borrow | undefined;
  /** The borrows it runs inside, outermost first: they settle only after it does. */
  readonly within: readonly Borrow[];
  /** The borrows still queued somewhere inside it: it settles only after each of them. */
  readonly inside: Set<Borrow>;
}

/** One holder's admission, lent to one nested call at a time; `turn` settles when it is free. */
interface HeldAdmission {
  turn: Promise<void>;
  /** Closed once the holder's body settled: a later call is no longer covered by its slot. */
  open: boolean;
  /** The borrow queued last, whose settling frees the admission. */
  last: Borrow | undefined;
}

interface Holding {
  readonly admissions: ReadonlyMap<JobLimiter, HeldAdmission>;
  readonly within: readonly Borrow[];
}

const held = asyncContext<Holding>('the held limiters');

/**
 * Run `fn` as a holder of `limiter`: nested calls inside may borrow this admission. Settles only
 * once every borrow it accepted has: the slot stays this holder's until no call runs on it, even
 * when `Promise.all` rejected on a first failure with a sibling still in flight. A borrow whose
 * step or run timed out counts as settled, whatever its body does.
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
  const admission: HeldAdmission = { turn: Promise.resolve(), open: true, last: undefined };
  const admissions = new Map([...(held.get()?.admissions ?? []), [limiter, admission]]);
  try {
    return await held.run({ admissions, within }, fn);
  } finally {
    admission.open = false;
    await admission.turn;
  }
}

/**
 * Would `borrow` wait on itself? It waits on `ahead`; a queued borrow waits on the one ahead of it,
 * and any borrow on each one still queued inside it. A path back to `borrow` or a borrow it runs
 * inside is a cycle. Every edge is direct, so the walk visits each pending borrow at most once.
 */
const closesCycle = (borrow: Borrow): boolean => {
  const { ahead } = borrow;
  if (ahead === undefined) return false;
  // Every borrow `borrow` runs inside already waits on `ahead` (it runs inside them too), and the
  // wait graph has no cycle: no path from `ahead` can reach them. The fan-out's common case.
  if (borrow.within.every((around) => ahead.within.includes(around))) return false;
  const mine = new Set([borrow, ...borrow.within]);
  const next: Borrow[] = [ahead];
  const seen = new Set<Borrow>();
  for (let at = next.pop(); at !== undefined; at = next.pop()) {
    if (mine.has(at)) return true;
    if (seen.has(at)) continue;
    seen.add(at);
    if (at.queued && at.ahead !== undefined && !at.ahead.settled) next.push(at.ahead);
    for (const nested of at.inside) next.push(nested);
  }
  return false;
};

/**
 * `body` on the held admission of `limiter`, or `undefined` when this code holds none — or holds
 * one whose wait would close a cycle with a sibling's, so the caller admits it afresh instead. Lent
 * to a sibling still in flight, it WAITS its turn: queued synchronously, so calls started in one
 * tick run in call order, one at a time, each after the one before settles (fulfilled or not).
 * Its step or attempt over while it waits, its turn passes and `body` never starts: the retry makes
 * that call, and this one late would be the second.
 */
export function onHeldAdmission<T>(
  limiter: JobLimiter,
  body: () => Promise<T>,
): Promise<T> | undefined {
  const outer = held.get();
  const admission = outer?.admissions.get(limiter);
  if (outer === undefined || admission === undefined || !admission.open) return undefined;
  const last = admission.last;
  const borrow: Borrow = {
    queued: true,
    settled: false,
    ahead: last === undefined || last.settled ? undefined : last,
    within: outer.within,
    inside: new Set(),
  };
  if (closesCycle(borrow)) return undefined;
  const before = admission.turn;
  let handBack = (): void => undefined;
  admission.turn = new Promise<void>((done) => (handBack = done));
  admission.last = borrow;
  // Running, it waits on no one ahead: dropping the edge also lets a settled chain be collected.
  const started = () => {
    borrow.queued = false;
    borrow.ahead = undefined;
    for (const around of borrow.within) around.inside.delete(borrow);
  };
  for (const around of borrow.within) around.inside.add(borrow);
  const settle = (): void => {
    borrow.settled = true;
    handBack();
  };
  // Never while it is queued: the turn is not its own to hand on, and the next in line would start
  // beside the call still ahead of both.
  const letGo = (): void => {
    if (!borrow.queued) settle();
  };
  const run = async (): Promise<T> => {
    const unhear = onGivenUp(letGo);
    try {
      await before;
      started();
      refuseIfOver();
      // The borrower is itself a holder: its own nested calls borrow from it in turn.
      return await holding(limiter, body, [...outer.within, borrow]);
    } finally {
      unhear();
      started();
      settle();
    }
  };
  return run();
}

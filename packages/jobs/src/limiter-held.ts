// Which `limiter()`s the code in progress already holds an admission for: a `job({ limiter })`
// body, or an outer `withLimiter`. A nested `withLimiter` of a held limiter reuses that admission —
// a second slot would refuse its own holder (`X_RATE_LIMITED`, deferred uncounted, forever).
//
// But ONE nested call at a time: parallel siblings queue for it, so a fan-out never runs N vendor
// calls under one slot and one rate stamp — and never refuses the slot's own holder either.

import { asyncContext } from '@ultimat3/core';
import type { JobLimiter } from './limiter';

/** One holder's admission, lent to one nested call at a time; `turn` settles when it is free. */
interface HeldAdmission {
  turn: Promise<void>;
}

const held = asyncContext<ReadonlyMap<JobLimiter, HeldAdmission>>('the held limiters');

/** Run `fn` as a holder of `limiter`: nested calls inside may borrow this admission. */
export function whileHolding<T>(limiter: JobLimiter, fn: () => T): T {
  const outer = held.get();
  return held.run(new Map([...(outer ?? []), [limiter, { turn: Promise.resolve() }]]), fn);
}

/**
 * `body` on the held admission of `limiter`, or `undefined` when this code holds none. Lent to a
 * sibling still in flight, it WAITS its turn: queued synchronously, so calls started in one tick
 * run in call order, one at a time, each after the one before settles (fulfilled or not).
 */
export function onHeldAdmission<T>(
  limiter: JobLimiter,
  body: () => Promise<T>,
): Promise<T> | undefined {
  const admission = held.get()?.get(limiter);
  if (admission === undefined) return undefined;
  const before = admission.turn;
  let handBack = (): void => undefined;
  admission.turn = new Promise<void>((done) => (handBack = done));
  const run = async (): Promise<T> => {
    await before;
    try {
      // The borrower is itself a holder: its own nested calls borrow from it in turn.
      return await whileHolding(limiter, body);
    } finally {
      handBack();
    }
  };
  return run();
}

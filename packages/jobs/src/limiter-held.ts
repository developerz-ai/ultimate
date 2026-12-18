// Which `limiter()`s the code in progress already holds an admission for: a `job({ limiter })`
// body, or an outer `withLimiter`. A nested `withLimiter` of a held limiter reuses that admission —
// a second slot would refuse its own holder (`X_RATE_LIMITED`, deferred uncounted, forever).
//
// But ONE nested call at a time: parallel siblings each take their own, so a fan-out cannot run N
// vendor calls under one slot and one rate stamp.

import { asyncContext } from '@ultimat3/core';
import type { JobLimiter } from './limiter';

/** One holder's admission, lent to at most one nested call at a time. */
interface HeldAdmission {
  lent: boolean;
}

const held = asyncContext<ReadonlyMap<JobLimiter, HeldAdmission>>('the held limiters');

/** Run `fn` as a holder of `limiter`: nested calls inside may borrow this admission. */
export function whileHolding<T>(limiter: JobLimiter, fn: () => T): T {
  const outer = held.get();
  return held.run(new Map([...(outer ?? []), [limiter, { lent: false }]]), fn);
}

/**
 * `body` on the held admission of `limiter`, or `undefined` when there is none to borrow — not
 * held here, or already lent to a sibling still in flight. Borrowed synchronously, so two calls
 * started in one tick never both borrow it.
 */
export function onHeldAdmission<T>(
  limiter: JobLimiter,
  body: () => Promise<T>,
): Promise<T> | undefined {
  const admission = held.get()?.get(limiter);
  if (admission === undefined || admission.lent) return undefined;
  admission.lent = true;
  const run = async (): Promise<T> => {
    try {
      // The borrower is itself a holder: its own nested calls borrow from it in turn.
      return await whileHolding(limiter, body);
    } finally {
      admission.lent = false;
    }
  };
  return run();
}

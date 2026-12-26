// A wait on something other code of this process makes true, under a bound on the `clock` port: the
// steps an unwind gives time to land (`steps-unwind.ts`), the ones an attempt still has running when
// its body is over (`steps-in-flight.ts`), a record on its way to the store (`steps-order.ts`).

import { ambientClock, MAX_TIMER_MS } from '@ultimat3/core';
import { systemClock } from '@ultimat3/core/adapter';

/** Turns of the event loop what is waited for gets on a clock whose own time takes none. */
const SETTLE_TURNS = 1_000;

export interface WatchedWait {
  /** What `until` asks about may have changed: ask again. */
  changed(): void;
  /** Until `done()`, or `limitMs`, where one is given, has passed: `false` when it was the limit. */
  until(done: () => boolean, limitMs?: number): Promise<boolean>;
}

/** One turn of the event loop: every promise chained on what has settled has run by then. */
export const loopTurn = (): Promise<void> => new Promise<void>((next) => setImmediate(next));

/**
 * Every promise chained on what has settled has run, and no timer and no I/O has: whoever waits for this
 * is still ahead of an answer from the network. For a caller inside a promise job, as all of ours are.
 */
export const promisesRun = (): Promise<void> =>
  // why: Bun has no hook of its own behind the promise jobs; setImmediate lets I/O in, queueMicrotask
  // runs between them.
  new Promise<void>((next) => process.nextTick(next));

/** `work`'s answer, or `undefined` once `limitMs` has passed without one. It never rejects. */
export async function within<T>(work: Promise<T>, limitMs: number): Promise<T | undefined> {
  const wait = watchedWait();
  let over = false;
  let answer: T | undefined;
  const settled = (value?: T): void => {
    over = true;
    answer = value;
    wait.changed();
  };
  work.then(settled, () => settled());
  await wait.until(() => over, limitMs);
  return answer;
}

export function watchedWait(): WatchedWait {
  let wake: (() => void) | undefined;
  return {
    changed: () => wake?.(),
    async until(done, limitMs) {
      // The bound is the `clock` port's, never a timer of its own, which a simulation could not move
      // (`steps-write.ts`). An installed clock sleeps by moving its instant, so the bound would be
      // over before one step in flight had answered: those get real turns first.
      const clock = ambientClock();
      for (let turns = 0; clock !== systemClock && turns < SETTLE_TURNS && !done(); turns += 1) {
        await loopTurn();
      }
      if (done()) return true;
      if (limitMs !== undefined && limitMs <= 0) return false;
      let expired = false;
      const deadline = new AbortController();
      if (limitMs !== undefined) {
        clock.sleep(Math.min(limitMs, MAX_TIMER_MS), deadline.signal).then(
          () => {
            expired = true;
            wake?.();
          },
          () => undefined,
        );
      }
      try {
        while (!expired && !done()) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      } finally {
        deadline.abort();
        wake = undefined;
      }
      return !expired;
    },
  };
}

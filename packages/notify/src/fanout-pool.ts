// One chunk's sends at a bounded width that NEVER answers over a send in flight: on the run's
// abort (a drain) nothing new is claimed, and every claimed send settles its ledger row before the
// step answers. `mapBounded` rejects at once, which left rows `sending` behind an exiting process.
// And no failure stands in a neighbour's way: it is thrown once everybody else was tried.

import type { StepCounts, Walk } from './fanout-walk';
import { NOTIFY_DELIVERY_WIDTH } from './fanout-walk';

/**
 * `run` over `items`, `width` at a time, in input order. An item `run` never started (the signal
 * aborted first) has no outcome; the caller asks `signal.aborted` and fails the step for its retry.
 * `run` must not throw: each recipient's failure is its own outcome.
 */
export async function settledPool<T, R>(
  items: readonly T[],
  width: number,
  signal: AbortSignal,
  run: (item: T, signal: AbortSignal) => Promise<R>,
): Promise<readonly R[]> {
  const outcomes: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    // Checked before each claim: an abort stops the pulling, never a send already started.
    for (let index = next++; index < items.length && !signal.aborted; index = next++) {
      outcomes[index] = await run(items[index] as T, signal);
    }
  };
  await Promise.allSettled(Array.from({ length: Math.min(width, items.length) }, worker));
  return outcomes;
}

/**
 * One chunk's sends, `NOTIFY_DELIVERY_WIDTH` at a time, each with its own ledger claim: `send` answers
 * whether it went out now or was `sent` already. A failure is held, never thrown at once: its
 * neighbours still go out (and settle `sent`), so the retry re-sends the failed one alone. Then the
 * step fails with the first failure, in input order, that does not end the run (`Walk.endsRun`), else
 * the first: one that ends it, thrown instead, left behind somebody a retry could still have reached.
 */
export async function sendEach<Params, T>(
  walk: Pick<Walk<Params>, 'endsRun'>,
  items: readonly T[],
  signal: AbortSignal,
  send: (item: T, signal: AbortSignal) => Promise<boolean>,
): Promise<StepCounts> {
  const outcomes = await settledPool(
    items,
    NOTIFY_DELIVERY_WIDTH,
    signal,
    async (item, abort): Promise<{ readonly failed: unknown } | boolean> => {
      try {
        return await send(item, abort);
      } catch (error) {
        return { failed: error };
      }
    },
  );
  // A drain: every claimed send has settled; the rest were never claimed. The retry re-runs the
  // chunk, and the ledger answers `sent` for everyone already reached.
  if (signal.aborted) throw signal.reason;
  const answer = { delivered: 0, replayed: 0 };
  const failures: unknown[] = [];
  for (const outcome of outcomes) {
    if (outcome === true) answer.delivered += 1;
    else if (outcome === false) answer.replayed += 1;
    else failures.push(outcome.failed);
  }
  if (failures.length > 0) {
    throw failures.find((error) => !walk.endsRun(error)) ?? failures[0];
  }
  return answer;
}

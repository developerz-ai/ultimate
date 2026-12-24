// When a refused live query is asked for again: never before the delay the node stated, and later
// each time it is refused in a row. The timers are here too, one per window, so an unsubscribe, a
// reconnect and a retry the user asked for each cancel the one that is armed.

import type { Registration } from './live-rows';
import { policyDelay, type Rng, type Scheduler } from './thundering-herd';

/** The longest a page waits between two asks, unless the node stated longer. */
export const RETRY_MAX_MS = 30_000;

/**
 * The stated delay is the floor; the room above it doubles with each refusal and the wait is drawn
 * from it. So an outage's pages, refused together, do not return together, and ask less as it lasts:
 * the node draws the delay it states for one (`live-refusal.ts`), which spreads the first ask too.
 * A stated delay of `RETRY_MAX_MS` or more leaves no room, and is kept exactly.
 */
export function retryDelay(statedMs: number, refusals: number, rng: Rng): number {
  const max = Math.max(RETRY_MAX_MS, statedMs);
  const grown = policyDelay({ base: statedMs, max, factor: 2, jitter: 'none' }, refusals);
  return statedMs + rng() * (grown - statedMs);
}

export class SubscribeRetries {
  readonly #armed = new Map<string, () => void>();
  readonly #schedule: Scheduler;
  readonly #rng: Rng;

  constructor(schedule: Scheduler, rng: Rng) {
    this.#schedule = schedule;
    this.#rng = rng;
  }

  /** `registration` was refused, and may be asked for again once `statedMs` has passed. */
  later(registration: Registration, statedMs: number, ask: () => void): void {
    this.cancel(registration.sid);
    registration.refusals = (registration.refusals ?? 0) + 1;
    const run = (): void => {
      this.#armed.delete(registration.sid);
      ask();
    };
    const delay = retryDelay(statedMs, registration.refusals, this.#rng);
    this.#armed.set(registration.sid, this.#schedule(run, delay));
  }

  cancel(sid: string): void {
    this.#armed.get(sid)?.();
    this.#armed.delete(sid);
  }

  clear(): void {
    for (const cancel of this.#armed.values()) cancel();
    this.#armed.clear();
  }
}

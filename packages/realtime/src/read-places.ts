// How many window reads one node runs at once, and whose. A live update is a read, so reads that do
// not answer must never stand in the way of another query's: a query has its own places, and a read
// that takes long gives the node's place back.

import { type FlightGate, flightGate } from '@ultimat3/core';
import type { LiveReadPhase } from '@ultimat3/query';
import type { Scheduler } from './thundering-herd';

/**
 * Reads one node runs at once because of changes, for `REPAIR_WIDTH`'s reason: one write can move
 * every window over its table, and a read for each at the same moment is a queue on the pool that
 * the requests stand behind.
 */
export const REREAD_WIDTH = 8;

/**
 * Reads one query has out at once, whoever asked: a subscriber, a change or a repair. Under half of
 * the `sync` role's pool, so the inputs of one slow query never hold every connection.
 */
export const QUERY_READ_WIDTH = 4;

/** Past this a read is slow, and holds a place of its own query alone. */
const SLOW_READ_MS = 1_000;

/** No bound on who waits: a window waits with one read, and its deadline takes it out of the line. */
const maxQueued = Number.MAX_SAFE_INTEGER;

export class ReadPlaces {
  readonly #node = flightGate(
    { maxConcurrent: REREAD_WIDTH, maxQueued },
    { subject: 'live window reads' },
  );
  /** By definition, which is one object per query and node. */
  readonly #queries = new WeakMap<object, FlightGate>();
  readonly #schedule: Scheduler;

  constructor(schedule: Scheduler) {
    this.#schedule = schedule;
  }

  /**
   * `read` in a place of its query's, and in one of the node's unless a subscriber asked: that one is
   * charged for its read, and waits for nobody else's change. `signal` leaves the line.
   */
  run<T>(
    query: object,
    phase: LiveReadPhase,
    signal: AbortSignal,
    read: () => Promise<T>,
  ): Promise<T> {
    return this.#placesOf(query).run(async () => {
      if (phase === 'snapshot') return await read();
      const begun = await this.#node.run(async () => {
        const reading = read();
        await this.#answeredOrSlow(reading);
        // Wrapped: a promise handed back is awaited, and the place is given back before it answers.
        return { reading };
      }, signal);
      return await begun.reading;
    }, signal);
  }

  #placesOf(query: object): FlightGate {
    const held = this.#queries.get(query);
    if (held !== undefined) return held;
    const places = flightGate(
      { maxConcurrent: QUERY_READ_WIDTH, maxQueued },
      { subject: 'reads of one live query' },
    );
    this.#queries.set(query, places);
    return places;
  }

  #answeredOrSlow(reading: Promise<unknown>): Promise<void> {
    return new Promise((resolve) => {
      const cancel = this.#schedule(resolve, SLOW_READ_MS);
      const done = (): void => {
        cancel();
        resolve();
      };
      reading.then(done, done);
    });
  }
}

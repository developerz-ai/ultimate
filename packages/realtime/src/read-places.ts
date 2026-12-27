// How many window reads one node runs at once, and whose. A live update is a read, so reads that do
// not answer must never stand in the way of another query's: a query has its own places, and a read
// that takes long gives the node's place back.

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

/**
 * Reads one query may have out beside those, given up at their deadline and not over yet: one lost with
 * its connection is made again on another, and a database that answers none is not asked for ever.
 */
export const GIVEN_UP_WIDTH = 2;

/**
 * How long a read given up is counted when it never ends: well past the 16 s in which the database
 * client settles its own, so only one that awaits something without a deadline is ever forgotten.
 */
export const LOST_READ_MS = 60_000;

/** Past this a read is slow, and holds a place of its own query alone. */
const SLOW_READ_MS = 1_000;

interface QueryPlaces {
  /** Reads that wait because of a change, in the order they came. One needs a place of the node's too. */
  readonly told: Set<Turn>;
  /** Reads that a subscriber waits for. */
  readonly asked: Set<Turn>;
  /** Whether the last let in from a line was one a subscriber waits for: the next is of the other. */
  askedLast: boolean;
  /** Reads that hold a place of the query's. */
  out: number;
  /** Reads out that hold no place any more. */
  givenUp: number;
  /** Those given up that keep theirs, as too many were: each lets go once one of the others is over. */
  readonly kept: Set<() => void>;
}

/** A read that has no place yet. No bound on them: a window has one, and its deadline takes it out. */
interface Turn {
  /** A subscriber waits for it, so it needs no place of the node's. */
  asked: boolean;
  readonly begin: () => void;
}

/**
 * Until `reading` settled, or was given up while few enough of its query's are. One given up counts
 * as over after `LOST_READ_MS`, settled or not.
 */
function overOrGivenUp(
  mine: QueryPlaces,
  reading: Promise<unknown>,
  signal: AbortSignal,
  schedule: Scheduler,
): Promise<void> {
  return new Promise((resolve) => {
    let placeless = false;
    let ended = false;
    let forget = (): void => undefined;
    const letGo = (): void => {
      placeless = true;
      mine.givenUp += 1;
      resolve();
    };
    const giveUp = (): void => {
      forget = schedule(over, LOST_READ_MS);
      if (mine.givenUp < GIVEN_UP_WIDTH) letGo();
      else mine.kept.add(letGo);
    };
    const over = (): void => {
      if (ended) return;
      ended = true;
      forget();
      signal.removeEventListener('abort', giveUp);
      mine.kept.delete(letGo);
      resolve();
      if (!placeless) return;
      mine.givenUp -= 1;
      const [next] = mine.kept;
      if (next === undefined) return;
      mine.kept.delete(next);
      next();
    };
    reading.then(over, over);
    if (signal.aborted) giveUp();
    else signal.addEventListener('abort', giveUp, { once: true });
  });
}

export class ReadPlaces {
  /** By definition, which is one object per query and node. */
  readonly #queries = new WeakMap<object, QueryPlaces>();
  readonly #schedule: Scheduler;
  /**
   * The queries with room for a read of theirs that waits for the node, each served in its turn. No other
   * is looked at as a place comes free: a line of ten thousand would be walked for each of its reads.
   */
  readonly #ready = new Set<QueryPlaces>();
  /** Places of the node's that are taken. */
  #busy = 0;

  constructor(schedule: Scheduler) {
    this.#schedule = schedule;
  }

  /**
   * `read` in a place of its query's, and in one of the node's unless a subscriber asked: that one is
   * charged for its read, waits for no other query's change, and for one of its own at most before each.
   * It may ask later, by `hurried`, for one in the line. A read that waits holds no place of either.
   * `signal` leaves the line, and gives a read up that runs: it keeps its place then until it is over, but
   * for `GIVEN_UP_WIDTH` of them, or a minute.
   */
  async run<T>(
    query: object,
    phase: LiveReadPhase,
    signal: AbortSignal,
    read: () => Promise<T>,
    hurried?: AbortSignal,
  ): Promise<T> {
    const mine = this.#placesOf(query);
    const { asked } = await this.#turn(mine, phase === 'snapshot', signal, hurried);
    // In a function of its own: one that throws at once is a read that failed, and gives back both.
    const reading = (async () => await read())();
    void overOrGivenUp(mine, reading, signal, this.#schedule).then(() => {
      mine.out -= 1;
      this.#letIn(mine);
    });
    if (!asked) {
      void this.#answeredOrSlow(reading).then(() => {
        this.#busy -= 1;
        const [next] = this.#ready;
        if (next !== undefined) this.#letIn(next);
      });
    }
    return await reading;
  }

  /** Resolves with the places taken. */
  #turn(
    mine: QueryPlaces,
    asked: boolean,
    signal: AbortSignal,
    hurried: AbortSignal | undefined,
  ): Promise<Turn> {
    return new Promise((resolve, refuse) => {
      const hurry = (): void => {
        if (turn.asked) return;
        turn.asked = true;
        mine.told.delete(turn);
        mine.asked.add(turn);
        this.#letIn(mine);
      };
      const left = (): void => {
        (turn.asked ? mine.asked : mine.told).delete(turn);
        if (mine.told.size === 0) this.#ready.delete(mine);
        signal.removeEventListener('abort', giveUp);
        hurried?.removeEventListener('abort', hurry);
      };
      const giveUp = (): void => {
        left();
        refuse(signal.reason);
      };
      const begin = (): void => {
        left();
        resolve(turn);
      };
      const turn: Turn = { asked, begin };
      if (signal.aborted) return refuse(signal.reason);
      signal.addEventListener('abort', giveUp);
      hurried?.addEventListener('abort', hurry);
      (asked ? mine.asked : mine.told).add(turn);
      this.#letIn(mine);
    });
  }

  /** Whoever of this query may begin now does. Each takes its places as it is let in. */
  #letIn(mine: QueryPlaces): void {
    let served = false;
    for (let next = this.#first(mine); next !== undefined; next = this.#first(mine)) {
      mine.out += 1;
      if (!next.asked) this.#busy += 1;
      served ||= !next.asked;
      mine.askedLast = next.asked;
      next.begin();
    }
    const waits = mine.told.size > 0 && mine.out < QUERY_READ_WIDTH;
    // To the back once it had a place, and only then: one that more reads come for keeps its turn.
    if (served || !waits) this.#ready.delete(mine);
    if (waits) this.#ready.add(mine);
  }

  /** The two lines in turns, where both have one that may begin: neither holds the other up. */
  #first({ told, asked, askedLast, out }: QueryPlaces): Turn | undefined {
    if (out >= QUERY_READ_WIDTH) return undefined;
    const [page] = asked;
    const [change] = this.#busy < REREAD_WIDTH ? told : [];
    return askedLast ? (change ?? page) : (page ?? change);
  }

  #placesOf(query: object): QueryPlaces {
    const held = this.#queries.get(query);
    if (held !== undefined) return held;
    const mine: QueryPlaces = {
      told: new Set(),
      asked: new Set(),
      askedLast: false,
      out: 0,
      givenUp: 0,
      kept: new Set(),
    };
    this.#queries.set(query, mine);
    return mine;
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

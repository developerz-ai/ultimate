// What a window owes its pages and no change on its way will bring: a read that failed, a rule that
// could not be asked, a mark set as a page came. Paid soon, and tried again a little later for as long
// as it fails, so a page is behind for as long as the database is away and no longer.

import type { DependencyFailures } from './failure-report';
import type { QueryEntry } from './query-window';
import { policyDelay, type ReconnectBackoff, type Scheduler } from './thundering-herd';

/** `equal` jitter: the windows of one outage come back spread, and each within the ceiling. */
const RETRY: ReconnectBackoff = { base: 100, max: 1_000, factor: 2, jitter: 'equal' };

/** The ceiling grows with what is owed, so a node full of windows asks a lost database this often. */
const CEILING_MS_PER_WINDOW = 2;

export interface OwedWindowsDeps {
  /** One window's debt paid, in its lane. Rejects when the read did. */
  readonly pay: (entry: QueryEntry) => Promise<unknown>;
  /** Told of a window's first failure and of its payment after one: the tries between say nothing. */
  readonly failures: DependencyFailures;
  readonly schedule: Scheduler;
}

interface Debt {
  tries: number;
  /** A payment of it failed, and that was said. */
  failed: boolean;
  /** A payment is to come: scheduled, or once the one running is over. */
  due: boolean;
  running: boolean;
}

export class OwedWindows {
  readonly #owed = new Map<QueryEntry, Debt>();
  readonly #deps: OwedWindowsDeps;

  constructor(deps: OwedWindowsDeps) {
    this.#deps = deps;
  }

  /** Windows a payment is scheduled for or running on. */
  get size(): number {
    return this.#owed.size;
  }

  /** Called as often as it is found out: one payment is scheduled a window, whoever asked. */
  readonly owe = (entry: QueryEntry): void => {
    const debt = this.#owed.get(entry) ?? {
      tries: 0,
      failed: false,
      due: false,
      running: false,
    };
    this.#owed.set(entry, debt);
    if (debt.due) return;
    debt.due = true;
    if (!debt.running) this.#schedule(entry, debt);
  };

  #schedule(entry: QueryEntry, debt: Debt): void {
    const max = Math.max(RETRY.max, this.#owed.size * CEILING_MS_PER_WINDOW);
    const wait = policyDelay({ ...RETRY, max }, debt.tries + 1);
    this.#deps.schedule(() => void this.#pay(entry, debt), wait);
  }

  async #pay(entry: QueryEntry, debt: Debt): Promise<void> {
    debt.due = false;
    debt.running = true;
    debt.tries += 1;
    try {
      await this.#deps.pay(entry);
      if (debt.failed && !debt.due) this.#deps.failures.passed();
    } catch (error) {
      if (!debt.failed) this.#deps.failures.failed(error, { qid: entry.qid });
      debt.failed = true;
      debt.due = true;
    }
    debt.running = false;
    // Owed still, or again since it began: later than the last time.
    if (debt.due) this.#schedule(entry, debt);
    else this.#owed.delete(entry);
  }
}

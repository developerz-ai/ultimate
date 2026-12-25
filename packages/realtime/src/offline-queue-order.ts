// The queue's entries, by key and HELD in sequence order: a key is a lookup and a read needs no sort. A
// scan per enqueue and ack plus a sort per `pending()` made a long offline session quadratic. `seat` and
// `add` are the only ways in, which is what keeps the order true.

import type { QueuedMutation } from './offline-queue-store';

export class OrderedEntries {
  #byKey = new Map<string, QueuedMutation>();
  /** The highest seq held: an entry above it keeps the order without a sort. */
  #tailSeq = 0;

  get size(): number {
    return this.#byKey.size;
  }

  get(key: string): QueuedMutation | undefined {
    return this.#byKey.get(key);
  }

  /** Is this the entry held for its key? Identity: a re-issued key is another entry. */
  holds(mutation: QueuedMutation): boolean {
    const held = this.#byKey.get(mutation.key);
    return held === mutation;
  }

  all(): readonly QueuedMutation[] {
    return [...this.#byKey.values()];
  }

  /**
   * The first the server has not settled: what every other one waits behind. The refused in front of it
   * are walked past on each read, until the page dismisses them.
   */
  get head(): QueuedMutation | undefined {
    for (const mutation of this.#byKey.values()) if (isUnsettled(mutation)) return mutation;
    return undefined;
  }

  /** All of them replaced — a load, a reload, a refresh: sorted ONCE here, never on a read. */
  seat(mutations: readonly QueuedMutation[]): void {
    const ordered = [...mutations].sort((a, b) => a.seq - b.seq);
    this.#byKey = new Map(ordered.map((mutation) => [mutation.key, mutation]));
    this.#tailSeq = ordered.at(-1)?.seq ?? 0;
  }

  /** One new entry. Its seq is the queue's newest in every path today; one that is not re-seats. */
  add(mutation: QueuedMutation): void {
    if (mutation.seq > this.#tailSeq) {
      this.#byKey.set(mutation.key, mutation);
      this.#tailSeq = mutation.seq;
      return;
    }
    this.seat([...this.#byKey.values(), mutation]);
  }

  delete(key: string): void {
    this.#byKey.delete(key);
  }
}

/** Still to send, or on the wire: the server has not decided it. */
export const isUnsettled = ({ status }: QueuedMutation): boolean =>
  status === 'pending' || status === 'inflight';

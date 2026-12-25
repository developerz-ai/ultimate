// What one tab's queue and the disk know of each other: every read and write of the queue goes through
// here, which remembers what a read may have missed and what the disk would not take. The queue's own
// rules are `offline-queue.ts`'s; how the disk keeps an entry is `local-store-idb.ts`'s.

import type { QueuedMutation, QueueState, QueueStore } from './offline-queue-store';

export class QueueDisk {
  readonly #store: QueueStore;
  /** Durable writes in progress, and every one ever started: what a `still` read must not race. */
  #writing = 0;
  #written = 0;
  /** Keys this tab wrote OR deleted that a `read` now on its way may not see. Empty when idle. */
  readonly #unread = new Set<string>();
  /** How many are reading: overlapping, the first to end must not forget what the next one misses. */
  #reading = 0;
  /**
   * Keys the disk REFUSED (it is full), and the seq of the entry each was: it still answers the copy from
   * before, which this tab knows better, until it takes what the queue tells it again.
   */
  readonly refused = new Map<string, number>();

  constructor(store: QueueStore) {
    this.#store = store;
  }

  /** The disk's word, the last one on a key another tab has queued again since: that is another write. */
  async load(): Promise<QueueState> {
    const state = await this.#store.load();
    for (const { key, seq } of state.mutations) {
      if (seq > (this.refused.get(key) ?? seq)) this.refused.delete(key);
    }
    return state;
  }

  /** `seat` is handed what the disk holds, and `stands`: is memory's word on this key the later one? */
  async read(seat: (state: QueueState, stands: (key: string) => boolean) => void): Promise<void> {
    this.#reading += 1;
    try {
      seat(await this.load(), (key) => this.#unread.has(key) || this.refused.has(key));
    } finally {
      this.#reading -= 1;
      this.#forgetWritten();
    }
  }

  /** What the disk holds, or `undefined` when a write of this tab's raced the read. */
  async still(): Promise<QueueState | undefined> {
    const started = this.#written;
    const state = await this.load();
    return this.#writing > 0 || this.#written !== started ? undefined : state;
  }

  /**
   * Snapshots, never the live entries. `write` is a durable write — IndexedDB — and it is allowed
   * to await before it reads. Handed an entry itself, a store that resolves after the next pass has
   * moved on persists a status that was never true when it was called. BY KEY, never the whole
   * queue: a second tab's entries are not this tab's to overwrite or delete.
   */
  async write(
    puts: readonly QueuedMutation[],
    gone: readonly Pick<QueuedMutation, 'key' | 'seq'>[],
    nextSeq: number,
  ): Promise<void> {
    const changed = [...puts, ...gone];
    if (changed.length === 0) return;
    this.#writing += 1;
    this.#written += 1;
    for (const { key } of changed) this.#unread.add(key);
    try {
      await this.#store.write({
        puts: puts.map((mutation) => ({ ...mutation })),
        deletes: gone.map(({ key }) => key),
        seqs: gone.map(({ seq }) => seq),
        nextSeq,
      });
      for (const { key } of changed) this.refused.delete(key);
    } catch (error) {
      for (const { key, seq } of changed) this.refused.set(key, seq);
      throw error;
    } finally {
      this.#writing -= 1;
      this.#forgetWritten();
    }
  }

  /** On the disk, and nobody is reading: whatever reads next sees it. */
  #forgetWritten(): void {
    if (this.#writing === 0 && this.#reading === 0) this.#unread.clear();
  }
}

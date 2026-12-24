// Tier 3: the durable mutation queue. Three invariants, all enforced here rather than documented:
//
//   1. **Order.** Mutations drain in client sequence order and stop at the first failure. A mutator
//      that assumed `like` ran before `unlike` must never see them swapped.
//   2. **Dedupe.** The idempotency key is the identity of the intent. Re-enqueueing a key that is
//      already queued (double click, replay after a crash) collapses onto the existing entry and
//      never gets a new sequence number.
//   3. **Only the server removes a mutation.** A `send` that returned proves the frame was handed
//      to a socket and nothing more, so a drained mutation is `inflight` — not `acked` — until an
//      `ack`/`fail` frame settles it, or a lost connection returns it to the queue.

import type { ActionPin } from '@ultimat3/core/page';
import { finiteCount } from '@ultimat3/core/page';
import type { JsonValue } from './json';
import type { MutationStatus, QueuedMutation, QueueState, QueueStore } from './offline-queue-store';
import { toQueueError } from './offline-queue-store';
import { OfflineQueueAbandonedError, OfflineQueueFullError } from './page-errors';
import type { WireError } from './sync-protocol';

// The shapes and the memory store moved next door; their importers keep this path.
export {
  MemoryQueueStore,
  type MutationStatus,
  memoryQueueStore,
  type QueueChange,
  type QueuedMutation,
  type QueueState,
  type QueueStore,
  toQueueError,
} from './offline-queue-store';

export interface DrainReport {
  readonly sent: number;
  readonly collapsed: number;
  /** Still to send. Not the queue depth: a sent mutation is unacknowledged, never unsent. */
  readonly remaining: number;
  readonly stoppedAt: string | null;
}

export type MutationSender = (mutation: QueuedMutation) => Promise<void>;

export interface OfflineQueueOptions {
  /**
   * The most writes held at once. Past it a NEW key is refused (`X_OFFLINE_QUEUE_FULL`); a key
   * already held still collapses, and nothing queued is ever dropped. Absent: no ceiling.
   */
  readonly maxQueued?: number | undefined;
}

export class OfflineQueue {
  readonly #store: QueueStore;
  readonly #maxQueued: number | undefined;
  /**
   * By key, HELD in sequence order: a key is a lookup and the queue reads in seq order with no sort.
   * A scan per enqueue and ack plus a sort per `pending()` made a long offline session quadratic.
   * Written through `#seat` and `#append` only, which are what keep the order true.
   */
  #mutations = new Map<string, QueuedMutation>();
  /** The highest seq held: an append above it keeps the order without a sort. */
  #tailSeq = 0;
  #nextSeq = 1;
  #collapsed = 0;
  /** The drain lane: one pass at a time, in call order. See `drain`. */
  #draining: Promise<DrainReport> | null = null;
  /**
   * Which connection the current pass is draining into. The lane orders passes against each other
   * but `requeueInflight` is not a pass — it is a socket death, and it cannot reach into one that
   * is parked inside `send`. Bumped by every loss so a pass that resumes afterwards claims nothing.
   */
  #epoch = 0;
  /** Set by `abandon`, never cleared: this queue's principal is gone. */
  #abandoned = false;
  /** Durable writes in progress, and every one ever started: what a `refresh` must not race. */
  #writing = 0;
  #written = 0;
  /** Keys this tab put since its last read that no write of its own raced: maybe not in the next. */
  readonly #unread = new Set<string>();

  private constructor(store: QueueStore, state: QueueState, options: OfflineQueueOptions) {
    this.#store = store;
    const max = options.maxQueued;
    this.#maxQueued =
      max === undefined ? undefined : finiteCount('OfflineQueue', 'maxQueued', max, 1);
    this.#seat(state.mutations.map((mutation) => ({ ...mutation })));
    this.#nextSeq = state.nextSeq;
  }

  /**
   * Rehydrates from durable storage, so a reload resumes the same queue with the same sequence.
   *
   * An `inflight` entry on disk belonged to a page that is gone, so it goes back to `pending`. Left
   * as it was, `#sendable` skipped it forever — no ack was coming to a page that no longer exists —
   * and every later write overtook it. The replay carries its idempotency key, and a `mutator()`
   * is REQUIRED to declare `idempotent: true` (`X_MUTATOR_NOT_IDEMPOTENT` at declaration), so a
   * write the old page did get through is answered from the action's idempotency store and is
   * never applied twice. That requirement is what makes this resend safe, not the key alone.
   */
  static async open(store: QueueStore, options: OfflineQueueOptions = {}): Promise<OfflineQueue> {
    const queue = new OfflineQueue(store, await store.load(), options);
    await queue.#reclaimInflight();
    return queue;
  }

  /**
   * Re-reads the durable queue, which another tab of the same user may have written since this one
   * opened. Call ONLY while this queue is the one draining — `page-outbox.ts` holds a Web Lock for
   * exactly that — because it reclaims every `inflight` entry as `pending`: with the lock held, no
   * other pass can have one on the wire.
   */
  async reload(): Promise<void> {
    if (this.#abandoned) return;
    const started = this.#written;
    const state = await this.#store.load();
    // A write of this tab's that raced the read may not be in it: seated as read, it fell out of
    // memory and waited, unsent, for the next trigger. So this tab's own entry stands; one another
    // tab settled meanwhile is sent once more, under a key the server has already answered.
    const raced = this.#writing > 0 || this.#written !== started;
    const mine = raced ? this.all().filter((mutation) => this.#unread.has(mutation.key)) : [];
    if (!raced) this.#unread.clear();
    const kept = new Set(mine.map((mutation) => mutation.key));
    const read = state.mutations.filter((mutation) => !kept.has(mutation.key));
    this.#seat([...read.map((mutation) => ({ ...mutation })), ...mine]);
    this.#nextSeq = Math.max(this.#nextSeq, state.nextSeq);
    await this.#reclaimInflight();
  }

  /**
   * READ-ONLY re-read, safe without the drain lock: another tab queued, sent or refused writes this
   * one holds a stale copy of. Unlike `reload` it reclaims nothing and claims nothing — an entry
   * this tab has `inflight` keeps its state, an entry gone from the disk was settled elsewhere.
   * A read that a write of this tab's raced is retried: its snapshot may predate that write.
   */
  async refresh(): Promise<void> {
    for (let attempt = 0; attempt < 3 && !this.#abandoned; attempt += 1) {
      const started = this.#written;
      const state = await this.#store.load();
      if (this.#abandoned) return;
      if (this.#writing > 0 || this.#written !== started) continue;
      this.#unread.clear();
      this.#adopt(state);
      return;
    }
  }

  #adopt(state: QueueState): void {
    const onDisk = new Map(state.mutations.map((mutation) => [mutation.key, mutation]));
    const kept: QueuedMutation[] = [];
    for (const mutation of this.#mutations.values()) {
      const disk = onDisk.get(mutation.key);
      onDisk.delete(mutation.key);
      // Gone from the disk: another tab's pass settled it. One on THIS tab's wire stays its own.
      if (disk === undefined && mutation.status !== 'inflight') continue;
      if (disk !== undefined && mutation.status !== 'inflight') {
        mutation.status = disk.status;
        mutation.error = disk.error;
      }
      kept.push(mutation);
    }
    for (const disk of onDisk.values()) kept.push({ ...disk });
    this.#seat(kept);
    this.#nextSeq = Math.max(this.#nextSeq, state.nextSeq);
  }

  /** The whole queue replaced — a load, a reload, a refresh: sorted ONCE here, never on a read. */
  #seat(mutations: readonly QueuedMutation[]): void {
    const ordered = [...mutations].sort((a, b) => a.seq - b.seq);
    this.#mutations = new Map(ordered.map((mutation) => [mutation.key, mutation]));
    this.#tailSeq = ordered.at(-1)?.seq ?? 0;
  }

  /** One new entry. Its seq is the queue's newest in every path today; one that is not re-seats. */
  #append(mutation: QueuedMutation): void {
    if (mutation.seq > this.#tailSeq) {
      this.#mutations.set(mutation.key, mutation);
      this.#tailSeq = mutation.seq;
      return;
    }
    this.#seat([...this.#mutations.values(), mutation]);
  }

  /** Is this the entry the queue holds for its key? Identity: a re-issued key is another entry. */
  #holds(mutation: QueuedMutation): boolean {
    return this.#mutations.get(mutation.key) === mutation;
  }

  async #reclaimInflight(): Promise<void> {
    const reclaimed = [...this.#mutations.values()].filter(
      (mutation) => mutation.status === 'inflight',
    );
    for (const mutation of reclaimed) mutation.status = 'pending';
    if (reclaimed.length > 0) await this.#persist(reclaimed);
  }

  get size(): number {
    return this.#mutations.size;
  }

  get collapsed(): number {
    return this.#collapsed;
  }

  get nextSeq(): number {
    return this.#nextSeq;
  }

  find(key: string): QueuedMutation | undefined {
    return this.#mutations.get(key);
  }

  /**
   * Everything the server has not settled yet, sorted by sequence — this is the only order
   * anything downstream is allowed to use, and the count a UI renders as "unsynced".
   */
  pending(): readonly QueuedMutation[] {
    return [...this.#mutations.values()].filter(
      (mutation) => mutation.status === 'pending' || mutation.status === 'inflight',
    );
  }

  all(): readonly QueuedMutation[] {
    return [...this.#mutations.values()];
  }

  /** Forget one refused write. `false`, and nothing touched, for a key that is not one. */
  async dismiss(key: string): Promise<boolean> {
    if (this.find(key)?.status !== 'failed') return false;
    this.#mutations.delete(key);
    await this.#persist([], [key]);
    return true;
  }

  async enqueue(args: {
    key: string;
    name: string;
    input: JsonValue;
    http?: ActionPin | undefined;
    at?: number;
  }): Promise<QueuedMutation> {
    // Read BEFORE the key is looked up, never between the lookup and the push: with the await in
    // between, two enqueues of one key both found nothing and both pushed — one intent, two
    // entries under one sequence number. Another tab of the same user may have taken sequence
    // numbers since this one loaded, which is what the read is for.
    //
    // An abandoned queue REFUSES, before the read and after it (the principal can leave during
    // it): a write accepted here would sit in memory, shown as queued, with nothing to send it.
    if (this.#abandoned) throw new OfflineQueueAbandonedError({ name: args.name });
    const floor = (await this.#store.load()).nextSeq;
    if (this.#abandoned) throw new OfflineQueueAbandonedError({ name: args.name });
    this.#nextSeq = Math.max(this.#nextSeq, floor);
    const existing = this.find(args.key);
    if (existing && existing.status !== 'failed') {
      this.#collapsed += 1;
      return existing;
    }
    // After the collapse, never before it: a held key — even a failed one re-issued in place — is
    // no new write. Refused, never made room for: a dropped entry is an intent the user saw saved.
    // Counted as `pending()` counts — still to send: a refused entry kept for the UI never drains,
    // and counting it filled the queue for good, across reloads. Walked only once at the size.
    const max = this.#maxQueued;
    const full = max !== undefined && this.#mutations.size >= max && this.pending().length >= max;
    if (existing === undefined && full) {
      throw new OfflineQueueFullError({ name: args.name, maxQueued: max });
    }
    // A terminally failed entry is a decision the server already made about this key, kept for the
    // UI — collapsing onto it makes an explicit idempotency key unusable for the rest of the
    // session, because nothing ever retries a denial. Re-issuing one is a NEW intent, so the old
    // entry is dropped and this one takes a new sequence at the back of the queue.
    // By identity: `existing` IS the entry for this key, found above — no second key comparison.
    if (existing) this.#mutations.delete(existing.key);
    const mutation: QueuedMutation = {
      key: args.key,
      seq: this.#nextSeq,
      name: args.name,
      input: args.input,
      ...(args.http === undefined ? {} : { http: args.http }),
      enqueuedAt: args.at ?? 0,
      attempts: 0,
      status: 'pending',
      error: null,
    };
    this.#nextSeq += 1;
    this.#append(mutation);
    await this.#persist([mutation]);
    return mutation;
  }

  /**
   * Drains in sequence order and stops at the first failure. Continuing past a failure is how a
   * sync engine reorders a user's intent — so it does not continue.
   *
   * **One pass at a time, chained rather than joined.** Two passes overlapping read the same entry
   * as sendable and put the same key on the wire twice — with the same seq, and the node dedupes
   * nothing — and a pass that started later could pass a mutation the pass in front of it has not
   * reached yet, which is the ordering guarantee above, gone. Chained rather than joined because a
   * caller that enqueued after the running pass began must still see its own mutation sent: it
   * gets a pass BEHIND that one, not that one's promise. The chain hangs off a settled shadow, so
   * one pass that rejected does not reject every pass behind it.
   */
  async drain(send: MutationSender): Promise<DrainReport> {
    const ahead = this.#draining?.then(
      () => undefined,
      () => undefined,
    );
    const pass = (ahead ?? Promise.resolve()).then(() => this.#pass(send));
    this.#draining = pass;
    try {
      return await pass;
    } finally {
      // Cleared only by the last pass in the chain, so the next drain starts fresh instead of
      // queueing behind a promise that settled a lifetime ago.
      if (this.#draining === pass) this.#draining = null;
    }
  }

  /**
   * A lost connection: everything handed to the dead socket goes back to `pending`, because a
   * `send` that returned is not an acknowledgement and those frames may never have left the tab.
   * At least once by construction — the idempotency key is what makes the resend safe.
   *
   * The epoch is bumped BEFORE the scan, not after: a pass parked at `await send(p1)` on the socket
   * that just died resumes into this same turn and would otherwise mark p2 and p3 `inflight` for a
   * connection that is gone. `#sendable` excludes `inflight`, so the next drain skips them, no ack
   * will ever arrive, and the writes are lost — which is exactly what invariant 3 forbids.
   */
  async requeueInflight(): Promise<number> {
    this.#epoch += 1;
    let returned = 0;
    const back: QueuedMutation[] = [];
    for (const mutation of this.#mutations.values()) {
      if (mutation.status !== 'inflight') continue;
      mutation.status = 'pending';
      returned += 1;
      back.push(mutation);
    }
    if (returned > 0) await this.#persist(back);
    return returned;
  }

  /**
   * The principal this queue belongs to is gone (`page-outbox.ts` calls it on a `rescope`), and it
   * is final: nothing more is SENT, WRITTEN or ACCEPTED (`enqueue` refuses). The epoch bump stops a pass parked
   * inside `send` before its next entry — which would otherwise leave under the next principal's
   * session — and the flag stops a pass that starts later, and every write-back: the store was
   * wiped for this principal, and a pass that then saved what it touched put the writes back.
   */
  abandon(): void {
    this.#epoch += 1;
    this.#abandoned = true;
  }

  get abandoned(): boolean {
    return this.#abandoned;
  }

  /** Server acknowledged: the mutation leaves the queue and its rebase entry can be committed. */
  async ack(key: string): Promise<void> {
    const mutation = this.find(key);
    if (!mutation) return;
    mutation.status = 'acked';
    this.#mutations.delete(key);
    await this.#persist([], [key]);
  }

  /** Terminal failure (policy denial, validation): kept for the UI, never retried blindly. */
  async fail(key: string, error: WireError): Promise<void> {
    const mutation = this.find(key);
    if (!mutation) return;
    mutation.status = 'failed';
    mutation.error = error;
    await this.#persist([mutation]);
  }

  /**
   * Re-asked at the top of every iteration, because `#sendable()` is a SNAPSHOT and the loop awaits
   * a network `send` inside it. An `ack` landing mid-pass removes its entry from the queue, a
   * `fail` marks it terminal and a `clear` drops all of them — and the pass, holding the snapshot,
   * re-sent an intent the server had already settled AND counted it in `DrainReport.sent`, so the
   * number a UI renders as "synced" was larger than the frames that left the tab.
   *
   * Deliberately NOT an `#epoch` bump in `ack`/`fail`: an ack arriving during a drain is the
   * ordinary case — the server answers frame 1 while the pass is on frame 2 — and invalidating the
   * pass would stop every drain against a server that answers promptly. The epoch means "the
   * connection this pass was draining into is gone", which is one mutation's settlement away from
   * nothing at all.
   */
  #stillSendable(mutation: QueuedMutation): boolean {
    return mutation.status === 'pending' && this.#holds(mutation);
  }

  /** Never sent on this connection. `inflight` is excluded: it is already on a socket. */
  #sendable(): readonly QueuedMutation[] {
    return [...this.#mutations.values()].filter((mutation) => mutation.status === 'pending');
  }

  /** One drain pass. Never called concurrently with itself — `drain` owns that. */
  async #pass(send: MutationSender): Promise<DrainReport> {
    const epoch = this.#epoch;
    const sendable = this.#abandoned ? [] : this.#sendable();
    // Nothing to do: a pass chained behind one that already sent everything must not rewrite the
    // durable state for the privilege of reporting zero.
    if (sendable.length === 0) {
      return { sent: 0, collapsed: this.#collapsed, remaining: 0, stoppedAt: null };
    }
    let sent = 0;
    const touched: QueuedMutation[] = [];
    for (const mutation of sendable) {
      // The connection this pass was draining into is gone, and `requeueInflight` has already
      // handed back what was on it. Everything left stays `pending` for the pass the next
      // connection arms — claiming it here would strand it on a socket that cannot answer.
      if (epoch !== this.#epoch) {
        return {
          sent,
          collapsed: this.#collapsed,
          remaining: this.#sendable().length,
          stoppedAt: mutation.key,
        };
      }
      // Settled by the server, or dropped by `clear()`, since the snapshot was taken. Skipped
      // rather than stopping the pass: nothing behind it moved, so the order invariant holds.
      if (!this.#stillSendable(mutation)) continue;
      mutation.status = 'inflight';
      mutation.attempts += 1;
      touched.push(mutation);
      try {
        await send(mutation);
        // Stays `inflight`. `send` resolving means the frame reached a socket — a browser
        // `WebSocket.send` on a CLOSING socket discards it and returns normally — so calling that
        // an ack drops the mutation on exactly the socket death this queue exists to survive.
        // Only `ack`/`fail` (the server) or `requeueInflight` (a lost connection) moves it on.
        //
        // A sender may settle the write itself before it returns — the page outbox does, over
        // HTTP. One it REFUSED keeps the error `fail` just recorded and is not counted as sent:
        // clearing it here put `{ status: 'failed', error: null }` on disk and reported a refused
        // write as a sent one.
        if (statusOf(mutation) === 'failed') continue;
        mutation.error = null;
        sent += 1;
      } catch (error) {
        // Settled inside `send` before it threw (the page outbox acks or fails it, then a merge may
        // raise): writing it back as `pending` would replay what the server already decided.
        if (this.#holds(mutation) && statusOf(mutation) !== 'failed') {
          mutation.status = 'pending';
          mutation.error = toQueueError(error);
          await this.#persist([mutation]);
        }
        return {
          sent,
          collapsed: this.#collapsed,
          remaining: this.#sendable().length,
          stoppedAt: mutation.key,
        };
      }
    }
    // Only what this pass touched AND the queue still holds: an entry the server settled during the
    // pass was already deleted by `ack`, and writing it back would resurrect it.
    await this.#persist(touched.filter((mutation) => this.#holds(mutation)));
    return {
      sent,
      collapsed: this.#collapsed,
      remaining: this.#sendable().length,
      stoppedAt: null,
    };
  }

  async clear(): Promise<void> {
    const keys = [...this.#mutations.keys()];
    this.#mutations = new Map();
    this.#tailSeq = 0;
    await this.#persist([], keys);
  }

  /**
   * Snapshots, never the live entries. `write` is a durable write — IndexedDB — and it is allowed
   * to await before it reads. Handed an entry itself, a store that resolves after the next pass has
   * moved on persists a status that was never true when it was called. BY KEY, never the whole
   * queue: a second tab's entries are not this tab's to overwrite or delete.
   */
  async #persist(puts: readonly QueuedMutation[], deletes: readonly string[] = []): Promise<void> {
    if (this.#abandoned) return;
    this.#writing += 1;
    this.#written += 1;
    for (const mutation of puts) this.#unread.add(mutation.key);
    for (const key of deletes) this.#unread.delete(key);
    try {
      await this.#store.write({
        puts: puts.map((mutation) => ({ ...mutation })),
        deletes,
        nextSeq: this.#nextSeq,
      });
    } finally {
      this.#writing -= 1;
    }
  }
}

/** Read through a call: `send` awaited in between, and the compiler still narrows to `inflight`. */
function statusOf(mutation: QueuedMutation): MutationStatus {
  return mutation.status;
}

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
import { QueueDisk } from './offline-queue-disk';
import { isUnsettled, OrderedEntries } from './offline-queue-order';
import type {
  DrainReport,
  MutationSender,
  MutationStatus,
  OfflineQueueOptions,
  QueuedMutation,
  QueueState,
  QueueStore,
} from './offline-queue-store';
import { adopted, queuedAs, toQueueError } from './offline-queue-store';
import { OfflineQueueAbandonedError, OfflineQueueFullError } from './page-errors';
import type { WireError } from './sync-protocol';

// The shapes and the memory store moved next door; their importers keep this path.
export {
  type DrainReport,
  MemoryQueueStore,
  type MutationSender,
  type MutationStatus,
  memoryQueueStore,
  type OfflineQueueOptions,
  type QueueChange,
  type QueuedMutation,
  type QueueState,
  type QueueStore,
  toQueueError,
} from './offline-queue-store';

export class OfflineQueue {
  readonly #disk: QueueDisk;
  readonly #maxQueued: number | undefined;
  readonly #mutations = new OrderedEntries();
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
  /** The entries whose first write the disk has yet to answer, and what their callers will be told. */
  readonly #taking = new Map<QueuedMutation, Promise<QueuedMutation>>();

  private constructor(store: QueueStore, state: QueueState, options: OfflineQueueOptions) {
    this.#disk = new QueueDisk(store);
    const max = options.maxQueued;
    this.#maxQueued =
      max === undefined ? undefined : finiteCount('OfflineQueue', 'maxQueued', max, 1);
    this.#mutations.seat(state.mutations.map((mutation) => ({ ...mutation })));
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
    await this.#disk.read((state, stands) => {
      // A change of this tab's that raced the read may not be in it: seated as read, a write waited
      // unsent and a dismissed one came back. So for those keys memory stands, present or gone; one
      // another tab settled meanwhile is sent once more, under a key the server has answered.
      const mine = this.all().filter(({ key }) => stands(key));
      const read = state.mutations.filter(({ key }) => !stands(key));
      this.#mutations.seat([...read.map((mutation) => ({ ...mutation })), ...mine]);
      this.#nextSeq = Math.max(this.#nextSeq, state.nextSeq);
    });
    await this.#reclaimInflight();
    if (this.owing) await this.#sayAgain();
  }

  /**
   * What the disk refused, once more. Never said, a write the server has saved is on the disk as one to
   * send, and the next page sends it: past the day its key is known, that saves it twice. The deletes
   * apart, because a full disk takes those alone.
   */
  async #sayAgain(): Promise<void> {
    const gone = [...this.#disk.refused].filter(([key]) => this.find(key) === undefined);
    await this.#persist(
      [],
      gone.map(([key, seq]) => ({ key, seq })),
    ).catch(() => undefined);
    // Not one whose caller is about to be told that it was not taken.
    const held = this.all().filter(
      (mutation) => this.#disk.refused.has(mutation.key) && !this.#taking.has(mutation),
    );
    await this.#persist(held).catch(() => undefined);
  }

  /** The disk has yet to take something: a `reload` tries again. */
  get owing(): boolean {
    return this.#disk.refused.size > 0;
  }

  /**
   * READ-ONLY re-read, safe without the drain lock: another tab queued, sent or refused writes this
   * one holds a stale copy of. Unlike `reload` it reclaims nothing and claims nothing — an entry
   * this tab has `inflight` keeps its state, an entry gone from the disk was settled elsewhere.
   * A read that a write of this tab's raced is retried: its snapshot may predate that write.
   */
  async refresh(): Promise<void> {
    for (let attempt = 0; attempt < 3 && !this.#abandoned; attempt += 1) {
      const state = await this.#disk.still();
      if (this.#abandoned) return;
      if (state === undefined) continue;
      this.#mutations.seat(adopted(this.all(), state.mutations, this.#disk.refused));
      this.#nextSeq = Math.max(this.#nextSeq, state.nextSeq);
      return;
    }
  }

  async #reclaimInflight(): Promise<void> {
    const reclaimed = this.all().filter((mutation) => mutation.status === 'inflight');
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
    return this.all().filter(isUnsettled);
  }

  /** The first of them: what every other one waits behind. Walks only the refused in front of it. */
  get head(): QueuedMutation | undefined {
    return this.#mutations.head;
  }

  all(): readonly QueuedMutation[] {
    return this.#mutations.all();
  }

  /** Forget one refused write. `false`, and nothing touched, for a key that is not one. */
  async dismiss(key: string): Promise<boolean> {
    const mutation = this.find(key);
    if (mutation?.status !== 'failed') return false;
    this.#mutations.delete(key);
    await this.#persist([], [mutation]);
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
    const floor = (await this.#disk.load()).nextSeq;
    if (this.#abandoned) throw new OfflineQueueAbandonedError({ name: args.name });
    this.#nextSeq = Math.max(this.#nextSeq, floor);
    const existing = this.find(args.key);
    if (existing && existing.status !== 'failed') {
      this.#collapsed += 1;
      // One write, so one answer: the disk may yet refuse it.
      return (await this.#taking.get(existing)) ?? existing;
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
    const mutation = queuedAs(this.#nextSeq, args);
    this.#nextSeq += 1;
    this.#mutations.add(mutation);
    const taken = this.#take(mutation, existing);
    this.#taking.set(mutation, taken);
    return await taken;
  }

  /** The first write of `mutation`, which took the key over from `before`: on the disk, or not taken. */
  async #take(mutation: QueuedMutation, before?: QueuedMutation): Promise<QueuedMutation> {
    const { key, faultedAt } = mutation;
    const owed = this.#disk.refused.get(key);
    try {
      await this.#persist([mutation]);
    } catch (error) {
      // A pass has sent it meanwhile: it is taken, whatever the disk says.
      if (mutation.faultedAt !== faultedAt) return mutation;
      // The caller is told it was not taken, so nothing may send it, and the key is as it was: the
      // refused write it held is the person's still, and what the disk says of it counts as before.
      // Not once the key was let go of meanwhile, or queued again: that is the later word on it.
      if (this.#mutations.holds(mutation)) {
        this.#mutations.delete(key);
        if (before) this.#mutations.add(before);
      }
      if (owed === undefined) this.#disk.refused.delete(key);
      else this.#disk.refused.set(key, owed);
      throw error;
    } finally {
      this.#taking.delete(mutation);
    }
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
    for (const mutation of this.all()) {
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

  /**
   * `mutation` goes on the wire at `at`, and until an answer settles it, it may be saved. On the disk
   * BEFORE it leaves: a page that dies with the write on the wire leaves nothing else to say so. As
   * `pending`, because `inflight` is this page's own word and another tab would take it for its own.
   * A mark later than `at` was made by a clock set back since, and counts from now. One a full disk
   * did not take is in memory alone, so it is written again with each send until there is room.
   */
  async leaving(mutation: QueuedMutation, at: number): Promise<void> {
    const { faultedAt = Number.POSITIVE_INFINITY, key } = mutation;
    if (faultedAt <= at && !this.#disk.refused.has(key)) return;
    mutation.faultedAt = Math.min(faultedAt, at);
    await this.#persist([{ ...mutation, status: 'pending' }]);
  }

  /** Server acknowledged: the mutation leaves the queue and its rebase entry can be committed. */
  async ack(key: string): Promise<void> {
    const mutation = this.find(key);
    if (!mutation) return;
    mutation.status = 'acked';
    this.#mutations.delete(key);
    await this.#persist([], [mutation]);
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
    return mutation.status === 'pending' && this.#mutations.holds(mutation);
  }

  /** Never sent on this connection. `inflight` is excluded: it is already on a socket. */
  #sendable(): readonly QueuedMutation[] {
    return this.all().filter((mutation) => mutation.status === 'pending');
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
        if (this.#mutations.holds(mutation) && statusOf(mutation) !== 'failed') {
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
    await this.#persist(touched.filter((mutation) => this.#mutations.holds(mutation)));
    return {
      sent,
      collapsed: this.#collapsed,
      remaining: this.#sendable().length,
      stoppedAt: null,
    };
  }

  async clear(): Promise<void> {
    const gone = this.all();
    this.#mutations.seat([]);
    await this.#persist([], gone);
  }

  /** An abandoned queue writes nothing back. */
  async #persist(
    puts: readonly QueuedMutation[],
    gone: readonly Pick<QueuedMutation, 'key' | 'seq'>[] = [],
  ): Promise<void> {
    if (!this.#abandoned) await this.#disk.write(puts, gone, this.#nextSeq);
  }
}

/** Read through a call: `send` awaited in between, and the compiler still narrows to `inflight`. */
function statusOf(mutation: QueuedMutation): MutationStatus {
  return mutation.status;
}

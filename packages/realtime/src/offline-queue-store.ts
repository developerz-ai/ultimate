// Single responsibility: what the durable mutation queue IS on disk — an entry, a queue's state,
// one keyed change to it — and the in-memory store tests and SSR run it on. The queue's rules
// (order, dedupe, only the server removes) are `offline-queue.ts`'s, which re-exports these. And how a
// thrown value is written down there, and what memory holds once the disk was read again.

import type { ActionPin } from '@ultimat3/core/page';
import { renderThrowable, stringField } from '@ultimat3/core/page';
import type { JsonValue } from './json';
import type { WireError } from './sync-protocol';

export type MutationStatus = 'pending' | 'inflight' | 'acked' | 'failed';

export interface QueuedMutation {
  /** Idempotency key. Supplied by the mutator, stable across retries and reloads. */
  readonly key: string;
  /** Monotonic per client. Never renumbered — rebase replays in this order. */
  readonly seq: number;
  readonly name: string;
  readonly input: JsonValue;
  /** The action's `http` pin, when the write was made against one (`pinned-wire.ts`). */
  readonly http?: ActionPin | undefined;
  readonly enqueuedAt: number;
  attempts: number;
  status: MutationStatus;
  error: WireError | null;
  /**
   * Epoch ms of the first time it was sent with nothing to say, since, what became of it: from then on
   * it may be saved, and the server remembers its key for a day (`outbox-verdict.ts`).
   */
  faultedAt?: number;
  /** Epoch ms of the next time a timer asks about it, in whichever tab (`outbox-ask-again.ts`). */
  askAt?: number;
  /** How far off that was when it was written, in ms: a clock set back since must not add to it. */
  askIn?: number;
  /** Refused with nobody able to say whether it was committed first (`outbox-verdict.ts`). */
  mayHaveLanded?: true;
}

/** What a caller queues: `at` is when it was made, epoch ms. `OfflineQueue.enqueue` takes it whole. */
export interface NewMutation {
  readonly key: string;
  readonly name: string;
  readonly input: JsonValue;
  readonly http?: ActionPin | undefined;
  readonly at?: number;
  /** When it was already sent once, and its answer lost. */
  readonly faultedAt?: number | undefined;
}

export const queuedAs = (seq: number, made: NewMutation): QueuedMutation => ({
  key: made.key,
  seq,
  name: made.name,
  input: made.input,
  ...(made.http === undefined ? {} : { http: made.http }),
  enqueuedAt: made.at ?? 0,
  attempts: 0,
  status: 'pending',
  error: null,
  ...(made.faultedAt === undefined ? {} : { faultedAt: made.faultedAt }),
});

export interface QueueState {
  readonly mutations: readonly QueuedMutation[];
  readonly nextSeq: number;
}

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

/**
 * One change to the durable queue: these entries written BY KEY, these keys deleted, and the
 * sequence floor. Never the whole queue — two tabs of one user share the store, and a whole-queue
 * save let the last tab to save erase the other's queued write.
 */
export interface QueueChange {
  readonly puts: readonly QueuedMutation[];
  readonly deletes: readonly string[];
  /**
   * The seq of each of `deletes`, in its order. A higher one under that key is another write, which
   * another tab queued since and was told so: a store shared by tabs leaves it, asked in the transaction
   * that deletes. A store that does not read `seqs` deletes by key alone, as before.
   */
  readonly seqs?: readonly number[];
  readonly nextSeq: number;
}

/** Is `held`, what a store has under the key deleted `at`, the entry `change` means? */
export const isMeant = ({ seqs }: QueueChange, at: number, held?: QueuedMutation): boolean =>
  (held?.seq ?? 0) <= (seqs?.[at] ?? Number.POSITIVE_INFINITY);

/** Durability seam: IndexedDB in the browser (`page-outbox.ts`), memory in tests. */
export interface QueueStore {
  load(): Promise<QueueState>;
  write(change: QueueChange): Promise<void>;
}

/**
 * What this tab holds once it has read `disk`, which another tab may have written: its own objects,
 * because a running pass knows an entry by identity, saying what the disk says of them. Not of the
 * `refused`, whose last change the disk did not take: there this tab knows better.
 */
export function adopted(
  held: Iterable<QueuedMutation>,
  disk: readonly QueuedMutation[],
  refused: Pick<ReadonlySet<string>, 'has'>,
): readonly QueuedMutation[] {
  const read = disk.filter(({ key }) => !refused.has(key));
  const unseen = new Map(read.map((mutation) => [mutation.key, mutation]));
  const kept: QueuedMutation[] = [];
  for (const mutation of held) {
    const copy = unseen.get(mutation.key);
    unseen.delete(mutation.key);
    // One on THIS tab's wire stays its own. Any other gone from the disk was settled elsewhere.
    if (mutation.status !== 'inflight' && !refused.has(mutation.key)) {
      if (copy === undefined) continue;
      // Whole, never field by field: a copy that left out `mayHaveLanded` told every other tab that
      // a write in doubt was not saved.
      for (const field of Object.keys(mutation)) Reflect.deleteProperty(mutation, field);
      Object.assign(mutation, copy);
    }
    kept.push(mutation);
  }
  return [...kept, ...[...unseen.values()].map((mutation) => ({ ...mutation }))];
}

export class MemoryQueueStore implements QueueStore {
  readonly #mutations = new Map<string, QueuedMutation>();
  #nextSeq = 1;

  async load(): Promise<QueueState> {
    return {
      mutations: [...this.#mutations.values()].map((m) => ({ ...m })),
      nextSeq: this.#nextSeq,
    };
  }

  async write(change: QueueChange): Promise<void> {
    change.deletes.forEach((key, at) => {
      if (isMeant(change, at, this.#mutations.get(key))) this.#mutations.delete(key);
    });
    for (const mutation of change.puts) this.#mutations.set(mutation.key, { ...mutation });
    this.#nextSeq = Math.max(this.#nextSeq, change.nextSeq);
  }
}

/** The one way to build the in-process queue store; the class is a type in the barrel only (`X_FACTORY_NAME_SPELLING`). */
export function memoryQueueStore(): MemoryQueueStore {
  return new MemoryQueueStore();
}

/** A thrown value as the queue records it — `code`, `cause`, `fix`, never a throw of its own. */
export function toQueueError(error: unknown): WireError {
  return {
    // `stringField`, not `shape?.code`: the sender is a transport the app supplied, so the probe
    // for "did it throw a coded error" is itself a property read on an app value. A getter that
    // throws escaped `drain`'s catch through the probe rather than the render — the same contract
    // break one line earlier than the one the comment below records.
    code: stringField(error, 'code') ?? 'X_TRANSPORT_UNAVAILABLE',
    // Whatever the sender threw. `String()` here escaped `drain`'s own catch, so the queue's
    // stop-at-the-first-failure contract broke on the failure it exists to record.
    cause: stringField(error, 'cause') ?? renderThrowable(error),
    fix: stringField(error, 'fix') ?? 'the queue retries on the next reconnect',
  };
}

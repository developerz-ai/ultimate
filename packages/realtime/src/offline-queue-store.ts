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
  /** Epoch ms of the server's first unexplained 5xx for this write (`outbox-verdict.ts`). */
  faultedAt?: number;
  /** Refused with nobody able to say whether it was committed first (`outbox-verdict.ts`). */
  mayHaveLanded?: true;
}

export interface QueueState {
  readonly mutations: readonly QueuedMutation[];
  readonly nextSeq: number;
}

/**
 * One change to the durable queue: these entries written BY KEY, these keys deleted, and the
 * sequence floor. Never the whole queue — two tabs of one user share the store, and a whole-queue
 * save let the last tab to save erase the other's queued write.
 */
export interface QueueChange {
  readonly puts: readonly QueuedMutation[];
  readonly deletes: readonly string[];
  readonly nextSeq: number;
}

/** Durability seam: IndexedDB in the browser (`page-outbox.ts`), memory in tests. */
export interface QueueStore {
  load(): Promise<QueueState>;
  write(change: QueueChange): Promise<void>;
}

/**
 * What this tab holds once it has read `disk`, which another tab may have written: its own objects,
 * because a running pass knows an entry by identity, saying what the disk says of them.
 */
export function adopted(
  held: Iterable<QueuedMutation>,
  disk: readonly QueuedMutation[],
): readonly QueuedMutation[] {
  const unseen = new Map(disk.map((mutation) => [mutation.key, mutation]));
  const kept: QueuedMutation[] = [];
  for (const mutation of held) {
    const read = unseen.get(mutation.key);
    unseen.delete(mutation.key);
    // One on THIS tab's wire stays its own. Any other gone from the disk was settled elsewhere.
    if (mutation.status !== 'inflight') {
      if (read === undefined) continue;
      // Whole, never field by field: a copy that left out `mayHaveLanded` told every other tab that
      // a write in doubt was not saved.
      for (const field of Object.keys(mutation)) Reflect.deleteProperty(mutation, field);
      Object.assign(mutation, read);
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
    for (const key of change.deletes) this.#mutations.delete(key);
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

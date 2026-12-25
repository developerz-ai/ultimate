// The page's outbox as an ISLAND reaches it: read off the page, never built. The page boot
// (`boot.ts`) is the one module that constructs it — IndexedDB, the queue, the drain listeners —
// so a writing island ships this reader and none of that (~7.5 kB it would otherwise carry).

import type { ActionPin } from '@ultimat3/core/page';
import type { JsonValue } from './json';
import type { WireError } from './sync-protocol';

export interface OutboxEntry {
  /** The idempotency key the write was first attempted under — the SAME key on every replay. */
  readonly key: string;
  /** The mutator's action name; the replay POSTs to `actionPath(name)` unless `http` pins it. */
  readonly name: string;
  readonly input: JsonValue;
  /**
   * The action's pin, as the document stamped it when the write was made — persisted, so a reload
   * replays it there.
   */
  readonly http?: ActionPin | undefined;
  /**
   * Epoch ms it was first sent, when it was and its answer was lost: it may be saved, and the outbox
   * asks about it for only as long as the server remembers its key. Absent: never sent.
   */
  readonly faultedAt?: number | undefined;
}

/** A queued write the server refused for good: what the user made, and why it was not taken. */
export interface RefusedWrite extends OutboxEntry {
  readonly error: WireError;
  /**
   * It may have been saved all the same: the server failed on it rather than said no, or an answer to
   * it was lost and nothing has said since what became of it. Have the person look before they send it
   * again, or it is there twice. `error.cause` does not say so: production masks the cause of a 5xx.
   */
  readonly mayHaveLanded?: true;
}

/** The refused half of an outbox. The framework's own always has it. */
export interface RefusalKeeper {
  /** The writes a replay was refused for good, in queue order: kept on disk until dismissed. */
  refused(): readonly RefusedWrite[];
  /** Forget one refused write: the page has shown it, or sent it again as a new one. */
  dismiss(key: string): Promise<void>;
}

/**
 * What a hook asks of the outbox the boot opened: queue a write, list them, replay them. The
 * refused half is optional here: an app's own double, written before it existed, still fits.
 */
export interface OutboxHandle extends Partial<RefusalKeeper> {
  enqueue(entry: OutboxEntry): Promise<void>;
  replay(): Promise<unknown>;
  pending(): readonly OutboxEntry[];
  /** Writes not yet taken by the server. `0` until the store has opened. */
  readonly size: number;
  /**
   * `listener` runs whenever `size` may have moved: a write queued, acked or refused, a queue
   * opened, a principal change. Returns the release.
   */
  subscribe(listener: () => void): () => void;
  /**
   * Re-reads the durable queue, which another tab of this user may have changed since, and tells
   * the listeners. What a write asks before deciding to queue behind older writes or to send.
   */
  refresh(): Promise<void>;
  /** Settles once the current principal's queue is open. */
  readonly ready: Promise<void>;
}

/**
 * What the slot holds beside the handle, for `resetPageRealtime` alone, which may be another bundle's
 * copy: `close` leaves nothing to send and no timer. Not on `OutboxHandle`, where an app would see it.
 */
export interface ResettableOutbox extends OutboxHandle {
  close?(): void;
}

/** Where the page keeps it: shared by every bundle on the page, as the record store is. */
export const OUTBOX_KEY: unique symbol = Symbol.for('ultimate.outbox');
export type OutboxHost = { [OUTBOX_KEY]?: ResettableOutbox };

/**
 * The outbox the page boot opened, or `undefined` on a page with no boot (nothing persisted). For a
 * hook that needs one: on a page of `boot-reader.ts` this look is what has it fetched.
 */
export function peekOutbox(): ResettableOutbox | undefined {
  return (globalThis as OutboxHost)[OUTBOX_KEY];
}

/** The one that is there, and no look for one: what replays or awaits an open outbox needs no other. */
export function seatedOutbox(): ResettableOutbox | undefined {
  return Object.getOwnPropertyDescriptor(globalThis, OUTBOX_KEY)?.value;
}

/**
 * The browser says it has no network. A request then is an attempt that can only fail — and a
 * failed attempt is still a request on the wire: measured, a reload taken offline replayed on open,
 * that POST failed, and the real one followed on `online`, so one write went out twice. The
 * `online` event is the outbox's replay trigger, so nothing is lost by waiting for it. Unknown (no
 * `navigator`) is not offline.
 */
export function knownOffline(): boolean {
  const navigator: unknown = Reflect.get(globalThis, 'navigator');
  return (
    typeof navigator === 'object' &&
    navigator !== null &&
    Reflect.get(navigator, 'onLine') === false
  );
}

// A client write, the one way: the mutator's optimistic twin into the store's OVERLAY (visible to
// every island before this returns), then its action over HTTP through core's one transport — the
// page runtime's, called off the page — with an idempotency key. The answer's records are adopted
// before the overlay goes — no flicker — and a refusal takes the overlay back. No socket writes.

import type { ConflictPolicy } from '@ultimat3/core/page';
import {
  isSuperseded,
  isUltimateError,
  pageClient,
  renderedActionPin,
  uuidV7,
} from '@ultimat3/core/page';
import type { JsonValue } from './json';
import { doubtful } from './landed-doubt';
import { knownOffline, type OutboxHandle, peekOutbox } from './outbox-slot';
import { OfflineQueueAbandonedError, ServerRenderLiveError } from './page-errors';
import { enterLane, installedPage, type PageWrites, pageRealtime } from './page-store';
import { mutationWire } from './pinned-wire';
import { isServerRender, ownedRelease, signalFor } from './reactivity';
import { carriedBy } from './record-store';

/**
 * What a hook needs from a mutator, and nothing a server holds: the name its action is routed
 * under, the optimistic twin, and the conflict policy. An island declares this beside its
 * component — the `mutator()` VALUE drags its server half into the bundle.
 *
 * `local` is declared with **method syntax** on purpose: TypeScript relates method parameters
 * bivariantly, so a twin typed over its own `tx` and parsed input assigns here with no cast.
 */
export interface MutatorLike {
  readonly name: string;
  /** Pure: no I/O, no clock, no randomness — it is REPLAYED over every server update. */
  local?(tx: unknown, input: unknown): void;
  /** `@ultimat3/core`'s one row-shaped vocabulary. Default `server-wins`. */
  readonly conflict?: ConflictPolicy;
}

/**
 * A callable mutator with its own in-flight count attached. Resolves with the action's output — or
 * with `undefined` when the network took nothing and the write went to the outbox, overlay kept.
 */
export type Mutate = ((input: JsonValue) => Promise<unknown>) & {
  /** Calls of this mutator the server has not answered yet. */
  readonly pending: number;
  /** Stop counting for this hook; the component's cleanup does too. A call made still settles. */
  release(): void;
  [Symbol.dispose](): void;
};

export interface MutationQueue extends Disposable {
  /** Optimistic writes the server has not answered yet, across every mutator on the page. */
  readonly pending: number;
  /** Writes the server refused since the page loaded. */
  readonly failed: number;
  /** Stop listening; the component's cleanup does too — the page-wide counts outlive it. */
  release(): void;
}

/** How a transport failure failed (`meta.failure`), or `undefined` for any other error. */
function transportFailure(error: unknown): unknown {
  if (!isUltimateError(error) || error.code !== 'X_CLIENT_TRANSPORT_FAILED') return undefined;
  return error.meta?.['failure'];
}

function notify(writes: PageWrites): void {
  for (const listener of writes.listeners) listener();
}

function count(writes: PageWrites, name: string, delta: number): void {
  const next = (writes.pending.get(name) ?? 0) + delta;
  if (next > 0) writes.pending.set(name, next);
  else writes.pending.delete(name);
  notify(writes);
}

/**
 * One version signal over the page's write counts, per hook: that bundle's reactive handle, plus
 * the release that takes its listener off the page — the counts outlive every component.
 */
function watch(hook: string, writes: PageWrites | undefined): [() => number, () => void] {
  const [version, setVersion] = signalFor(hook)(0);
  const listener = (): void => setVersion(version() + 1);
  if (writes === undefined) return [version, () => undefined];
  writes.listeners.add(listener);
  return [version, ownedRelease(() => writes.listeners.delete(listener))];
}

/**
 * After a reload the outbox still holds the writes the network refused, but the store holds only
 * synced truth — the persister never writes an overlay. So the first `useMutation` of a mutator on
 * the page re-applies its twin for each of those writes, in queue order, as the overlay keyed to
 * that write's idempotency key: a replay then settles or rolls it back exactly as a live write.
 */
function restoreOverlays(mutator: MutatorLike): void {
  const local = mutator.local;
  if (local === undefined) {
    // Nothing to paint, and still looked for now: a page that has none yet fetches it for this look
    // (`boot-reader.ts`), and at the first write the network may be gone.
    void pageRealtime().booted.then(() => void peekOutbox());
    return;
  }
  const page = installedPage('useMutation');
  // The boot opens the outbox; after it, so a queue the previous load left is on disk to read.
  void page.booted.then(async () => {
    const outbox = peekOutbox();
    if (outbox === undefined) return;
    await outbox.ready;
    const store = page.store;
    const shown = new Set(store.pending());
    for (const entry of outbox.pending()) {
      if (entry.name !== mutator.name || shown.has(entry.key)) continue;
      store.push(
        entry.key,
        (tx) => mutator.local?.(tx, entry.input),
        mutator.conflict ?? 'server-wins',
      );
    }
  });
}

/**
 * How long a write waits for the previous write of its mutator before the outbox takes it over.
 * Writes carry no client deadline (`clientFlight` never aborts one), so a POST on a half-open
 * socket can hang for minutes; ten seconds is past any answer a live server gives, and short of
 * the point a user gives up on the tap.
 */
export const LANE_WAIT_MS = 10_000;

/** The lane's `ready`, or `'late'` once `LANE_WAIT_MS` passed first. The timer goes either way. */
async function laneTurn(ready: Promise<void>): Promise<'turn' | 'late'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), LANE_WAIT_MS);
  });
  try {
    return await Promise.race([ready.then(() => 'turn' as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The page's outbox once the boot has finished opening it; `undefined` on a page with no boot. */
async function bootedOutbox(page: {
  readonly booted: Promise<void>;
}): Promise<OutboxHandle | undefined> {
  await page.booted;
  return peekOutbox();
}

export function useMutation(mutator: MutatorLike): Mutate {
  const server = isServerRender();
  const writes = server ? undefined : pageRealtime().writes;
  if (!server) restoreOverlays(mutator);
  const [version, release] = watch('useMutation', writes);
  const call = async (input: JsonValue): Promise<unknown> => {
    if (writes === undefined) throw new ServerRenderLiveError({ operation: 'useMutation()' });
    const page = installedPage('useMutation');
    // The pin the server stamped into this document, resolved ONCE: the outbox keeps it with the
    // write, so a replay goes where the write was aimed. Before anything is painted, counted or
    // queued: an input that cannot fill the pin is no write.
    const http = renderedActionPin(mutator.name);
    const wire = mutationWire(mutator.name, input, http);
    const issued = pageClient().scope.epoch;
    const key = `${mutator.name}:${uuidV7()}`;
    const local = mutator.local;
    // Called back through the mutator: `local` may be a method, and an unbound one loses `this`.
    const paint = (): void => {
      if (local === undefined) return;
      page.store.push(key, (tx) => mutator.local?.(tx, input), mutator.conflict ?? 'server-wins');
    };
    // Older writes still wait in the outbox: this one queues BEHIND them rather than overtaking
    // them over HTTP — a like queued offline and the unlike made once the network was back could
    // otherwise land swapped. The replay sends the queue in order, this write last, under its key.
    const queued = peekOutbox();
    // The browser SAYS it is offline (#777): a POST can only fail, so the write goes to the outbox
    // without one, and reaches the disk BEFORE its twin reaches the screen. Painted first, it was
    // durable only after the failed POST, the persister's flush and the queue write — a reload in
    // that window came back with the old count and an empty outbox. The `online` event replays it.
    const offline = queued !== undefined && knownOffline();
    if (!offline) paint();
    count(writes, mutator.name, 1);
    // The outbox may REFUSE: its queue's principal left mid-write (`X_OFFLINE_QUEUE_ABANDONED`),
    // or the disk would not take it. Nothing will ever send this write then, so its twin comes
    // off the screen and the caller is told — a rejected `mutate`, by code.
    //
    // And the hook has an await of its own — the POST — so WHOSE write this is was decided at the
    // call (`issued`): asked for after a principal change, the outbox is the next principal's, and
    // a write handed to it then would be queued, and sent, as them.
    //
    // `sentAt`: when its POST left, and nobody has answered it. The outbox asks about it for only as long
    // as the server remembers its key; refused here, the caller is told that it may be saved.
    const enqueue = async (outbox: OutboxHandle, sentAt?: number): Promise<void> => {
      try {
        if (pageClient().scope.epoch !== issued) {
          throw new OfflineQueueAbandonedError({ name: mutator.name });
        }
        await outbox.enqueue({
          key,
          name: mutator.name,
          input,
          ...(http === undefined ? {} : { http }),
          ...(sentAt === undefined ? {} : { faultedAt: sentAt }),
        });
      } catch (error) {
        page.store.drop(key);
        // A principal change is nobody's failure to report; a disk that refused the write is.
        if (!isUltimateError(error) || error.code !== 'X_OFFLINE_QUEUE_ABANDONED') {
          writes.failed += 1;
        }
        throw sentAt === undefined ? error : doubtful(error);
      }
    };
    /** The write is the outbox's: queued under its key, behind what is already there, replayed. */
    const viaOutbox = async (outbox: OutboxHandle): Promise<undefined> => {
      try {
        await enqueue(outbox);
        if (offline) {
          // Queued under the principal that made it; one that left since takes its page with it.
          if (pageClient().scope.epoch !== issued) {
            throw new OfflineQueueAbandonedError({ name: mutator.name });
          }
          paint();
        }
        void outbox.replay().catch(() => undefined);
        return undefined;
      } finally {
        count(writes, mutator.name, -1);
      }
    };
    // Offline, nothing is sent, so the lane below has nothing to order: the outbox's replay orders
    // the queue. Joining it held the write off the disk behind a POST that may never answer (a
    // half-open socket) — and a reload in that wait lost a write the user saw made (#777).
    if (offline) return viaOutbox(queued);
    // One lane per mutator NAME, page-wide: this write's network leg starts when the previous
    // one of the same mutator settled — sent, queued or refused. Two online calls (like, then
    // unlike) POSTed together could commit in either order, and the final row would contradict
    // the last overlay the user saw. The overlay above is never held back: the screen is at once.
    const lane = enterLane(writes, mutator.name);
    try {
      /** The lane's wait ran out: the write goes to the outbox, which orders whatever follows. */
      let late = false;
      // Only a write that found the lane busy awaits: an idle lane sends in this same tick.
      if (lane.ready !== undefined) {
        // Bounded only where a durable queue can take the write over; with none it waits its turn.
        if (queued === undefined) await lane.ready;
        else late = (await laneTurn(lane.ready)) === 'late';
        // Waiting is an await: a principal that left meanwhile does not get this write sent as
        // the next one — refused by the code the outbox path uses for the same departure.
        if (pageClient().scope.epoch !== issued) {
          page.store.drop(key);
          count(writes, mutator.name, -1);
          throw new OfflineQueueAbandonedError({ name: mutator.name });
        }
      }
      // Asked of the DURABLE queue, re-read now: another tab of this user may have queued writes this
      // tab's copy has not heard of yet, and sending past them reorders the user's intent.
      if (queued !== undefined && !late) {
        await queued.refresh().catch(() => undefined);
        // That read is an await: a principal that left meanwhile must not have this write POSTed, or
        // queued, as the next one. Refused by the code `enqueue` uses for the same departure.
        if (pageClient().scope.epoch !== issued) {
          page.store.drop(key);
          count(writes, mutator.name, -1);
          throw new OfflineQueueAbandonedError({ name: mutator.name });
        }
      }
      // Awaited, not returned: the lane opens for the next write only once this one is on disk.
      if (queued !== undefined && (late || queued.pending().length > 0)) {
        return await viaOutbox(queued);
      }
      let output: unknown;
      /** The records the answer carried, `type:key` — what the overlay may be settled against. */
      const carried = new Set<string>();
      // A browser that says it is offline lets nothing out: a POST that fails now was never sent.
      const sentAt = knownOffline() ? undefined : Date.now();
      let answeredOk = false;
      try {
        output = await page.services.send({
          method: wire.method,
          url: wire.url,
          body: wire.body,
          idempotencyKey: key,
          onEnvelope: (envelope) => carriedBy(envelope, carried),
          onResponse: (response) => {
            answeredOk = response.ok;
          },
        });
      } catch (error) {
        const failure = transportFailure(error);
        // No response at all — which is NOT "the write did not land": the POST may have committed
        // and lost its answer. The write is the outbox's now, under the SAME idempotency key, and
        // that replay is safe only because `mutator()` refuses a declaration without
        // `idempotent: true` (`X_MUTATOR_NOT_IDEMPOTENT`): the server reads the key and answers the
        // replay from its idempotency store, so the handler never runs twice. The overlay stays on
        // screen until the replay settles or refuses it. Only a page the boot opened
        // an outbox on can promise that; with none (no boot, so nothing on this page persists) the
        // write is refused like any other, never held in a memory queue a reload would silently lose.
        const outbox = failure === 'network' ? await bootedOutbox(page) : undefined;
        if (outbox !== undefined) {
          await enqueue(outbox, sentAt);
          return undefined;
        }
        if (failure === 'body') {
          // A 2xx whose body was not JSON: the write may well have landed, so it is neither queued
          // (a replay would be a second attempt) nor taken back — its overlay waits for the next
          // server row it touched. The caller is still told: nothing here can confirm it.
          page.store.awaitServer(key);
          writes.failed += 1;
          throw error;
        }
        page.store.drop(key);
        // A write superseded by a principal change DID land; it is the previous principal's, and
        // nothing about it is this page's failure to report.
        if (!isSuperseded(error)) writes.failed += 1;
        // Whatever threw over a 2xx, the write behind it is saved.
        throw answeredOk ? doubtful(error) : error;
      } finally {
        count(writes, mutator.name, -1);
      }
      try {
        // A row the answer did not carry keeps its overlay until the server's row reaches it.
        page.store.settle(key, carried);
      } catch (error) {
        // A custom merge that answered no row: the server's truth stands, and the caller is told.
        page.store.drop(key);
        throw doubtful(error);
      }
      return output;
    } finally {
      lane.leave();
    }
  };
  Object.defineProperty(call, 'pending', {
    get: (): number => {
      version();
      return writes?.pending.get(mutator.name) ?? 0;
    },
  });
  Object.assign(call, { release, [Symbol.dispose]: release });
  // `defineProperty` cannot widen a function type, so the assembled shape is asserted once, here.
  return call as Mutate;
}

/** Every write on the page, as two counts. Zero on a server render, where nothing is written. */
export function useMutationQueue(): MutationQueue {
  const writes = isServerRender() ? undefined : pageRealtime().writes;
  const [version, release] = watch('useMutationQueue', writes);
  return {
    release,
    [Symbol.dispose]: release,
    get pending() {
      version();
      let total = 0;
      for (const n of writes?.pending.values() ?? []) total += n;
      return total;
    },
    get failed() {
      version();
      return writes?.failed ?? 0;
    },
  };
}

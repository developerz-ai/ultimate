/**
 * The page's ONE outbox: writes a page could not send, persisted under the current principal and
 * replayed IN ORDER over HTTP, each under its own idempotency key.
 *
 * THE PROMISE, which every path here is judged by: a write a person made is saved exactly ONCE, or
 * they are told that it was not, or that it may have been (`mayHaveLanded`). So:
 *
 *   1. An entry leaves the disk on the APP's word alone: its yes, or its no. A yes from anybody else
 *      is no answer (`outbox-send.ts`), and the entry stays.
 *   2. From the first time it is sent, a write MAY be saved, and that is on the disk before the POST
 *      leaves (`OfflineQueue.leaving`). It goes on under the SAME key, which the server runs once.
 *   3. The server knows a key for a day. A write undecided for that long, less two hours for a clock
 *      that is off, is never sent again: it is refused, in doubt. One the APP turned away before it ran,
 *      or never sent, has no such day: it waits.
 *   4. A refusal is final only for the attempt it answers. With an earlier attempt unanswered it is in
 *      doubt too, unless the server names it the outcome of the key (`verdictOn`).
 *   5. What waits is asked about by whichever tab is open (`outbox-ask-again.ts`); each ask ends.
 *
 * The key carries all of it, so it is a `mutator()`'s promise. An action that is not `idempotent` has
 * none on the server: asked about after a lost answer it RUNS again, as it has since 21.0.0. The page
 * cannot tell before an answer comes, so all it does is never ask again once the app has said yes.
 *
 * Two ends are not told, by design: a principal change wipes the queue of the one who left, and a page
 * whose browser gives it no disk keeps the queue in memory, said once in the console. So does a full
 * disk with a write already being sent: a page that dies before the answer takes that one with it.
 */

import type { ClientScope, UltimateError } from '@ultimat3/core/page';
import {
  finiteCount,
  OUTBOX_DRAIN_MESSAGE,
  onRescope,
  pageClient,
  renderThrowable,
} from '@ultimat3/core/page';
import type { LocalStore } from './local-store-idb';
import { pageLocalStore, scopeKey } from './local-store-idb';
import type { DrainReport, QueueState, QueueStore } from './offline-queue';
import { memoryQueueStore, OfflineQueue } from './offline-queue';
import { type Asked, askAgain, UNREAD } from './outbox-ask-again';
import { delivery, type Held, type OutboxOverlays, type OutboxSend } from './outbox-deliver';
import { exclusive } from './outbox-lock';
import { sendOverHttp } from './outbox-send';
import {
  knownOffline,
  OUTBOX_KEY,
  type OutboxEntry,
  type OutboxHandle,
  type OutboxHost,
  type RefusalKeeper,
  type ResettableOutbox,
  seatedOutbox,
} from './outbox-slot';
import { type OutboxTabs, type OutboxTabsWindow, outboxTabs } from './outbox-tabs';
import { refusedWrites } from './outbox-verdict';
import { LocalStoreUnavailableError, OfflineQueueAbandonedError } from './page-errors';
import { peekPageRealtime } from './page-store';
import { type Rng, type Scheduler, timeoutScheduler } from './thundering-herd';

export type { OutboxOverlays } from './outbox-deliver';
export type { OutboxEntry, RefusedWrite } from './outbox-slot';

export interface PageOutbox extends OutboxHandle {
  enqueue(entry: OutboxEntry): Promise<void>;
  /** Sends everything queued, in order, stopping at the first write the network could not take. */
  replay(): Promise<DrainReport>;
  /**
   * Those writes, in queue order — what `useMutation` re-applies as overlays after a reload, so a
   * queued write is ON SCREEN until its replay settles or refuses it. Empty until `ready`.
   */
  pending(): readonly OutboxEntry[];
  /** Settles once the current principal's queue is open. */
  readonly ready: Promise<void>;
}

export interface OutboxOptions {
  readonly local: LocalStore | Promise<LocalStore>;
  readonly principal?: (() => ClientScope['principal']) | undefined;
  /**
   * One write, over HTTP. Default: `clientTransport` to the entry's pin or `actionPath(entry.name)` (`pinned-wire.ts`), adding every
   * record the answer carried (`type:key`) to `carried` — what its overlay settles against.
   * `scope` is the queue's owner (`scopeKey`), which the request must name; none on an unscoped page.
   * One of an app's own is taken at its word: it resolves for a write that is saved, and no other.
   */
  readonly send?: OutboxSend | undefined;
  readonly overlays?: (() => OutboxOverlays | undefined) | undefined;
  /**
   * Runs, and is awaited, before a write is queued. The boot hands it the record persister's
   * `flush`: a queued write is replayed over the rows it touched, so those rows reach the disk no
   * later than the write does — measured, a reload inside the persister's debounce came back with
   * the write queued and the post it liked missing, and showed the old count.
   */
  readonly beforeEnqueue?: (() => Promise<void>) | undefined;
  /**
   * The tie to this origin's other tabs, which share the durable queue: given `heard`, returns how
   * to announce this tab's own changes. `pageOutbox` passes a `BroadcastChannel`; none, no sync.
   */
  readonly tabs?: ((heard: (scope: string | null) => void) => OutboxTabs) | undefined;
  /** Where a refused write, or a disk that refused the queue, is said. Default `console.warn`. */
  readonly warn?: ((error: UltimateError) => void) | undefined;
  /** Epoch ms, what a write's day is measured on (`outbox-verdict.ts`). Default `Date.now`. */
  readonly now?: (() => number) | undefined;
  /** How the wait on a write still running on the server is armed. `pageOutbox`'s is a real timer. */
  readonly schedule?: Scheduler | undefined;
  readonly rng?: Rng | undefined;
  /**
   * The most writes queued at once, on every queue this outbox opens. Past it a NEW write is
   * refused (`X_OFFLINE_QUEUE_FULL`) and nothing queued is dropped. Absent: no ceiling.
   */
  readonly maxQueued?: number | undefined;
}

const EMPTY: DrainReport = { sent: 0, collapsed: 0, remaining: 0, stoppedAt: null };

export function localOutbox(options: OutboxOptions): PageOutbox {
  const principal =
    options.principal ?? ((): ClientScope['principal'] => pageClient().scope.principal);
  const send = options.send ?? sendOverHttp;
  // Refused HERE, where the outbox is built: inside `open` a bad ceiling would read as a refused
  // disk, and the memory fallback would throw it again with nobody to catch it.
  const ceiling =
    options.maxQueued === undefined
      ? {}
      : { maxQueued: finiteCount('localOutbox', 'maxQueued', options.maxQueued, 1) };
  const overlays =
    options.overlays ?? ((): OutboxOverlays | undefined => peekPageRealtime()?.store);
  /**
   * The open queue AND the scope it belongs to, as one value: a pass captures both when it starts,
   * so nothing it does later can be read off a principal that arrived since.
   */
  let held: Held | undefined;
  /**
   * Bumped by every principal change, SYNCHRONOUSLY. Anything here that resolves a queue after an
   * await compares it first: the answer to "whose queue" must be the one from before the await.
   */
  let epoch = 0;
  const warn = options.warn ?? ((error: UltimateError): void => console.warn(error));
  const now = options.now ?? ((): number => Date.now());
  const asks = askAgain({
    schedule: options.schedule,
    now,
    rng: options.rng ?? Math.random,
    replay: (answered) => void start(answered).catch(() => undefined),
  });
  /**
   * Whenever writes wait and no pass runs, a timer is on the one in front, whatever queued it. With none,
   * it is on the disk while that has yet to take what became of one: a pass tells it again.
   */
  const askLater = (head: Asked | undefined = held?.queue.head): void => {
    if (running === undefined) asks.arm(head ?? (held?.queue.owing ? UNREAD : undefined));
  };
  /** Re-read the durable queue (read-only) and tell this tab's listeners what it holds now. */
  const refreshHeld = async (): Promise<void> => {
    const now = held;
    if (now === undefined) return;
    await now.queue.refresh();
    if (held === now) notify();
  };
  const tabs = options.tabs?.((scope) => {
    // Another principal's queue is another scope's disk; `null` is "re-read whatever is held".
    if (held === undefined || (scope !== null && scope !== held.scope)) return;
    refreshHeld().catch((error: unknown) => {
      unavailable('the outbox could not be re-read', error);
      askLater(UNREAD);
    });
  });
  /** After this tab changed the disk: every other tab holding that scope re-reads it. */
  const announce = (scope: string | undefined): void => {
    if (scope !== undefined) tabs?.announce(scope);
  };
  /**
   * Told whenever the count may have moved. A listener that throws is rethrown on its own task:
   * reported like any uncaught error, and never the refusal of the write that moved the count.
   */
  const listeners = new Set<() => void>();
  const notify = (): void => {
    askLater();
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  };
  const unavailable = (what: string, error: unknown): void =>
    warn(new LocalStoreUnavailableError({ reason: `${what}: ${renderThrowable(error)}` }));

  /** Never rejects: a queue the disk would not open is a memory queue, said once by code. */
  const open = async (): Promise<void> => {
    const at = epoch;
    const who = principal();
    const scope = scopeKey(who);
    let queue: OfflineQueue;
    try {
      queue = await OfflineQueue.open(queueStore(await options.local, scope), ceiling);
    } catch (error) {
      unavailable('the outbox could not be opened', error);
      queue = await OfflineQueue.open(memoryQueueStore(), ceiling);
    }
    // The principal left while the disk was being read: this queue is the one that left with it,
    // and the handler that saw the change has already chained the next open.
    if (at !== epoch) {
      queue.abandon();
      return;
    }
    held?.queue.abandon();
    held = { queue, scope, signedIn: typeof who === 'string' };
    notify();
  };
  let ready = open();
  /** The current principal's queue: `ready` is re-made by a rescope, so it is re-read until still. */
  const current = async (): Promise<Held | undefined> => {
    for (;;) {
      const opening = ready;
      await opening;
      if (opening === ready) return held;
    }
  };
  let running: Promise<DrainReport> | undefined;
  /** A trigger landed while a pass ran: one more pass follows it, never one per trigger. */
  let again = false;

  const deliver = delivery({
    send,
    schedule: options.schedule,
    now,
    warn,
    overlays,
    asks,
    moved: (scope) => {
      notify();
      announce(scope);
    },
  });

  const letGo = (): void => {
    held?.queue.abandon();
    held = undefined;
    asks.disarm();
    epoch += 1;
  };
  onRescope((_next, prev) => {
    const gone = scopeKey(prev.principal);
    // SYNCHRONOUSLY, before anything is awaited: a pass parked inside `send` resumes into the next
    // principal's session, and the wipe below reaches the disk but never the pass. Abandoned, it
    // sends nothing more and writes nothing back.
    letGo();
    notify();
    // The single-flight slot is the principal's too: left set, the next principal's trigger JOINED
    // the abandoned pass — handed its report, another principal's key in it — and its own queue
    // was not drained until some later trigger. `settled` only clears a slot that is still its own.
    running = undefined;
    again = false;
    ready = ready.then(async () => {
      try {
        if (gone !== undefined) await (await options.local).wipe(gone);
      } catch (error) {
        // Still on disk, under the scope that left: unreachable from this principal, and the next
        // boot's `wipeOthers` takes it. Said, never thrown — a rejection here used to poison the
        // chain, so every later enqueue, replay and rescope on this tab failed with it.
        unavailable("the previous principal's outbox could not be wiped", error);
      }
      await open();
    });
  });

  /** One pass. A timer's stops before it sends when `answered` says another tab has asked since. */
  const start = (answered?: (head: Asked) => boolean): Promise<DrainReport> => {
    // Single flight: a trigger that lands while a replay is running JOINS it. Open, `online`,
    // the socket's reconnect and the service worker's drain arrive together, and each chaining
    // a pass of its own sent the head of the queue once per trigger whenever a send failed —
    // one write, several POSTs. What the running pass could not have seen — a write queued
    // after it re-read the store — gets exactly ONE follow-up pass, however many triggers
    // joined: `again` is a flag, never a count.
    if (running !== undefined) {
      again = true;
      return running;
    }
    asks.disarm();
    const pass = (async (): Promise<DrainReport> => {
      const now = await current();
      if (now === undefined) return EMPTY;
      // Checked when the pass STARTS, whoever asked (the socket's reconnect asks too): an
      // attempt the browser already knows cannot leave is a failed request on the wire and
      // nothing more. `online` asks again.
      if (knownOffline()) return { ...EMPTY, remaining: now.queue.pending().length };
      // One tab drains a principal's outbox at a time, and it drains what EVERY tab queued: the
      // queue is re-read under the lock, so a write another tab made since this one opened is
      // sent too, and an `inflight` entry — which only a pass holding this lock could have put
      // on the wire, and it is over — goes back to `pending`.
      return await exclusive(`ultimate-outbox:${now.scope ?? 'memory'}`, async () => {
        // Re-read under the lock: what another tab queued or sent since is this count too.
        await now.queue.reload();
        notify();
        const { head } = now.queue;
        if (head !== undefined && answered?.(head) === true) {
          return { ...EMPTY, remaining: now.queue.pending().length };
        }
        return await now.queue.drain(deliver(now));
      });
    })();
    const settled = (report?: DrainReport): void => {
      if (running !== pass) return;
      running = undefined;
      // Only after a pass that reached the end: one stopped by a failure leaves the rest to the
      // timer, or to the next trigger, whichever comes first.
      if (again && report !== undefined && report.stoppedAt === null) {
        void self.replay().catch(() => undefined);
      }
      again = false;
      askLater();
    };
    running = pass;
    pass.then(settled, () => settled());
    return pass;
  };

  const self: PageOutbox & RefusalKeeper & ResettableOutbox = {
    enqueue: async (entry) => {
      // WHOSE queue is decided now, before anything is awaited: resolved after the flush below,
      // a write issued under one principal and parked there was queued — and sent — as the next.
      // A queue still opening is waited for, and belongs to this call only if nobody left since.
      const at = epoch;
      const mine = held ?? (await current());
      if (mine === undefined || at !== epoch) {
        throw new OfflineQueueAbandonedError({ name: entry.name });
      }
      // A disk that refused the rows must not also cost the write: the intent still goes on disk.
      await options.beforeEnqueue?.().catch(() => undefined);
      // Abandoned meanwhile, it refuses by the same code.
      await mine.queue.enqueue(entry);
      notify();
      announce(mine.scope);
    },
    replay: () => start(),
    get size(): number {
      return held?.queue.pending().length ?? 0;
    },
    pending: () =>
      (held?.queue.pending() ?? []).map(({ key, name, input, http }) => ({
        key,
        name,
        input,
        ...(http === undefined ? {} : { http }),
      })),
    refused: () => refusedWrites(held?.queue.all() ?? []),
    dismiss: async (key) => {
      const mine = await current();
      if (mine === undefined || !(await mine.queue.dismiss(key))) return;
      notify();
      announce(mine.scope);
    },
    refresh: async () => {
      await current();
      await refreshHeld();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get ready(): Promise<void> {
      return ready;
    },
    close: letGo,
  };
  return self;
}

/** Persisted under the principal; an UNSCOPED page queues in memory only, and loses it on reload. */
function queueStore(local: LocalStore, scope: string | undefined): QueueStore {
  if (scope === undefined) return memoryQueueStore();
  return {
    load: async (): Promise<QueueState> =>
      (await local.queue(scope)) ?? { mutations: [], nextSeq: 1 },
    write: (change) => local.writeQueue(scope, change),
  };
}

/**
 * The page's outbox, created once per tab. In a browser it replays on open, on `online`, and on the
 * service worker's drain message; with no `document` it is a memory queue that listens for nothing.
 */
export function pageOutbox(
  options: Pick<OutboxOptions, 'beforeEnqueue' | 'maxQueued'> = {},
): PageOutbox {
  const host = globalThis as OutboxHost;
  const existing = seatedOutbox();
  // Only this function seats one, so what is there is always a `PageOutbox`.
  if (existing !== undefined) return existing as PageOutbox;
  const browser = Reflect.has(globalThis, 'document');
  const outbox = localOutbox({
    local: pageLocalStore(),
    beforeEnqueue: options.beforeEnqueue,
    maxQueued: options.maxQueued,
    // Every tab of this user shares the durable queue; each re-reads it when another changes it.
    ...(browser
      ? {
          schedule: timeoutScheduler,
          tabs: (heard) => outboxTabs(globalThis as OutboxTabsWindow, heard),
        }
      : {}),
  });
  Object.defineProperty(host, OUTBOX_KEY, { value: outbox, configurable: true });
  if (browser) {
    listenForDrain(outbox);
    if (!knownOffline()) void outbox.replay().catch(() => undefined);
  }
  return outbox;
}

/**
 * The two drain signals a page can receive: the service worker's `sync` (posted to every open tab
 * as `OUTBOX_DRAIN_MESSAGE`), and the browser coming back `online`. A replay that fails leaves the
 * queue as it was — the next signal tries again — so its rejection is not the listener's to raise.
 */
export function listenForDrain(outbox: Pick<PageOutbox, 'replay'>): () => void {
  const replay = (): void => {
    if (!knownOffline()) void outbox.replay().catch(() => undefined);
  };
  const worker: EventTarget | undefined = Reflect.get(
    Reflect.get(globalThis, 'navigator') ?? {},
    'serviceWorker',
  );
  const onMessage = (event: Event): void => {
    const data: unknown = Reflect.get(event, 'data');
    if (
      typeof data === 'object' &&
      data !== null &&
      Reflect.get(data, 'type') === OUTBOX_DRAIN_MESSAGE
    ) {
      replay();
    }
  };
  worker?.addEventListener('message', onMessage);
  globalThis.addEventListener('online', replay);
  return () => {
    worker?.removeEventListener('message', onMessage);
    globalThis.removeEventListener('online', replay);
  };
}

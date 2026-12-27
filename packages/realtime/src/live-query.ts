// Tier 2: live queries. Registration, per-subscriber authz, snapshot, patch stream.
//
// The rule this file exists to enforce: **policy is evaluated once per subscriber, never once per
// query**. The DB read is shared across subscribers of the same query id IN ONE TENANT
// (`live-tenant.ts`); the authz decision is not shared at all. Two actors on one live query see two different result sets, and a row that fails an actor's
// policy is never sent to that actor — it arrives as a `delete` if they hold it, and is dropped
// otherwise.

import { type Clock, systemClock, uuidV7 } from '@ultimat3/core';
import { queryHash } from '@ultimat3/query';
import type { ChangeEvent } from './changefeed';
import { CommitDoor } from './commit-door';
import { CURSOR_ID_LIMIT, type LiveCursor, makeCursor } from './cursor';
import { CursorTrust, signCursor } from './cursor-sign';
import { detach, reportDetached } from './detach';
import { LiveQueryUnknownError } from './errors';
import { dependencyFailures } from './failure-report';
import type { LiveQueryDefinition, LiveSubscription } from './live-contract';
import { DeliveryCounts, deliverChange } from './live-deliver';
import { LiveEntries } from './live-entries';
import { type FanoutDeps, repairSubscriber, repairWindow } from './live-fanout';
import { floorAfterRead } from './live-floor';
import type { LiveQueryRegistryOptions } from './live-query-options';
import { reauthorizeSocket } from './live-reauth';
import { repairEveryWindow, repairSocket } from './live-repair';
import { landRead } from './live-reread';
import { resumeOnto } from './live-resume';
import { OwedWindows } from './live-retry';
import { snapshotFrame } from './live-send';
import { type Charge, type SubscribeArgs, spendOnce } from './live-spend';
import { liveTenantOf, windowId } from './live-tenant';
import { fillWindow, type Landing, noteTraceparent, type QueryEntry } from './query-window';
import { ReadPlaces } from './read-places';
import type { SyncSocket } from './socket';
import { type Subscriber, SubscriberGate } from './subscriber-gate';
import { SubscriptionBook, subscriptionKey } from './subscription-book';
import type { Frame } from './sync-protocol';
import { timeoutScheduler } from './thundering-herd';
import { isPlaceHere, reaches, revives, type Standing, standing, stateOf } from './window-version';

export {
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_LANE_DEPTH,
  type LiveQueryRegistryOptions,
} from './live-query-options';

/** One subscribe on its way: what it asked, who asks, and what a read costs it. */
interface Asked extends SubscribeArgs {
  readonly sid: string;
  /** The actor everything here is decided for. One the socket no longer carries is served again. */
  readonly who: Subscriber;
}

export class LiveQueryRegistry {
  readonly #definitions = new Map<string, LiveQueryDefinition>();
  /** Indexed by the relations each window reads (`live-entries.ts`): a change is work for few. */
  readonly #entries: LiveEntries;
  /** Keyed by `(socket, sid)`, never by `sid` alone — `subscription-book.ts` owns why. */
  readonly #book: SubscriptionBook;
  readonly #options: LiveQueryRegistryOptions;
  readonly #clock: Clock;
  readonly #gate: SubscriberGate;
  /** Whether a resume may be decided from the cursor a client sent (`cursor-sign.ts`). */
  readonly #trust: CursorTrust;
  /** What one lane needs, and nothing this class holds beyond it. */
  readonly #fanout: FanoutDeps;
  /** Windows a page is behind on with no change on its way to say so (`live-retry.ts`). */
  readonly #owed: OwedWindows;
  /** Where a change waits until a read would hold it (`commit-door.ts`). */
  readonly #door: CommitDoor;
  /** The first definition's that says: every one of them reads the database the changes are of. */
  #commits: LiveQueryDefinition['commits'];
  #lastLsn = '';
  /**
   * This node's mark for a window read before it held any position: unique to the process, and
   * `!` sorts below every hex digit, so every real change is above it.
   */
  readonly #origin = `!${uuidV7()}`;
  readonly #counts: DeliveryCounts;

  constructor(options: LiveQueryRegistryOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemClock;
    this.#gate = new SubscriberGate(options);
    this.#trust = new CursorTrust(options);
    const schedule = options.schedule ?? timeoutScheduler;
    this.#owed = new OwedWindows({
      pay: (entry) => entry.lock.run(() => repairWindow(this.#fanout, entry)),
      failures: dependencyFailures('live.reread'),
      schedule,
    });
    const { owe } = this.#owed;
    this.#entries = new LiveEntries({ ...options, places: new ReadPlaces(schedule), owe });
    // The book owns the caps because it is the only thing that can answer them in O(1).
    this.#book = new SubscriptionBook(options);
    this.#fanout = { gate: this.#gate, source: options.source, clock: this.#clock, owe };
    this.#counts = new DeliveryCounts(options.maxLaneDepth);
    this.#door = new CommitDoor({
      reader: () => this.#commits?.(),
      read: (table) => this.#entries.readersOf(table).size > 0,
      pass: (change) => this.#pass(change),
      late: (tables) => {
        for (const table of tables ?? [undefined]) {
          for (const entry of this.#entries.readersOf(table)) entry.stale = true;
        }
      },
      failures: dependencyFailures('live.commits'),
      schedule,
      now: () => this.#clock.monotonic(),
    });
  }

  /** `live.rows_denied` for this node: rows a subscriber's policy refused since boot. */
  get rowsDenied(): number {
    return this.#gate.rowsDenied;
  }

  /** `live.gate_failed` for this node: gates that raised instead of deciding. Never a denial. */
  get gateFailures(): number {
    return this.#gate.gateFailures;
  }

  /** `live.cursors_refused`: cursors without a sig minted for them, each answered a cold start. */
  get cursorsRefused(): number {
    return this.#trust.cursorsRefused;
  }

  /** `live.changes_stale`: changes at or below a window's own lsn, refused rather than folded. */
  get staleChanges(): number {
    return this.#counts.staleChanges;
  }

  /** `live.changes_shed`: window deliveries a full lane refused, each repaired by a re-read. */
  get changesShed(): number {
    return this.#counts.changesShed;
  }

  /**
   * Every window on this node is presumed to have missed a change, so nothing may be patched or
   * served out of one until it has been re-read, and every subscriber is re-snapshotted.
   *
   * The `sync` node calls this when the change stream skips a sequence: over core NATS a fanout is
   * at-most-once, and a node that missed eleven changes during a reconnect otherwise holds a window
   * whose lsn never moved, subscribers whose cursors never moved, and therefore nothing that would
   * ever ask for a re-snapshot. The repair lands on the next change the node hears (every stale
   * window is its target), or shortly without one (`live-retry.ts`), or at once when the stream said
   * so with no change behind it: a bus reconnect or a replicator resync calls `repairMarked()`.
   *
   * `entity` — the RELATION, as on `ChangeEvent.table` — narrows it to the windows that read it:
   * a filtered write (`updateWhere`/`deleteWhere`) names its table but no row, and staling every
   * window on the node for it re-read every live query in the process on each bulk write.
   */
  invalidate(entity?: string): number {
    let marked = 0;
    if (entity === undefined) this.#door.missed();
    for (const entry of this.#entries.readersOf(entity)) {
      entry.stale = true;
      for (const subscription of entry.subscribers.values()) {
        subscription.socket.markDesynced(subscription.sid);
        marked += 1;
      }
    }
    return marked;
  }

  register(definition: LiveQueryDefinition): this {
    this.#definitions.set(definition.name, definition);
    this.#commits ??= definition.commits;
    return this;
  }

  definition(name: string): LiveQueryDefinition | undefined {
    return this.#definitions.get(name);
  }

  subscriberCount(qid: string): number {
    return this.#entries.get(qid)?.subscribers.size ?? 0;
  }

  /** One socket's subscription. A sid alone does not identify one — see `subscription-book.ts`. */
  subscription(socketId: string, sid: string): LiveSubscription | undefined {
    return this.#book.get(socketId, sid);
  }

  /**
   * Subscribe or resume. Returns the frame this subscriber needs: a `snapshot` on a cold start or a
   * blown reconnect budget, a `patch` when the cursor is inside the retained window.
   */
  subscribe(args: SubscribeArgs): Promise<{ subscription: LiveSubscription; frame: Frame }> {
    return this.#subscribe(args, { due: true });
  }

  /** `charge.due` false: a re-seat, whose subscription was paid for when it was first made. */
  async #subscribe(
    args: SubscribeArgs,
    charge: Charge,
  ): Promise<{ subscription: LiveSubscription; frame: Frame }> {
    const definition = this.#definitions.get(args.name);
    // A name this node never registered, and not a protocol skew: the frame parsed, the version
    // matched, and one string in it names nothing. Reporting it as `X_PROTOCOL_VERSION` handed the
    // client "x build && redeploy the client" for a typo no rebuild changes.
    if (!definition) throw new LiveQueryUnknownError({ name: args.name });
    const sid = args.sid ?? uuidV7();
    // Everything this subscribe can be refused for, decided in one synchronous step BEFORE the
    // first await — the caps and the sid both. Read at the top and acted on three awaits later,
    // they were bypassed by the ordinary case: one WebSocket write carrying N subscribe frames,
    // dispatched concurrently, N of them reading a count nothing had grown yet.
    const slot = this.#book.reserve(args.socket, sid);
    try {
      for (;;) {
        // `authorize`, the read and the row pass all await, and a re-auth that lands under them
        // re-decides only what is ATTACHED. So one decided for an actor the socket no longer carries
        // is seated nowhere, and decided again for the one it does.
        const who: Subscriber = { sid, actor: args.socket.actor };
        try {
          const served = await this.#subscribeReserved(definition, { ...args, sid, who }, charge);
          if (served !== null) return served;
        } catch (error) {
          // Refused as somebody the socket is no more: that says nothing of who it is now.
          if (args.socket.actor === who.actor) throw error;
        }
      }
    } finally {
      // After the attach on every path, so the slot is only ever given back to a count that has
      // already grown — or, on a failure, to one that never will.
      slot.release();
    }
  }

  async #subscribeReserved(
    definition: LiveQueryDefinition,
    args: Asked,
    charge: Charge,
  ): Promise<{ subscription: LiveSubscription; frame: Frame } | null> {
    await definition.authorize?.({ actor: args.who.actor, input: args.input });
    // The window is the subscriber's TENANT's: two orgs on one `(query, input)` are two entries,
    // two reads and two retained rings, so no shared row ever stands between them and a policy.
    const tenant = liveTenantOf(args.who.actor);
    // The PARSED input's id when the definition can name it: a key the schema strips is no window.
    const queryId = (await definition.queryId?.(args.input)) ?? queryHash(args.name, args.input);
    const qid = windowId(queryId, tenant);
    // After this subscriber's own decision, never before it: resolving a shape for a caller who
    // may not subscribe is work an unauthorized client gets to schedule.
    const prepared = await definition.prepare?.(args.input);

    const entry = this.#entries.seat(qid, definition, args.input, tenant, prepared);
    noteTraceparent(entry, args.traceparent);
    const window = stateOf(entry);
    window.arriving += 1;
    try {
      // Charged where a read happens, never from the cursor's say-so (`live-spend.ts`).
      const pay = () => spendOnce(definition, args.socket, charge, this.#clock);
      return await this.#serve(entry, args, pay);
    } finally {
      // The entry was born above, before anything could fill it. Everything between can throw — the
      // snapshot, the resume, the window's own read deadline — and `unsubscribe` is the only other
      // removal path, reachable only through a subscription that then was never attached.
      window.arriving -= 1;
      this.#entries.dropIfUnheld(qid, entry);
    }
  }

  /** The half of a subscribe that runs against a live entry, so its failures can be undone. */
  async #serve(
    entry: QueryEntry,
    args: Asked,
    pay: () => Promise<void>,
  ): Promise<{ subscription: LiveSubscription; frame: Frame } | null> {
    const { who } = args;
    const qid = entry.qid;
    const now = this.#clock.now().getTime();

    // A cursor is CLIENT data, and its `qid` names the window whose retained patches a resume
    // replays. One that names another window — the same browser, signed in to another org, or a
    // forged frame — is not a position in this one: it is a cold start, never a replay of a ring
    // this subscriber's window does not own.
    //
    // Nor is ANY cursor a position in a window known to have missed a change: the ring still
    // answers a delta for it, and that delta is the hole. A stale entry serves cold starts only.
    // Nor is a cursor whose `sig` is not its own, or is missing: its ids are read as rows this
    // subscriber HOLDS. Asked last, so only a cursor that would otherwise resume is counted.
    // A full cursor, before or after, may not name all its page holds: that page is sent the window.
    const back =
      args.cursor?.qid === qid && !entry.stale && this.#trust.admits(args.cursor, who)
        ? args.cursor
        : undefined;
    if (back !== undefined && back.ids.length < CURSOR_ID_LIMIT && isPlaceHere(entry, back.lsn)) {
      // Of what is retained, and taken before that is: what moved the window since is seen below.
      let { retained: version } = stateOf(entry);
      const resumed = await resumeOnto(
        {
          source: this.#options.source,
          budget: this.#options.budget,
          clock: this.#clock,
          gate: this.#gate,
          read: async () => {
            await pay();
            const read = await this.#fill(entry);
            version = read.version;
            return await this.#judged(entry, who, read);
          },
          fill: async () => {
            await pay();
            version = (await this.#fill(entry)).version;
          },
        },
        entry,
        who,
        back,
        now,
      );
      const cut = resumed?.frame.type === 'patch' && resumed.cursor.ids.length >= CURSOR_ID_LIMIT;
      if (resumed !== null && !cut) return this.#seat(entry, args, resumed, version);
    }

    // Of another node, or ahead of what is retained: nobody can tell what the page missed, so it is
    // sent the rows held here, and no read is made or charged. Not rows older than its own: then it is.
    const kept = back !== undefined && reaches(entry, back.lsn);
    let served = kept ? await this.#judged(entry, who, standing(entry)) : undefined;
    if (served === undefined || (back !== undefined && revives(entry, back, served.rows))) {
      await pay();
      served = await this.#judged(entry, who, await this.#fill(entry));
    }
    const { rows, lsn, version } = served;
    const cursor = signCursor(makeCursor(qid, lsn, rows, now, entry.rowKey), who);
    const frame = snapshotFrame(entry, who.sid, rows, cursor);
    return this.#seat(entry, args, { cursor, frame }, version);
  }

  /** Scoped to the socket that asked: a client may only drop its own subscription. */
  unsubscribe(socketId: string, sid: string): void {
    const subscription = this.#book.get(socketId, sid);
    if (!subscription) return;
    this.#book.delete(socketId, sid);
    subscription.socket.queries.delete(sid);
    subscription.socket.clearDesynced(sid);
    const entry = this.#entries.get(subscription.qid);
    if (!entry) return;
    entry.subscribers.delete(subscriptionKey(socketId, sid));
    // An entry with no subscribers stops costing a matcher and a change window.
    this.#entries.dropIfUnheld(subscription.qid, entry);
  }

  unsubscribeSocket(socketId: string): void {
    for (const subscription of this.#book.ofSocket(socketId)) {
      this.unsubscribe(socketId, subscription.sid);
    }
    // Held or not: a socket re-authed while holding nothing is remembered by nothing else.
    this.#book.forgetSocket(socketId);
  }

  /** Sockets the spanning caps still remember a key for. A leak is this number not falling. */
  get trackedSockets(): number {
    return this.#book.trackedSockets;
  }

  /** Live subscriptions one principal (`actor:<id>` / `address:<ip>`) holds on this node. */
  actorCount(principal: string): number {
    return this.#book.actorCount(principal);
  }

  /** Actor changed mid-connection — re-decided per subscription; `live-reauth.ts` owns how. */
  async reauthorize(socket: SyncSocket, decided?: () => void): Promise<readonly string[]> {
    const dropped = await reauthorizeSocket(
      {
        book: this.#book,
        gate: this.#gate,
        unsubscribe: (socketId, sid) => this.unsubscribe(socketId, sid),
        tenantOf: (qid) => this.#entries.get(qid)?.tenant,
        // A re-seat is the subscription it already was, so it is never charged again.
        resubscribe: (args) => this.#subscribe(args, { due: false }),
        ...(decided === undefined ? {} : { decided }),
      },
      socket,
    );
    // The windows are as they were, and a change may be long in coming: the new actor is shown its
    // own rows of them now.
    if (socket.desynced.size > 0) detach(this.repair(socket), 'live.reauthorize', socket.id);
    return dropped;
  }

  /**
   * The newest change position a read here holds. What a node's snapshot may claim
   * (`liveQueryDefinition`'s `lsn`): a read begun after it holds at least that change, and every
   * later change is above it. `''` before the first.
   */
  get lastLsn(): string {
    return this.#lastLsn;
  }

  /** One change off the feed, fanned out once a read would hold it. The frames it became. */
  deliver(change: ChangeEvent): Promise<number> {
    return this.#door.arrive(change);
  }

  /** Fan one change out, every query id in its own lane — `live-deliver.ts` owns why. */
  async #pass(change: ChangeEvent): Promise<number> {
    if (change.lsn > this.#lastLsn) this.#lastLsn = change.lsn;
    return await deliverChange(
      this.#entries.targets(change.table),
      this.#fanout,
      change,
      this.#counts,
    );
  }

  /** This socket's marked subscriptions, repaired now it can take a frame: Bun's `drain`. */
  repair(socket: SyncSocket): Promise<number> {
    return repairSocket(this.#fanout, this.#book, this.#entries, socket);
  }

  /** The node's sweep: every window owing a mark, each in its lane, one read a window at most. */
  repairMarked(): Promise<number> {
    return repairEveryWindow(this.#fanout, this.#entries);
  }

  /**
   * The subscription seated and its frame sent, in one step, so nothing about the window can reach
   * the page before its rows do. `null` when the socket carries another actor by now.
   */
  #seat(
    entry: QueryEntry,
    { socket, who, answer }: Asked,
    { cursor, frame }: { readonly cursor: LiveCursor; readonly frame: Frame },
    version: number,
  ): { subscription: LiveSubscription; frame: Frame } | null {
    if (socket.actor !== who.actor) return null;
    const { sid } = who;
    const subscription = this.#attach(entry, socket, sid, cursor);
    const refused = answer?.(frame) === false;
    // The policy pass ran outside the lane, so the window may have moved between the rows this
    // subscriber was served and this step: what moved is in neither their frame nor their patches.
    const behind = stateOf(entry).version !== version;
    if (refused || behind) socket.markDesynced(sid);
    if (socket.closed) this.unsubscribe(socket.id, sid);
    // A refused frame is the drain's. One the caller still has to send goes before the window does.
    else if (behind && answer === undefined) this.#owed.owe(entry);
    else if (behind && !refused) {
      const level = entry.lock.run(() => repairSubscriber(this.#fanout, entry, subscription));
      detach(level, 'live.level', sid);
    }
    // Stale with nobody on it, it was owed to no one until now.
    if (entry.stale) this.#owed.owe(entry);
    return { subscription, frame };
  }

  #attach(
    entry: QueryEntry,
    socket: SyncSocket,
    sid: string,
    cursor: LiveCursor,
  ): LiveSubscription {
    // Before anything is written: a re-auth during the read may have moved this socket to a
    // principal that never had room for it.
    this.#book.assertAttachable(socket, sid);
    const subscription: LiveSubscription = {
      sid,
      qid: entry.qid,
      socket,
      input: entry.input,
      definition: entry.definition,
      cursor,
      admitted: socket.actor,
    };
    // The entry's own map takes the SAME composite key: a sid alone would collide across sockets
    // here exactly as it did in the book, and `unsubscribe` deletes from both by one identity.
    entry.subscribers.set(subscriptionKey(socket.id, sid), subscription);
    this.#book.add(subscription);
    socket.queries.set(sid, entry.qid);
    socket.clearDesynced(sid);
    return subscription;
  }

  /**
   * One read, then one policy pass per subscriber. Never one read per subscriber — and never a
   * partial pass: a gate that fails raises out of `subscribe`, because a snapshot missing the rows
   * nobody could decide about is a short result set this subscriber would render as the whole one.
   */
  async #judged(entry: QueryEntry, who: Subscriber, from: Standing): Promise<Standing> {
    return { ...from, rows: await this.#gate.filterRows(entry, who, from.rows) };
  }

  /** The window, read for whoever asks now, with the pages already on it told what that moved. */
  async #fill(entry: QueryEntry): Promise<Standing> {
    const window = await fillWindow(entry, (landing) => this.#told(entry, landing));
    const lsn = floorAfterRead(this.#options.source, entry, window, {
      lastLsn: this.#lastLsn,
      origin: this.#origin,
    });
    return { rows: window.rows, version: window.version, lsn };
  }

  /** Never rejects: the page that asked for the read has its rows, whatever befell the others. */
  async #told(entry: QueryEntry, landing: Landing): Promise<void> {
    await landRead(this.#fanout, entry, landing).catch((error: unknown) => {
      reportDetached(error, 'live.land', entry.qid);
    });
  }
}

// The client's declared channels: one membership per topic however many components hold it, the
// per-channel cursor that decides duplicate from new, and the catch-up read a `replay-gap` or a
// new epoch triggers. `records` frames go to the store and nowhere else; `events` go to handlers.

import { holdCatchUp } from './catch-up-hold';
import type { CatchUpRecords } from './channel-catch-up';
import { assertRoster, readPresence } from './channel-presence';
import {
  type ChannelEntry,
  type ChannelHandlers,
  type ChannelMembership,
  type ChannelRef,
  type ChannelState,
  echoes,
  isTransientRefusal,
  sidOf,
} from './client-channel-entry';
import { carriedBy, type RecordKey } from './record-key';
import type { RecordStore } from './record-store';
import type {
  ChannelEventsFrame,
  ChannelRecordsFrame,
  ReplayGapFrame,
  SubscribeFrame,
} from './sync-protocol';
import { PROTOCOL_VERSION } from './wire-version';

export {
  CHANNEL_SID_PREFIX,
  type ChannelHandlers,
  type ChannelMembership,
  type ChannelRef,
  type ChannelState,
  isTransientRefusal,
} from './client-channel-entry';

/** Bounded by the server ring: older holes require a read, not unbounded retention. */
export const CHANNEL_HELD_FRAMES = 256;

/** Everything the book reaches on the client. Narrow, like `ClientFrameTarget`. */
export interface ChannelBookDeps {
  readonly store: RecordStore;
  send(frame: SubscribeFrame): void;
  connected(): boolean;
  /** The refusal of this page's session that stands, if one does: a new hold reads as the rest. */
  refusal?(): unknown;
  /**
   * Re-run the channel's catch-up read and answer its records UNADOPTED (`channel-catch-up.ts`): the
   * book adopts them in one notification with the frames it held behind the read.
   */
  catchUp(
    query: string,
    params: Readonly<Record<string, string>>,
  ): Promise<CatchUpRecords | undefined>;
  report(error: unknown): void;
  /** Failed catch-ups retry on the reconnect curve; absent, wait for an open or gap. */
  readonly retry?: ((attempt: number, run: () => void) => () => void) | undefined;
}

export class ChannelBook {
  readonly #deps: ChannelBookDeps;
  readonly #byTopic = new Map<string, ChannelEntry>();

  constructor(deps: ChannelBookDeps) {
    this.#deps = deps;
  }

  /** One membership per topic, with a comparison for each distinct held page read. */
  hold<K extends string>(
    ref: ChannelRef<K>,
    params: Readonly<Record<K, string>>,
    handlers: ChannelHandlers = {},
  ): ChannelMembership {
    if (handlers.onPresence !== undefined) assertRoster(ref, 'onPresence');
    const topic = ref.topic(params);
    let entry = this.#byTopic.get(topic);
    if (entry === undefined) {
      const refusal = this.#deps.refusal?.();
      entry = {
        topic,
        name: ref.name,
        catchUp: ref.catchUp,
        params,
        holders: new Map(),
        listeners: new Set(),
        state: refusal !== undefined ? 'failed' : this.#deps.connected() ? 'joining' : 'offline',
        error: refusal,
        positions: new Map(),
        epoch: null,
        contiguous: null,
        above: new Set(),
        buffered: null,
        again: null,
        waiting: false,
        failures: 0,
        disarm: null,
        landing: null,
      };
      this.#byTopic.set(topic, entry);
    }
    const position = handlers.position;
    const compare = position !== undefined && !entry.positions.has(position);
    if (compare) entry.positions.set(position, 'pending');
    const held = entry;
    const token = {};
    held.holders.set(token, handlers);
    if (compare && held.state !== 'failed') {
      this.#set(held, this.#deps.connected() ? 'joining' : 'offline');
      this.#compared(held);
    }
    if (this.#deps.connected() && (compare || held.holders.size === 1)) {
      this.#deps.send(this.#frame(held, 'add', true, position));
    }
    if (position !== undefined && held.positions.get(position) === 'gap') handlers.onGap?.();
    let open = true;
    const release = (): void => {
      if (!open) return;
      open = false;
      held.holders.delete(token);
      if (
        position !== undefined &&
        ![...held.holders.values()].some((h) => h.position === position)
      ) {
        held.positions.delete(position);
        this.#deps.send(this.#frame(held, 'drop', false, position));
        this.#compared(held);
      }
      if (held.holders.size > 0) return;
      this.#byTopic.delete(topic);
      held.disarm?.();
      held.disarm = null;
      // The rows this channel alone kept go with it; a row a reader still holds stays.
      this.#deps.store.disown(sidOf(held));
      this.#deps.send(this.#frame(held, 'drop', false));
    };
    return {
      topic,
      state: () => held.state,
      // Only while it IS one: a refusal the node has since taken back is not this seat's error.
      error: () => (held.state === 'failed' ? held.error : undefined),
      onChange: (listener) => {
        held.listeners.add(listener);
        return () => {
          held.listeners.delete(listener);
        };
      },
      release,
      [Symbol.dispose]: release,
    };
  }

  /** Every membership again, on a new socket — resuming from each cursor. */
  resubscribe(): void {
    for (const entry of this.#byTopic.values()) {
      // A catch-up that failed retries on the new socket: the read is what it was waiting for.
      for (const position of entry.positions.keys()) entry.positions.set(position, 'pending');
      if (entry.waiting) {
        this.#subscribe(entry, true);
        this.#read(entry);
        continue;
      }
      this.#set(entry, 'joining');
      this.#subscribe(entry, true);
    }
  }

  /** The presence heartbeat: repeat each membership with NO `since`, so the node replays nothing. */
  beat(): void {
    for (const entry of this.#byTopic.values()) this.#subscribe(entry, false);
  }

  offline(): void {
    for (const entry of this.#byTopic.values()) {
      if (entry.state !== 'failed') this.#set(entry, 'offline');
    }
  }

  /** The node refuses this page's session: no membership here can be had. */
  refuse(error: unknown): void {
    for (const entry of this.#byTopic.values()) {
      entry.error = error;
      this.#set(entry, 'failed');
    }
  }

  /**
   * A refusal `ack` naming the sid a channel is subscribed under. `false` when no membership
   * here answers to it.
   */
  refused(sid: string, error: unknown): boolean {
    const entry = [...this.#byTopic.values()].find((candidate) => sidOf(candidate) === sid);
    if (entry === undefined) return false;
    if (isTransientRefusal(error)) {
      // Not a decision: the node's bus is away, so nothing reaches this seat (or there is none
      // yet). `joining` — asked, unanswered — and never `failed`: the beat re-asks every interval
      // and the node's first answer (a roster, a `records` frame, a `replay-gap`) ends it. A read
      // in flight and a terminal refusal keep their own state.
      if (entry.state === 'live') this.#set(entry, 'joining');
      return true;
    }
    entry.error = error;
    this.#set(entry, 'failed');
    return true;
  }

  records(frame: ChannelRecordsFrame): void {
    const entry = this.#byTopic.get(frame.channel);
    if (entry === undefined) return;
    if (entry.buffered !== null) {
      this.#hold(entry, entry.buffered, [frame]);
      // The echo of a write the answered read waits on: it lands with the read, settling it there.
      if (frame.write !== undefined) entry.landing?.recheck();
      return;
    }
    if (entry.epoch !== null && entry.epoch !== frame.epoch) {
      // A new epoch: the node restarted or the client landed on another one. Its seqs mean
      // nothing against ours, so the channel is re-read and this frame waits behind the read.
      this.#catchUp(entry, [frame]);
      return;
    }
    this.#apply(entry, frame);
  }
  gap(frame: ReplayGapFrame): void {
    const entry = this.#byTopic.get(frame.channel);
    if (entry === undefined) return;
    if (frame.eventPosition !== undefined) {
      this.#positionGap(entry, frame.eventPosition);
      return;
    }
    this.#catchUp(entry, [], frame.epoch);
  }
  #positionGap(entry: ChannelEntry, position: string): void {
    const status = entry.positions.get(position);
    if (status === undefined || status === 'gap') return;
    entry.positions.set(position, 'gap');
    this.#set(entry, 'catching-up');
    for (const holder of entry.holders.values()) {
      if (holder.position === position) holder.onGap?.();
    }
  }
  event(frame: ChannelEventsFrame): void {
    const entry = this.#byTopic.get(frame.channel);
    const presence = readPresence(frame.event);
    if (entry !== undefined) {
      const { eventPosition, comparisonVerdict } = frame;
      if (presence?.presence === 'sync' && eventPosition !== undefined) {
        if (comparisonVerdict === 'unchanged' && entry.positions.get(eventPosition) === 'pending') {
          entry.positions.set(eventPosition, 'current');
        } else if (comparisonVerdict === 'changed' || comparisonVerdict === 'unknown') {
          // Shared workers recheck held tokens on beats, even after the page accepted one.
          this.#positionGap(entry, eventPosition);
        }
      }
      if (entry.positions.size > 0) this.#compared(entry);
      else if (entry.state === 'joining') this.#set(entry, 'live');
    }
    for (const holder of entry?.holders.values() ?? []) {
      if (presence !== null) holder.onPresence?.(presence);
      else holder.onEvent?.(frame.event);
    }
  }
  /** Where a resubscribe resumes: the highest contiguous seq, in the epoch it counts in. */
  since(topic: string): { readonly epoch: string; readonly seq: number } | undefined {
    const entry = this.#byTopic.get(topic);
    if (entry?.epoch === null || entry?.contiguous === null || entry === undefined)
      return undefined;
    return { epoch: entry.epoch, seq: entry.contiguous };
  }

  #apply(entry: ChannelEntry, frame: ChannelRecordsFrame): void {
    if (entry.epoch === null) {
      entry.epoch = frame.epoch;
      entry.contiguous = frame.seq - 1;
    }
    const contiguous = entry.contiguous ?? frame.seq - 1;
    // A duplicate is dropped; a replayed seq filling a hole is new. A numeric hole on its own is
    // never a gap — a row this socket may not see is skipped for it; only `replay-gap` is.
    if (frame.seq <= contiguous || entry.above.has(frame.seq)) {
      // Still a frame of THIS epoch on THIS seat — and the whole of the node's answer to a resume
      // that was already current (`ChannelLogs.resume`): nothing to apply, and no longer joining.
      if (entry.state !== 'live') this.#set(entry, 'live');
      return;
    }
    const store = this.#deps.store;
    store.batch(() => {
      const owner = sidOf(entry);
      for (const [type, rows] of Object.entries(frame.adopt ?? {})) store.adopt(type, rows, owner);
      for (const [type, keys] of Object.entries(frame.remove ?? {})) store.remove(type, keys);
      // This page's own write, echoed: settled in the same batch as its rows, so its twin is
      // never replayed over the truth that already holds it.
      if (frame.write !== undefined) {
        const carried = new Set<RecordKey>();
        carriedBy({ records: frame.adopt ?? {}, removed: frame.remove ?? {} }, carried);
        store.settleWrite(frame.write, carried);
      }
    });
    entry.above.add(frame.seq);
    let next = contiguous;
    while (entry.above.delete(next + 1)) next += 1;
    entry.contiguous = next;
    // A hole the ring has moved past (a frame lost with no `replay-gap`): no replay can fill it, so
    // the read does — and `above` stops growing for the rest of the session.
    if (entry.above.size > CHANNEL_HELD_FRAMES) {
      this.#catchUp(entry, []);
      return;
    }
    if (entry.state !== 'live') this.#set(entry, 'live');
  }

  /** Hold frames behind a read; a gap during it earns another read in the new epoch. */
  #catchUp(entry: ChannelEntry, pending: ChannelRecordsFrame[], epoch?: string): void {
    if (entry.buffered !== null) {
      this.#hold(entry, entry.buffered, pending);
      if (pending.length === 0) entry.again = { epoch: epoch ?? entry.again?.epoch };
      // No read in flight — the last one failed — so this gap is the retry, now.
      if (entry.waiting) this.#read(entry);
      return;
    }
    entry.buffered = [...pending];
    this.#restart(entry, epoch ?? pending[0]?.epoch ?? entry.epoch);
    this.#read(entry);
  }

  /**
   * Frames held behind the read, bounded by the ring: past it they are dropped and one more read
   * follows, in the newest frame's epoch — the read answers what they carried.
   */
  #hold(
    entry: ChannelEntry,
    held: ChannelRecordsFrame[],
    frames: readonly ChannelRecordsFrame[],
  ): void {
    held.push(...frames);
    if (held.length > CHANNEL_HELD_FRAMES) {
      entry.again = { epoch: held.at(-1)?.epoch };
      entry.buffered = [];
    }
  }

  /** The cursor, reset into `epoch`: every seq before the read is the read's to answer. */
  #restart(entry: ChannelEntry, epoch: string | null): void {
    entry.epoch = epoch;
    entry.contiguous = null;
    entry.above.clear();
  }

  #read(entry: ChannelEntry): void {
    entry.waiting = false;
    entry.error = undefined;
    entry.disarm?.();
    entry.disarm = null;
    this.#set(entry, 'catching-up');
    // The read names no write (O-507). A pending write whose echo is HELD behind the read is settled
    // in the same notification as the read's rows (`#drain`). One whose echo comes AFTER the read
    // answered (replication slower than the read) is waited for (#778): the read lands once the
    // writes in flight over its types are answered or echoed, bounded by the store's server wait.
    // An events-only channel names no read: nothing is replayed, so the gap answers with nothing.
    const { catchUp } = this.#deps;
    (entry.catchUp === '' ? Promise.resolve(undefined) : catchUp(entry.catchUp, entry.params)).then(
      (answered) => {
        if (this.#byTopic.get(entry.topic) !== entry) return;
        let landed = false;
        const held = holdCatchUp(
          this.#deps.store,
          answered,
          () => echoes(entry),
          (fresh) => {
            landed = true;
            entry.landing = null;
            this.#drain(entry, fresh);
          },
        );
        if (!landed) entry.landing = held;
      },
      (error: unknown) => {
        this.#deps.report(error);
        // NOT live: the frames held behind the read would land over a store it never refreshed.
        // Failed, the error exposed, and the frames still held for the retry — which the next
        // open of the socket runs (`resubscribe`), or the next gap.
        entry.waiting = true;
        entry.error = error;
        entry.failures += 1;
        if (this.#byTopic.get(entry.topic) !== entry) return;
        this.#set(entry, 'failed');
        entry.disarm =
          this.#deps.retry?.(entry.failures, () => {
            entry.disarm = null;
            if (entry.waiting && this.#byTopic.get(entry.topic) === entry) this.#read(entry);
          }) ?? null;
      },
    );
  }

  #drain(entry: ChannelEntry, answered?: CatchUpRecords): void {
    // Released while the read was out: its rows and frames are a seat nobody holds, and a new hold
    // of the topic may already hold newer rows. Nothing lands and nothing is re-read.
    if (this.#byTopic.get(entry.topic) !== entry) return;
    // The principal the read was made for has left (a sign-out cleared the store while the read
    // was held): the frames held behind it are theirs too. Dropped, never applied to the next
    // principal's store, and the channel is read again — as whoever holds the page now.
    if (answered?.current?.() === false) {
      entry.buffered = [];
      entry.again = null;
      this.#restart(entry, entry.epoch);
      this.#read(entry);
      return;
    }
    const held = entry.buffered ?? [];
    // A newer epoch arrived while the read was in flight (the node restarted mid-read): the read
    // answered for the OLD one, so it is re-read in the new one, keeping only that epoch's frames.
    // `#drain` used to discard them, and the rows they carried with them.
    const newer = held.find((frame) => frame.epoch !== entry.epoch);
    if (entry.again !== null || newer !== undefined) {
      const epoch = newer?.epoch ?? entry.again?.epoch ?? entry.epoch;
      entry.again = null;
      // Its rows land now, alone: they are newer than the store's, and a re-read that fails would
      // otherwise leave the older ones for the whole retry curve. The frames wait for the re-read.
      this.#adopt(entry, answered);
      entry.buffered = held.filter((frame) => frame.epoch === epoch);
      this.#restart(entry, epoch);
      this.#read(entry);
      return;
    }
    entry.buffered = null;
    entry.failures = 0;
    const current = [...held].sort((a, b) => a.seq - b.seq);
    const store = this.#deps.store;
    // `#adopt` and `#apply` open batches of their own inside this one: `RecordStore.batch` nests,
    // so the read's rows and every held frame are still ONE notification.
    store.batch(() => {
      this.#adopt(entry, answered);
      for (const frame of current) {
        if (entry.contiguous === null) entry.contiguous = frame.seq - 1;
        this.#apply(entry, frame);
      }
    });
    if (entry.state === 'catching-up') this.#set(entry, 'live');
  }

  /** A catch-up read's rows, unless the principal it was read for has left (`CatchUpRecords`). */
  #adopt(entry: ChannelEntry, answered: CatchUpRecords | undefined): void {
    if (answered === undefined || answered.current?.() === false) return;
    const store = this.#deps.store;
    const owner = sidOf(entry);
    store.batch(() => {
      for (const [type, rows] of Object.entries(answered.records ?? {}))
        store.adopt(type, rows, owner);
      for (const [type, keys] of Object.entries(answered.removed ?? {})) store.remove(type, keys);
    });
  }

  #set(entry: ChannelEntry, nextState: ChannelState): void {
    if (nextState === 'live' && entry.positions.size > 0)
      nextState = [...entry.positions.values()].includes('gap')
        ? 'catching-up'
        : [...entry.positions.values()].includes('pending')
          ? 'joining'
          : 'live';
    if (entry.state === nextState) return;
    entry.state = nextState;
    for (const listener of entry.listeners) listener();
  }

  #subscribe(entry: ChannelEntry, resume: boolean): void {
    if ((resume || [...entry.positions.values()].includes('pending')) && entry.positions.size > 0) {
      for (const position of entry.positions.keys())
        this.#deps.send(this.#frame(entry, 'add', resume, position));
    } else this.#deps.send(this.#frame(entry, 'add', resume));
  }

  #compared(entry: ChannelEntry): void {
    if (entry.state === 'failed' || entry.state === 'offline' || entry.buffered !== null) return;
    this.#set(entry, 'live');
  }

  #frame(
    entry: ChannelEntry,
    op: 'add' | 'drop',
    resume: boolean,
    position?: string,
  ): SubscribeFrame {
    const since = resume && op === 'add' ? this.since(entry.topic) : undefined;
    return {
      type: 'subscribe',
      v: PROTOCOL_VERSION,
      op,
      sid: sidOf(entry),
      target: {
        kind: 'channel',
        channel: entry.name,
        params: entry.params,
        ...(since === undefined ? {} : { since }),
        ...(position === undefined ? {} : { eventPosition: position }),
      },
    };
  }
}

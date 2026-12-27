// Every declared channel topic this node delivers records on: its ring (epoch, seq, recent frames),
// the change → frame path, and the resume a resubscribe `since` asks for. One per `ChannelHub`.
// Records never cross the bus — each node reads every change itself — so seq is minted here.

import { logger, renderThrowable, uuidV7 } from '@ultimat3/core';
import type { ChangeEvent } from './changefeed';
import type { Channel } from './channel-decl';
import { carriesTable, routable, type TopicUpdate, updatesFor } from './channel-records';
import { renderRecords } from './channel-render';
import { ChannelRing, type RecordsEntry } from './channel-ring';
import { type Audience, admitsTenant, rowTenant } from './channel-tenant';
import type { ChannelSince, ReplayGapFrame } from './channel-wire';
import type { SocketRegistry, SyncSocket } from './socket';
import { PROTOCOL_VERSION } from './sync-protocol';

/** What a joined topic resolves to. A topic is `name.params…`, so it names both exactly. */
export interface ChannelTopic {
  readonly channel: Channel;
  readonly params: Readonly<Record<string, string>>;
}

export class ChannelLogs {
  readonly #sockets: SocketRegistry;
  readonly #ringSize: number | undefined;
  /** This hub's mark on every epoch it mints: a restarted node can never reuse one. */
  readonly #hubId = uuidV7();
  #rings = 0;
  readonly #byTopic = new Map<
    string,
    { readonly ring: ChannelRing; readonly target: ChannelTopic; events: number }
  >();

  constructor(sockets: SocketRegistry, ringSize?: number) {
    this.#sockets = sockets;
    this.#ringSize = ringSize;
  }

  /** The topic's log, opened on its first local member. */
  open(topic: string, target: ChannelTopic): ChannelRing {
    const existing = this.#byTopic.get(topic);
    if (existing !== undefined) return existing.ring;
    this.#rings += 1;
    const ring = new ChannelRing(`${this.#hubId}:${this.#rings}`, this.#ringSize);
    this.#byTopic.set(topic, { ring, target, events: 0 });
    return ring;
  }

  /** Dropped with the topic's last local member; the next member gets a new epoch. */
  close(topic: string): void {
    this.#byTopic.delete(topic);
  }

  target(topic: string): ChannelTopic | undefined {
    return this.#byTopic.get(topic)?.target;
  }

  /** Where a member that was sent everything so far stands: without records, how many events went by. */
  position(topic: string): ChannelSince | undefined {
    const open = this.#byTopic.get(topic);
    if (open === undefined) return undefined;
    const seq = open.target.channel.records.length === 0 ? open.events : open.ring.seq;
    return { epoch: open.ring.epoch, seq };
  }

  /** An event of the app's went by. It is not kept, only counted. */
  passed(topic: string): void {
    const open = this.#byTopic.get(topic);
    if (open !== undefined) open.events += 1;
  }

  /**
   * One committed change → a `records` frame on every open topic it touches, rendered per socket.
   * A key that cannot be computed (`X_RECORD_KEY_MISSING`) is logged and skipped for that channel:
   * the change is somebody else's too, and one malformed image must not stop the rest.
   */
  deliverChange(channels: Iterable<Channel>, change: ChangeEvent): number {
    if (change.op === 'truncate') return this.invalidate(change.table);
    // Walked twice below, and a hub given its channels hands over an iterator that is spent by one.
    const declared = [...channels];
    // A param or a key may be the value that did not fit: then every topic with the table re-reads.
    if (change.oversized === true && !routable(declared, change)) {
      return this.invalidate(change.table);
    }
    let frames = 0;
    const updates: TopicUpdate[] = [];
    for (const channel of declared) {
      try {
        updates.push(...updatesFor([channel], change));
      } catch (error) {
        logger.warn('channel.records_unkeyed', {
          channel: channel.name,
          table: change.table,
          error: renderThrowable(error),
        });
      }
    }
    for (const update of updates) {
      const open = this.#byTopic.get(update.topic);
      if (open === undefined) continue;
      // The change could not carry the whole row (`channel-records.ts`): members re-read it.
      if (update.gap === true) {
        frames += this.#reopen(update.topic, open.target);
        continue;
      }
      const tenant = rowTenant(update.channel, change.table, update.row);
      const write = change.write ?? undefined;
      const entry = open.ring.append(update.adopt, update.remove, write, tenant);
      const epoch = open.ring.epoch;
      const frame = renderRecords(update.topic, epoch, entry);
      const audience: Audience | undefined =
        tenant === undefined
          ? undefined
          : {
              admits: (actor) => admitsTenant(actor, tenant),
              withheld: renderRecords(update.topic, epoch, withheld(entry)),
            };
      frames += this.#sockets.deliverRecords(update.topic, epoch, frame, audience);
    }
    return frames;
  }

  /**
   * This node may have missed a change, and seq is minted HERE from the changes it sees, so the
   * hole is invisible to the ring: the next change would be appended as the next seq and a
   * `since` replayed across it as complete history. Every open topic that carries records — or,
   * given a `table`, every one carrying THAT table — starts a new epoch and tells its members
   * `replay-gap`, which the client answers by re-running the channel's catch-up read.
   *
   * With a table, three callers: a gap on the bus (none), a truncate (every row of it is gone, and
   * no frame can say which ones a member holds), and a bulk write the in-process replicator saw
   * as a fact rather than as rows (`live-replicator.ts`).
   */
  invalidate(table?: string): number {
    let owing = 0;
    for (const [topic, open] of [...this.#byTopic]) {
      if (open.target.channel.records.length === 0) continue;
      if (table !== undefined && !carriesTable(open.target.channel, table)) continue;
      owing += this.#reopen(topic, open.target);
    }
    return owing;
  }

  /** A new epoch for one topic — nothing in the old ring may be replayed — and a gap to each member. */
  #reopen(topic: string, target: ChannelTopic): number {
    this.#byTopic.delete(topic);
    const ring = this.open(topic, target);
    return this.#sockets.announceGap(topic, ring.epoch);
  }

  /**
   * A (re)subscribe `since` a position: every frame after it from the ring, or — when the ring
   * cannot prove it holds them all, or the epoch moved — one `replay-gap`.
   *
   * A FRESH seat with no `since` is a `replay-gap` too. The client's first read of these rows went
   * over HTTP, on another connection, before this seat existed, so a commit between the two
   * reached nobody — and nothing the client holds can name it. The seat is the one point after
   * which every commit is a frame, so the re-read is told to start from here. A repeated `add` on
   * a socket already seated (the presence beat), or a channel with no records, is sent nothing.
   *
   * A `since` that is already CURRENT is answered too: the frame AT its cursor, carrying nothing.
   * Sent nothing, the client had no frame to leave `joining` on — a channel that was up to date
   * read as never joined. The seq is one it already holds, so its cursor does not move.
   *
   * A replayed entry holding another tenant's rows (`RecordsEntry.tenant`) is sent as its seq alone,
   * exactly as the live frame was: a later joiner is never shown what a live member was not.
   */
  resume(socket: SyncSocket, topic: string, since: ChannelSince | undefined, fresh: boolean): void {
    const open = this.#byTopic.get(topic);
    if (open === undefined) return;
    // An events-only channel (typing, a cursor) carries no rows, so there is nothing to re-read.
    if (since === undefined && (!fresh || open.target.channel.records.length === 0)) return;
    const entries = since === undefined ? null : open.ring.since(since);
    if (entries === null) {
      const frame: ReplayGapFrame = {
        type: 'replay-gap',
        v: PROTOCOL_VERSION,
        channel: topic,
        epoch: open.ring.epoch,
      };
      if (!socket.send(frame)) socket.gaps.set(topic, open.ring.epoch);
      return;
    }
    const answer = entries.length > 0 ? entries : [{ seq: open.ring.seq, adopt: [], remove: [] }];
    for (const entry of answer) {
      const shown = admitsTenant(socket.actor, entry.tenant) ? entry : withheld(entry);
      if (!socket.send(renderRecords(topic, open.ring.epoch, shown))) {
        socket.gaps.set(topic, open.ring.epoch);
        return;
      }
    }
  }
}

/**
 * One entry as a member outside its tenant receives it: the seq, so the cursor stays contiguous and
 * no `replay-gap` is owed, and nothing else — no row, no key, and no write id to match an echo on.
 */
function withheld(entry: RecordsEntry): RecordsEntry {
  return { seq: entry.seq, adopt: [], remove: [] };
}

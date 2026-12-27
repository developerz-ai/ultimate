// Tier 1: presence. Who is here, where their cursor is, what they are typing.
//
// Presence lives in `transport.shared`, never in a node's heap: when a `sync` node dies its members
// simply stop heartbeating and expire, and every other node already sees the same set. Ephemeral
// state is never modelled as rows — that rule is what keeps presence off the write path entirely.
// On the wire it is not a frame kind: a roster change is an `events` frame on the channel the member
// joined (`channel-presence.ts` is the payload), so only a channel declared `events: true` has one.

import { type Clock, finiteOption, systemClock, uuidV7 } from '@ultimat3/core';
import type { ChannelHub, Topic } from './channel';
import { presenceEvent } from './channel-presence';
import type { ChannelEventsFrame } from './channel-wire';
import type { Transport } from './fanout';
import type { JsonObject } from './json';
import type { SyncSocket } from './socket';
import { FRAME_LIMITS, PROTOCOL_VERSION, type PresenceMember } from './sync-protocol';

export const PRESENCE_KEY_PREFIX = 'presence';
/** Separate namespace: the sweep lease is one member per *node*, never one per participant. */
export const PRESENCE_SWEEP_PREFIX = 'presence.sweep';

/**
 * Members carried on one full-set frame. A 5,000-avatar row is not a UI anyone renders, and the
 * full set is 25M member deserializations across one all-hands join storm; the count rides along
 * on the frame so a client can say "and 4,744 others" without ever holding them.
 */
export const DEFAULT_MAX_PRESENCE_MEMBERS = 256;

/**
 * Member ids the sweep leader ships on its lease, for the other nodes to record. Bounded because
 * the lease is one bus message: past it, a member is known to the leader alone, as every member
 * was before the lease carried a roster.
 */
export const PRESENCE_LEASE_ROSTER_LIMIT = 4_096;

export interface PresenceOptions {
  readonly transport: Transport;
  /** Optional: without a hub, presence is queryable but silent (no join/leave frames). */
  readonly hub?: ChannelHub;
  readonly clock?: Clock;
  /** Member TTL. Clients should heartbeat at ttl/3 so one lost beat is not a false leave. */
  readonly ttlMs?: number;
  /**
   * Members on a full-set frame. The set itself is never capped — only what is shipped. Clamped to
   * `FRAME_LIMITS.members`: past it a client refuses the frame whole, and `total` already says the rest.
   */
  readonly maxMembers?: number;
  /**
   * This node's identity in the per-topic sweep election. Defaults to a fresh id per registry,
   * which is what a `sync` node wants: an election between processes, never between rooms.
   */
  readonly nodeId?: string;
}

/** One full-set frame's worth of a room, and how big the room actually is. */
export interface PresenceRoster {
  readonly members: readonly PresenceMember[];
  /** Members in the set, whatever was shipped. `total > members.length` means truncated. */
  readonly total: number;
}

export interface PresenceInput {
  readonly id: string;
  readonly actorId: string | null;
  readonly meta?: JsonObject;
  /** Logical time from the member. Ties and older writes are dropped — last write wins. */
  readonly updatedAt?: number;
}

export class PresenceRegistry {
  readonly #transport: Transport;
  readonly #hub: ChannelHub | undefined;
  readonly #clock: Clock;
  readonly #ttlMs: number;
  readonly #maxMembers: number;
  readonly #nodeId: string;
  /** Diffing cache only — the truth is always `transport.shared`. Safe to lose. */
  readonly #seen = new Map<string, Set<string>>();
  /** Per topic this node LEADS: the roster on its lease, as written. */
  readonly #shipped = new Map<string, string>();
  /** Per topic this node FOLLOWS: the ids the leader's lease last named. */
  readonly #heard = new Map<string, ReadonlySet<string>>();

  constructor(options: PresenceOptions) {
    this.#transport = options.transport;
    this.#hub = options.hub;
    this.#clock = options.clock ?? systemClock;
    this.#ttlMs = finiteOption('presence', 'ttlMs', options.ttlMs ?? 30_000);
    const maxMembers = options.maxMembers ?? DEFAULT_MAX_PRESENCE_MEMBERS;
    this.#maxMembers = Math.min(
      FRAME_LIMITS.members,
      Math.max(1, finiteOption('presence', 'maxMembers', maxMembers)),
    );
    this.#nodeId = options.nodeId ?? uuidV7();
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  /** Rooms with a member this node has seen — what the next `sweepAll` will read the bus for. */
  get rooms(): number {
    let rooms = 0;
    for (const members of this.#seen.values()) if (members.size > 0) rooms += 1;
    return rooms;
  }

  /** Recommended client heartbeat interval: one lost beat must not read as a leave. */
  get heartbeatMs(): number {
    return Math.max(1_000, Math.floor(this.#ttlMs / 3));
  }

  /**
   * `seated` is asked between the write and the word of it: where it answers no, the write is taken back,
   * nobody is told, and the roster answered is empty.
   */
  async join(
    name: Topic,
    input: PresenceInput,
    seated: () => boolean = () => true,
  ): Promise<PresenceRoster> {
    const member: PresenceMember = {
      id: input.id,
      actorId: input.actorId,
      meta: input.meta ?? {},
      updatedAt: input.updatedAt ?? this.#clock.now().getTime(),
    };
    await this.#write(name, member);
    if (!seated()) {
      await this.#transport.shared.drop(this.#key(name), member.id);
      return { members: [], total: 0 };
    }
    this.#track(name).add(member.id);
    await this.#emit(name, 'join', [member]);
    return await this.roster(name);
  }

  /**
   * A member's beat: its TTL renewed, nothing announced and nothing read. `false` means the member
   * had already expired: the caller must `join` again, not `heartbeat`.
   */
  async heartbeat(name: Topic, id: string): Promise<boolean> {
    const alive = await this.#transport.shared.touch(this.#key(name), id, this.#ttlMs);
    if (!alive) this.#track(name).delete(id);
    return alive;
  }

  /** Last-write-wins per member: an out-of-order cursor update is dropped, never merged. */
  async update(name: Topic, input: PresenceInput): Promise<PresenceMember | null> {
    const current = await this.#find(name, input.id);
    const updatedAt = input.updatedAt ?? this.#clock.now().getTime();
    if (current && updatedAt <= current.updatedAt) return current;
    const member: PresenceMember = {
      id: input.id,
      actorId: input.actorId,
      meta: input.meta ?? {},
      updatedAt,
    };
    await this.#write(name, member);
    this.#track(name).add(member.id);
    await this.#emit(name, current ? 'update' : 'join', [member]);
    return member;
  }

  async leave(name: Topic, id: string): Promise<void> {
    const current = await this.#find(name, id);
    await this.#transport.shared.drop(this.#key(name), id);
    await this.#sayLeft(
      name,
      current
        ? [current]
        : [{ id, actorId: null, meta: {}, updatedAt: this.#clock.now().getTime() }],
    );
  }

  /**
   * Forgotten before the frame goes out: one who re-joins meanwhile is tracked again, and a delete
   * after it took them too — live, unknown here, and their own expiry never announced. A leave the
   * bus refused is still owed, so they are put back for the next sweep to pay it.
   */
  async #sayLeft(name: Topic, gone: readonly PresenceMember[]): Promise<void> {
    const tracked = this.#track(name);
    for (const member of gone) tracked.delete(member.id);
    try {
      await this.#emit(name, 'leave', gone);
    } catch (error) {
      // Asked for again: a pass that found the room empty meanwhile has dropped the set above.
      for (const member of gone) this.#track(name).add(member.id);
      throw error;
    }
  }

  async list(name: Topic): Promise<readonly PresenceMember[]> {
    const entries = await this.#transport.shared.entries(this.#key(name));
    const members: PresenceMember[] = [];
    for (const entry of entries) {
      const member = parseMember(entry.member, entry.value);
      if (member) members.push(member);
    }
    members.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return members;
  }

  /**
   * What a full-set frame carries. `list` stays the whole set because the sweep decides who left by
   * differencing it — capping *that* would report every member past the cap as gone.
   */
  async roster(name: Topic): Promise<PresenceRoster> {
    const members = await this.list(name);
    return { members: members.slice(0, this.#maxMembers), total: members.length };
  }

  /** Turns TTL expiry into explicit `leave` frames. Called on an interval by the `sync` node. */
  async sweep(name: Topic): Promise<readonly PresenceMember[]> {
    const live = await this.list(name);
    const liveIds = new Set(live.map((member) => member.id));
    const tracked = this.#track(name);
    const gone: PresenceMember[] = [];
    for (const id of tracked) {
      if (!liveIds.has(id)) {
        gone.push({ id, actorId: null, meta: {}, updatedAt: this.#clock.now().getTime() });
      }
    }
    for (const id of liveIds) tracked.add(id);
    if (gone.length > 0) await this.#sayLeft(name, gone);
    return gone;
  }

  /**
   * Every topic this node has seen, in one pass. Expiry is silent by design — a member whose node
   * died simply stops heartbeating — so with nothing sweeping, the survivors keep rendering a
   * cursor that stopped moving until they reconnect. The `sync` node calls this on an interval;
   * nothing else is in a position to.
   *
   * Why an interval and not a call on demand: `sweep` can only report a member it has already
   * seen, and a member that joined on *another* node is first seen by a sweep. One pass while it
   * is alive is what makes the next pass able to say it left.
   */
  async sweepAll(): Promise<readonly PresenceMember[]> {
    const gone: PresenceMember[] = [];
    for (const name of [...this.#seen.keys()] as Topic[]) {
      // A room nobody is in is not a room. Without this the cache keeps one entry per topic ever
      // subscribed to, for the life of the process, and the sweep walks all of them forever.
      if ((this.#seen.get(name)?.size ?? 0) === 0) {
        this.#forget(name);
        continue;
      }
      const lease = await this.#claimSweep(name);
      if (!lease.leads) {
        this.#record(name, lease.roster);
        continue;
      }
      this.#heard.delete(name);
      gone.push(...(await this.sweep(name)));
      await this.#ship(name);
      if ((this.#seen.get(name)?.size ?? 0) === 0) this.#forget(name);
    }
    return gone;
  }

  /**
   * One node per topic per pass reads the full member set. Every node sweeping every room it has
   * ever seen is the same full-set read multiplied by the fleet — twenty nodes reading a
   * 5,000-member set every ten seconds, forever, to produce twenty copies of one `leave` frame.
   *
   * The election needs no compare-and-set the shared store does not have: the lease key is a
   * *keyed set*, so every node's claim is its own member and the winner is simply the lowest id
   * every claimant can see. It is eventually consistent, and the worst case of two nodes reading
   * different views is a duplicate `leave` for a member who has already gone — which is what a
   * `leave` frame means anyway. What it never produces is nobody sweeping: a claim is re-put every
   * pass, and a dead leader's expires within one TTL.
   *
   * The leader's claim CARRIES the ids it last saw live, and every follower reads it in the read
   * the election already makes. That is what a takeover diffs against: a leader that dies takes
   * its own members with it, and a successor that had skipped every sweep held nothing but its own
   * — so their leaves were never announced, to anyone, until each client reconnected.
   */
  async #claimSweep(
    name: Topic,
  ): Promise<{ readonly leads: boolean; readonly roster: readonly string[] | null }> {
    const key = `${PRESENCE_SWEEP_PREFIX}.${name}`;
    await this.#transport.shared.put(key, this.#nodeId, this.#shipped.get(name) ?? '', this.#ttlMs);
    const claimants = await this.#transport.shared.entries(key);
    let leader = this.#nodeId;
    let roster: readonly string[] | null = null;
    for (const claimant of claimants) {
      if (claimant.member > leader) continue;
      leader = claimant.member;
      roster = parseRoster(claimant.value);
    }
    return { leads: leader === this.#nodeId, roster };
  }

  /** A follower's pass: what the leader said is live is recorded, what it stopped saying is not. */
  #record(name: Topic, roster: readonly string[] | null): void {
    this.#shipped.delete(name);
    // A leader that has not swept yet has said nothing: nothing is learned and nothing forgotten.
    if (roster === null) return;
    const tracked = this.#track(name);
    const now = new Set(roster);
    // Dropped by the leader while it is alive means the leader announced it.
    for (const id of this.#heard.get(name) ?? []) if (!now.has(id)) tracked.delete(id);
    for (const id of now) tracked.add(id);
    this.#heard.set(name, now);
  }

  /** The leader's roster, written onto its lease when it changed. */
  async #ship(name: Topic): Promise<void> {
    const ids = [...(this.#seen.get(name) ?? [])].sort().slice(0, PRESENCE_LEASE_ROSTER_LIMIT);
    const value = JSON.stringify(ids);
    if (this.#shipped.get(name) === value) return;
    this.#shipped.set(name, value);
    await this.#transport.shared.put(
      `${PRESENCE_SWEEP_PREFIX}.${name}`,
      this.#nodeId,
      value,
      this.#ttlMs,
    );
  }

  #forget(name: Topic): void {
    this.#seen.delete(name);
    this.#shipped.delete(name);
    this.#heard.delete(name);
  }

  /** Full-set frame for a client that just (re)connected — presence has no delta protocol. */
  async syncFrame(name: Topic): Promise<ChannelEventsFrame> {
    const roster = await this.roster(name);
    return presenceFrame(name, 'sync', roster.members, roster.total);
  }

  #key(name: Topic): string {
    return `${PRESENCE_KEY_PREFIX}.${name}`;
  }

  #track(name: Topic): Set<string> {
    const existing = this.#seen.get(name);
    if (existing) return existing;
    const created = new Set<string>();
    this.#seen.set(name, created);
    return created;
  }

  async #write(name: Topic, member: PresenceMember): Promise<void> {
    const value = JSON.stringify({
      actorId: member.actorId,
      meta: member.meta,
      updatedAt: member.updatedAt,
    });
    await this.#transport.shared.put(this.#key(name), member.id, value, this.#ttlMs);
  }

  async #find(name: Topic, id: string): Promise<PresenceMember | null> {
    const entries = await this.#transport.shared.entries(this.#key(name));
    const entry = entries.find((candidate) => candidate.member === id);
    return entry ? parseMember(entry.member, entry.value) : null;
  }

  async #emit(
    name: Topic,
    op: 'join' | 'leave' | 'update',
    members: readonly PresenceMember[],
  ): Promise<void> {
    if (!this.#hub) return;
    // A client refuses a roster past `FRAME_LIMITS.members` whole, so one oversized leave (a sweep
    // after a node died with its room) would reach every subscriber as nothing at all.
    for (let at = 0; at < members.length; at += FRAME_LIMITS.members) {
      await this.#hub.emit(name, presenceEvent(op, members.slice(at, at + FRAME_LIMITS.members)));
    }
  }
}

/** What a room was told of a seat, and what is under way to make that right. */
interface ShownSeat {
  said: boolean;
  step: Promise<PresenceRoster | undefined> | undefined;
}
const shown = new WeakMap<SyncSocket, Map<Topic, ShownSeat>>();

/**
 * The room made to show what the seat is: whoever holds it while they are let in, else nobody. One step
 * at a time per seat, and whoever asks meanwhile waits for the one under way, which looks at the seat
 * between its write and its word, and again after both. So one whose seat went as they were written is
 * never announced, and nobody is said to leave whom the room was not told of. The roster, to one who is in.
 */
export async function showSeat(
  presence: PresenceRegistry,
  socket: SyncSocket,
  name: Topic,
): Promise<PresenceRoster | undefined> {
  const seats = shown.get(socket) ?? new Map<Topic, ShownSeat>();
  const seat = seats.get(name) ?? { said: false, step: undefined };
  const inside = (): string | null | undefined =>
    !socket.closed && socket.topics.has(name) ? socket.actorId : undefined;
  // Nothing to do or to undo. Asked here, because a step has to wait for something at least once.
  if (seat.step === undefined && !seat.said && inside() === undefined) return undefined;
  shown.set(socket, seats.set(name, seat));
  const step = async (): Promise<PresenceRoster | undefined> => {
    try {
      for (;;) {
        const actorId = inside();
        let roster: PresenceRoster | undefined;
        if (actorId !== undefined) {
          roster = await presence.join(name, { id: socket.id, actorId }, () => {
            const still = inside() === actorId;
            seat.said ||= still;
            return still;
          });
        } else if (seat.said) {
          await presence.leave(name, socket.id);
          seat.said = false;
        }
        if (inside() === actorId) return roster;
      }
    } catch (error) {
      // What the bus has of it nobody knows: the next leave takes it out, whoever was told.
      seat.said = true;
      throw error;
    } finally {
      seat.step = undefined;
      if (!seat.said) seats.delete(name);
    }
  };
  seat.step ??= step();
  return await seat.step;
}

/**
 * The roster as the `events` frame ONE socket is sent directly — the join reply. Everything else
 * reaches sockets through `ChannelHub.emit`, the channel's own events path. `total` belongs to a
 * full `sync` set and to nothing else: a delta carries the members that changed.
 */
export function presenceFrame(
  name: Topic,
  op: 'join' | 'leave' | 'update' | 'sync',
  members: readonly PresenceMember[],
  total?: number,
): ChannelEventsFrame {
  return {
    type: 'events',
    v: PROTOCOL_VERSION,
    channel: name,
    event: presenceEvent(op, members, total),
  };
}

/** A lease value as the leader wrote it: a JSON list of member ids, or nothing yet. */
function parseRoster(value: string): readonly string[] | null {
  if (value === '') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((id): id is string => typeof id === 'string');
  } catch {
    return null;
  }
}

function parseMember(id: string, value: string): PresenceMember | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const shape = parsed as { actorId?: unknown; meta?: unknown; updatedAt?: unknown };
    return {
      id,
      actorId: typeof shape.actorId === 'string' ? shape.actorId : null,
      meta: typeof shape.meta === 'object' && shape.meta !== null ? (shape.meta as JsonObject) : {},
      updatedAt: typeof shape.updatedAt === 'number' ? shape.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

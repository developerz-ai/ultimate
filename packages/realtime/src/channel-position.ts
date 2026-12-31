// One finite-lived opaque invalidation position per topic, shared even without live bridges; and the
// pages a seat was given one by.
import type { Topic } from './channel-decl';
import type { ReplayGapFrame } from './channel-wire';
import type { Transport } from './fanout';
import type { SyncSocket } from './socket';
import { PROTOCOL_VERSION } from './sync-protocol';

export const POSITION_RETENTION_MS = 24 * 60 * 60 * 1_000;
export const POSITION_KEY_PREFIX = 'channel-position:';
const MEMBER = 'position';
const ROLLOUT_CAPTURE_PREFIX = 'rollout:';
const keyOf = (name: Topic): string => `${POSITION_KEY_PREFIX}${name}`;

const bridging = (transport: Transport): boolean =>
  'legacySubjects' in transport && transport.legacySubjects === true;

async function readPosition(transport: Transport, name: Topic): Promise<string | undefined> {
  const entries = await transport.shared.entries(keyOf(name));
  return entries.find((entry) => entry.member === MEMBER)?.value;
}

export async function advancePosition(transport: Transport, name: Topic): Promise<string> {
  const position = crypto.randomUUID();
  await transport.shared.put(keyOf(name), MEMBER, position, POSITION_RETENTION_MS);
  return position;
}

/** Initialization may race a writer, but always mints a new token, never restores an old one.
 * Capturing precedes the state read, so an initialization overwriting a publish cannot hide it
 * from an earlier capture: that capture's token differs from BOTH writes.
 */
export async function capturePosition(transport: Transport, name: Topic): Promise<string> {
  const position =
    (await readPosition(transport, name)) ?? (await advancePosition(transport, name));
  // The page may first join after the bridge is gone and the old writer's update has expired.
  // Mark the capture, not the shared token: a fresh post-rollout read can trust that token again.
  return bridging(transport) ? `${ROLLOUT_CAPTURE_PREFIX}${position}` : position;
}

export type PositionComparison =
  | { readonly verdict: 'unknown' }
  | { readonly verdict: 'changed' | 'unchanged'; readonly position: string };

export type Verdict = PositionComparison['verdict'];
/** Told how the position a page was read at compares, where the join compared one. */
export type OnComparison = (verdict: Verdict) => void;

export async function comparePosition(
  transport: Transport,
  name: Topic,
  captured: string,
): Promise<PositionComparison> {
  if (captured.startsWith(ROLLOUT_CAPTURE_PREFIX)) return { verdict: 'unknown' };
  const position = await readPosition(transport, name);
  // Old writers update only the presence bucket. The existing rolling-deploy bridge stays on
  // until every role has upgraded, so equality in the retained bucket is not yet proof.
  if (position === captured && bridging(transport)) {
    return { verdict: 'unknown' };
  }
  if (!position) return { verdict: 'unknown' };
  return { verdict: position === captured ? 'unchanged' : 'changed', position };
}

/** Pages remembered for one seat, the newest: a position is client data, and released pages stay. */
export const MAX_SEAT_PAGES = 16;
/** With the notices those before them are still owed, each of which was one of them. */
const MAX_KEPT = 2 * MAX_SEAT_PAGES;

type Positions = WeakMap<SyncSocket, Map<Topic, Set<string>>>;

/** `eventPosition` as the newest of its seat's, which are answered. */
function put(of: Positions, socket: SyncSocket, name: Topic, eventPosition: string): Set<string> {
  const seats = of.get(socket) ?? new Map<Topic, Set<string>>();
  const pages = seats.get(name) ?? new Set<string>();
  of.set(socket, seats.set(name, pages));
  pages.delete(eventPosition);
  return pages.add(eventPosition);
}

/**
 * The pages an events-only seat answers for, by the position each read its state at. No event is
 * kept, so a page one went past is told to read again.
 */
export class SeatPages {
  readonly #read: Positions = new WeakMap();
  /** Pages whose "read again" the socket has not taken yet. */
  readonly #owed: Positions = new WeakMap();

  /**
   * Before the comparison, so a seat held during it is answered for as well. The bound is on the pages: a
   * notice that is owed is never pushed out, and a page there is no room for beside them is told to read
   * again by its own answer.
   */
  add(socket: SyncSocket, name: Topic, eventPosition: string): void {
    const pages = put(this.#read, socket, name, eventPosition);
    const owed = this.#owed.get(socket)?.get(name)?.size ?? 0;
    for (const oldest of pages) {
      if (pages.size <= Math.min(MAX_SEAT_PAGES, MAX_KEPT - owed)) break;
      pages.delete(oldest);
    }
  }

  /**
   * What a page is, once its position was compared: told to read again where that has moved, and
   * `changed` where an event went by as its seat was held, whatever the comparison had read before. The
   * roster carries it: a notice that found the socket full is still owed, and is no proof.
   */
  answer(socket: SyncSocket, name: Topic, eventPosition: string, verdict: Verdict): Verdict {
    if (this.#read.get(socket)?.get(name)?.has(eventPosition) !== true) return 'changed';
    if (verdict !== 'unchanged') this.tell(socket, name, eventPosition);
    return verdict;
  }

  forget(socket: SyncSocket, name: Topic): void {
    this.#read.get(socket)?.delete(name);
    this.#owed.get(socket)?.delete(name);
  }

  /**
   * "Read again", to every page of the seat or to the one named, once: it comes back with a new
   * position. The frame echoes the position the page gave, never the shared one, and a socket that
   * several tabs share hands it to the tabs that hold it.
   */
  tell(socket: SyncSocket, name: Topic, only?: string): void {
    const pages = this.#read.get(socket)?.get(name);
    for (const eventPosition of only === undefined ? [...(pages ?? [])] : [only]) {
      pages?.delete(eventPosition);
      put(this.#owed, socket, name, eventPosition);
    }
    this.repair(socket, name);
  }

  /** What the seat is owed, until the socket refuses one: that and the rest wait for its drain. */
  repair(socket: SyncSocket, name: Topic): void {
    const owed = this.#owed.get(socket)?.get(name);
    for (const eventPosition of owed ?? []) {
      const gap: ReplayGapFrame = {
        type: 'replay-gap',
        v: PROTOCOL_VERSION,
        channel: name,
        epoch: 'events',
        eventPosition,
      };
      if (!socket.send(gap)) return;
      owed?.delete(eventPosition);
    }
  }
}

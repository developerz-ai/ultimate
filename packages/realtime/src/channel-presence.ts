// Presence as a channel EVENT, not a frame kind of its own: joining a channel declared with
// `events: true` joins its presence set, and a roster change is one `events` frame on that topic.
// Browser-safe — the client reads the same shape back out with `readPresence`.

import type { Channel } from './channel-decl';
import { refuseChannel } from './channel-ref';
import { isParsedJsonObject, type JsonObject } from './json';
import { FRAME_LIMITS, type PresenceMember } from './sync-protocol';

export type PresenceOp = 'join' | 'leave' | 'update' | 'sync';

const OPS: readonly PresenceOp[] = ['join', 'leave', 'update', 'sync'];

/** The event payload: `{ presence, members, total? }`. `total` belongs to a full `sync` set only. */
export interface PresenceEvent {
  readonly presence: PresenceOp;
  readonly members: readonly PresenceMember[];
  /** Members in the whole set behind a capped `sync`; never on a delta. */
  readonly total?: number;
}

/** Whether joining it is being there: its seats are written to the bus and shown to the room. */
export const keepsRoster = (declared: Channel | undefined): boolean =>
  declared?.events === true && declared.presence !== false;

/** An empty roster reads as "nobody is here", so a channel that keeps none is refused, not answered. */
export function assertRoster(
  { name, presence }: { readonly name: string; readonly presence?: boolean },
  asked: string,
): void {
  if (presence !== false) return;
  refuseChannel(
    name,
    `is declared with presence: false, so nobody is kept as being there and ${asked} has nothing to show`,
    `drop presence: false from '${name}' where it is declared, or drop ${asked}`,
  );
}

export function presenceEvent(
  op: PresenceOp,
  members: readonly PresenceMember[],
  total?: number,
): JsonObject {
  const base: JsonObject = {
    presence: op,
    members: members.map((m) => ({
      id: m.id,
      actorId: m.actorId,
      meta: m.meta,
      updatedAt: m.updatedAt,
    })),
  };
  return total === undefined ? base : { ...base, total };
}

/**
 * The presence payload of an `events` frame, or `null` when the event is not one — an app's own
 * events share the channel. Refuses rather than repairs: a malformed roster is `null`, never a
 * partial one, and a list past `FRAME_LIMITS.members` is refused like any oversized frame field.
 */
export function readPresence(event: JsonObject): PresenceEvent | null {
  const op = event['presence'];
  const members = event['members'];
  if (typeof op !== 'string' || !OPS.includes(op as PresenceOp)) return null;
  if (!Array.isArray(members) || members.length > FRAME_LIMITS.members) return null;
  const parsed: PresenceMember[] = [];
  for (const value of members) {
    const one = memberOf(value);
    if (one === null) return null;
    parsed.push(one);
  }
  const total = event['total'];
  const base = { presence: op as PresenceOp, members: parsed };
  if (total === undefined) return base;
  // A count a UI would render: anything but a whole non-negative number is a malformed roster.
  return typeof total === 'number' && Number.isInteger(total) && total >= 0
    ? { ...base, total }
    : null;
}

function memberOf(value: unknown): PresenceMember | null {
  if (!isParsedJsonObject(value)) return null;
  const { id, actorId, meta, updatedAt } = value;
  if (typeof id !== 'string' || typeof updatedAt !== 'number') return null;
  if (actorId !== null && typeof actorId !== 'string') return null;
  return { id, actorId, meta: isParsedJsonObject(meta) ? meta : {}, updatedAt };
}

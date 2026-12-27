// What the pages on one window are sent when it moved: the patches, or the window whole for a page
// that does not hold what they were cut from, one policy pass per subscriber either way. And the two
// frames that say it. In the entry's lane, always: the caller is holding it.

import { advance, CURSOR_ID_LIMIT, type LiveCursor, makeCursor } from './cursor';
import { signCursor } from './cursor-sign';
import type { LiveRow, RowPatch } from './json';
import type { LiveSubscription } from './live-contract';
import type { FanoutDeps, FanoutResult } from './live-fanout';
import { encodePatchFrame, samePatches } from './live-patch-encode';
import type { QueryEntry } from './query-window';
import { type Subscriber, type WindowIndex, windowIndex } from './subscriber-gate';
import { subscriptionKey } from './subscription-book';
import { encode, type Frame, PROTOCOL_VERSION } from './sync-protocol';
import { forReader, movedAlone, recordIn } from './window-diff';
import { floorHere, placeOf, retainedTo } from './window-version';
import { FRAME_LIMITS } from './wire-version';

/** What moved in a window that already holds it, and who made it. */
export interface Moved {
  readonly patches: readonly RowPatch[];
  readonly at: number;
  /** The writes behind the patches one subscriber was let see. */
  readonly writes: (allowed: readonly RowPatch[]) => readonly string[];
  /** The same writes by the row each made, for a subscriber who is sent the whole window. */
  readonly named: readonly NamedWrite[];
  /** The rows before a read replaced them: a row it moved past none of a page's own is not told. */
  readonly before?: readonly LiveRow[];
  /** The window is a guess: nobody is sent a patch out of it. */
  readonly guessed?: boolean;
  /**
   * Whether a page that was away may be sent these later. Not one that lacks a column its row has,
   * nor one at a position the window already had, where a cursor names no more than that.
   */
  readonly retained?: boolean;
}

/** Retained, then one policy pass per subscriber. In the lane, with `entry` as the change left it. */
export async function sendMoved(
  deps: FanoutDeps,
  entry: QueryEntry,
  { patches, at, writes, named, before = [], guessed = false, retained = true }: Moved,
): Promise<FanoutResult> {
  if (patches.length === 0 && !guessed) {
    return { sent: await resnapshotAll(deps, entry, named), stale: 0 };
  }
  // A frame past the decoder's ceiling is refused whole, and so many rows are a window by themselves:
  // none may resume over them, and each page is sent the window, unless that is a guess.
  if (patches.length > FRAME_LIMITS.patches) {
    floorHere(deps.source, entry);
    markAll(entry);
    return { sent: guessed ? 0 : await resnapshotAll(deps, entry, named), stale: 0 };
  }
  if (retained) {
    for (const patch of patches) deps.source.append(entry.qid, retain(patch, writes([patch])[0]));
    retainedTo(entry);
  }

  const lsn = placeOf(entry);
  const about = new Set(named.map(({ key }) => key));
  const stay = movedAlone(before, entry.rows, patches, entry.rowKey, about);
  let sent = 0;
  // Indexed once for every subscriber below, never searched per subscriber per patch — and only
  // once a subscriber reaches its gate: a change every subscriber is desynced for builds none.
  let index: WindowIndex | null = null;
  // The patch list as text, once per change for every subscriber the gate let see all of it.
  let shared: string | null = null;
  const sets: MadeSets = new Map();
  for (const subscription of entry.subscribers.values()) {
    if (guessed) {
      // The window lost its tail: guessing is how a sync engine silently diverges. Checked BEFORE
      // the mark, because a repair reads `entry.rows` — which this fanout has just declared a
      // guess — and then CLEARS the mark. A subscriber already diverged would be recorded as
      // repaired against rows nothing trusts, and the next change, having refilled the window,
      // sends it a patch instead of the snapshot it is still owed. A lost tail degrades every
      // subscriber the same way, whatever each was holding.
      subscription.socket.markDesynced(subscription.sid);
      continue;
    }
    // `desynced` had four writers and no reader: a subscriber whose patch was dropped by
    // backpressure, whose gate failed, or whose window lost its tail was recorded as diverged and
    // then served the next patch as if nothing had happened — permanently and silently stale on a
    // healthy socket. A marked subscriber is re-snapshotted out of the shared window instead, at
    // the cost of one frame and no DB read, and only then is the mark cleared.
    if (subscription.socket.desynced.has(subscription.sid)) {
      // Out of the window this change was just folded into, so it holds the change's write.
      if (await resnapshot(deps, entry, subscription, named)) sent += 1;
      continue;
    }
    const who = readerOf(subscription);
    if (who === null) continue;
    let allowed: readonly RowPatch[];
    const held = heldBy(subscription.cursor);
    index ??= windowIndex(entry.rows, entry.rowKey);
    try {
      allowed = await deps.gate.filterPatches(entry, who, patches, held, index);
      allowed = forReader(allowed, stay, held);
    } catch {
      // Already counted and reported as a gate failure. Degrade this one subscriber the way a
      // lost window tail degrades them — desynced, re-snapshotted on the next flush — because
      // rejecting here would abandon the fanout to every other subscriber over one actor's
      // broken rule, and delivering the patches anyway would be the leak.
      if (gone(deps, entry, subscription, who)) continue;
      subscription.socket.markDesynced(subscription.sid);
      deps.owe?.(entry);
      continue;
    }
    if (gone(deps, entry, subscription, who)) continue;
    if (allowed.length === 0) continue;
    const moved = advance(subscription.cursor, allowed, lsn, at);
    if (!holdAfter(entry, held, allowed, moved, sets)) {
      subscription.socket.markDesynced(subscription.sid);
      if (await resnapshot(deps, entry, subscription, named)) sent += 1;
      continue;
    }
    // Signed BEFORE the send, because the frame carries the sig of the cursor it leaves this
    // subscriber on — and seated only once the frame left, as the unsigned cursor always was.
    const next = signCursor(moved, who);
    const made = writes(allowed);
    let text: string;
    if (samePatches(allowed, patches)) {
      shared ??= JSON.stringify(patches);
      text = encodePatchFrame(subscription.sid, shared, lsn, made, next.sig);
    } else {
      text = encode(patchFrame(subscription.sid, allowed, lsn, made, next.sig));
    }
    if (subscription.socket.sendEncoded(text)) {
      subscription.cursor = next;
      sent += 1;
    } else {
      subscription.socket.markDesynced(subscription.sid);
    }
  }
  return { sent, stale: 0 };
}

/** A write this truth may hold, and the RECORD key of the row it made — what it is shown by. */
export interface NamedWrite {
  readonly write: string;
  readonly key: string;
}

/**
 * The one place a snapshot frame is built, so the identity scope, the record keys and the writes
 * cannot be told to one caller only. `keys` rides only when some key differs from its row's `id`
 * — an entity keyed by `id` sends the frame it always sent. A write in `named` is sent only when
 * the row it made is among `rows`, which are already filtered for THIS subscriber: a write behind
 * a row it may not see is another actor's, never named to it.
 */
export function snapshotFrame(
  entry: QueryEntry,
  sid: string,
  rows: readonly LiveRow[],
  cursor: LiveCursor,
  named: readonly NamedWrite[] = [],
): Frame {
  const keyOf = entry.rowKey;
  const keys = rows.map((row) => (keyOf === null ? row.id : keyOf(row)));
  const shown = new Set(keys);
  if (shown.size > cursor.ids.length) heldSets.set(cursor.ids, sharedSet(entry, shown));
  const writes = new Set<string>();
  for (const { write, key } of named) if (shown.has(key)) writes.add(write);
  const base = { type: 'snapshot', v: PROTOCOL_VERSION, sid, rows, cursor } as const;
  // Capped where the decoder caps it: a frame over the ceiling is refused whole, and a write left
  // unnamed only settles on its own HTTP answer.
  const listed = [...writes].slice(0, FRAME_LIMITS.patches);
  const withWrites = listed.length === 0 ? base : { ...base, writes: listed };
  const scoped = entry.rowEntity === null ? withWrites : { ...withWrites, entity: entry.rowEntity };
  return keys.every((key, index) => key === rows[index]?.id) ? scoped : { ...scoped, keys };
}

/**
 * Who a page on the window is judged for: the actor its socket carries now. Nobody until `authorize`
 * has answered for that one, since a rule may refuse the list and admit each row of it: the page is
 * marked, and whoever decides the new actor sends it the window, or moves it to its own tenant's
 * (`live-reauth.ts`).
 */
function readerOf({ sid, socket, admitted }: LiveSubscription): Subscriber | null {
  if (socket.actor === admitted) return { sid, actor: socket.actor };
  socket.markDesynced(sid);
  return null;
}

/**
 * Whether what was judged for `who` has nobody to go to by now. The subscription may have ended, and
 * its name be another one's; or the socket carries another actor, who is owed the window judged anew.
 */
function gone(
  deps: FanoutDeps,
  entry: QueryEntry,
  subscription: LiveSubscription,
  who: Subscriber,
): boolean {
  const { socket, sid } = subscription;
  const held = entry.subscribers.get(subscriptionKey(socket.id, sid));
  if (held !== subscription) return true;
  if (socket.actor === who.actor) return false;
  socket.markDesynced(sid);
  deps.owe?.(entry);
  return true;
}

/** Every page on the window is behind it: each is sent it whole, by whoever next answers marks. */
export function markAll(entry: QueryEntry): void {
  for (const held of entry.subscribers.values()) held.socket.markDesynced(held.sid);
}

/** Each marked subscriber, re-snapshotted out of the window just read. Frames that left. */
export async function resnapshotAll(
  deps: FanoutDeps,
  entry: QueryEntry,
  named: readonly NamedWrite[] = [],
): Promise<number> {
  let sent = 0;
  for (const subscription of entry.subscribers.values()) {
    if (!subscription.socket.desynced.has(subscription.sid)) continue;
    if (await resnapshot(deps, entry, subscription, named)) sent += 1;
  }
  return sent;
}

/**
 * What the page behind a cursor holds: the cursor's ids as a set, or all of it where the cursor had no
 * room to name them (`CURSOR_ID_LIMIT`). Built once per ids ARRAY rather than once per subscriber per
 * change. `advance` hands an update's cursor the same array it had (an update moves no id), so it
 * holds across the common change and dies with the array; an insert or delete makes a new one.
 */
const heldSets = new WeakMap<readonly string[], ReadonlySet<string>>();

/** The set of the pages that hold all of a window: most hold it, and one set does for them. */
const wholeSets = new WeakMap<QueryEntry, ReadonlySet<string>>();

function holdsAll(set: ReadonlySet<string>, records: ReadonlySet<string>): boolean {
  for (const record of records) if (!set.has(record)) return false;
  return true;
}

/** `held`, or the window's own set where that says the same. */
function sharedSet(entry: QueryEntry, held: ReadonlySet<string>): ReadonlySet<string> {
  const whole = wholeSets.get(entry);
  if (whole?.size === held.size && holdsAll(whole, held)) return whole;
  if (held.size === entry.rows.length) wholeSets.set(entry, held);
  return held;
}

/** The sets made for one change, by the set there was and what came and went. */
type MadeSets = Map<ReadonlySet<string>, Map<string, ReadonlySet<string>>>;

/** What is held after `patches`: `held` itself unless a row came or went, and then one set for all. */
function heldAfter(
  entry: QueryEntry,
  held: ReadonlySet<string>,
  patches: readonly RowPatch[],
  made: MadeSets,
): ReadonlySet<string> {
  const came = new Set<string>();
  const went = new Set<string>();
  for (const patch of patches) {
    const record = recordIn(patch);
    if (patch.op === 'delete' && !came.delete(record) && held.has(record)) went.add(record);
    if (patch.op === 'insert' && !went.delete(record) && !held.has(record)) came.add(record);
  }
  if (came.size + went.size === 0) return held;
  const crossed = JSON.stringify([[...came], [...went]]);
  const from = made.get(held) ?? new Map<string, ReadonlySet<string>>();
  made.set(held, from);
  const known = from.get(crossed);
  if (known !== undefined) return known;
  const next = new Set(held);
  for (const record of went) next.delete(record);
  for (const record of came) next.add(record);
  const after = sharedSet(entry, next);
  from.set(crossed, after);
  return after;
}

/**
 * Notes what a page that held `held` holds after `patches`, where `next` does not name all of it.
 * `false` where `next` would then have room to spare: a cursor that is not full is taken to name all
 * its page holds (`live-query.ts`), and this one's page is sent the window for a new one.
 */
function holdAfter(
  entry: QueryEntry,
  held: ReadonlySet<string>,
  patches: readonly RowPatch[],
  { ids }: LiveCursor,
  made: MadeSets,
): boolean {
  if (held.size + patches.length <= CURSOR_ID_LIMIT) return true;
  const after = heldAfter(entry, held, patches, made);
  heldSets.set(ids, after);
  return ids.length >= CURSOR_ID_LIMIT || after.size === ids.length;
}

function heldBy(cursor: LiveCursor): ReadonlySet<string> {
  const cached = heldSets.get(cursor.ids);
  if (cached !== undefined) return cached;
  const held = new Set(cursor.ids);
  heldSets.set(cursor.ids, held);
  return held;
}

/**
 * The repair for one diverged subscriber, out of the window the lane is already holding — no DB
 * read, one frame. Its cursor is rebuilt from what this subscriber may actually see, exactly as
 * `subscribe` does, because a cursor over the pre-policy window would claim ids the client was
 * never sent. The mark is cleared only on a frame that left: a send refused by backpressure keeps
 * the subscriber diverged, which is the state it is actually in.
 */
export async function resnapshot(
  deps: FanoutDeps,
  entry: QueryEntry,
  subscription: LiveSubscription,
  named: readonly NamedWrite[],
): Promise<boolean> {
  const who = readerOf(subscription);
  if (who === null) return false;
  let rows: readonly LiveRow[];
  try {
    rows = await deps.gate.filterRows(entry, who, entry.rows);
  } catch {
    // Counted and reported as a gate failure already. It stays desynced: a subscriber whose rule
    // cannot decide is not one to serve rows to, and it is asked again soon.
    if (!gone(deps, entry, subscription, who)) deps.owe?.(entry);
    return false;
  }
  if (gone(deps, entry, subscription, who)) return false;
  const cursor = signCursor(
    makeCursor(entry.qid, placeOf(entry), rows, deps.clock.now().getTime(), entry.rowKey),
    who,
  );
  const frame = snapshotFrame(entry, subscription.sid, rows, cursor, named);
  if (!subscription.socket.send(frame)) return false;
  subscription.cursor = cursor;
  subscription.socket.clearDesynced(subscription.sid);
  return true;
}

/** The patch the ring retains: the pre-policy patch plus the write that made its change. */
function retain(patch: RowPatch, write: string | undefined): RowPatch {
  return write === undefined ? patch : { ...patch, write };
}

/**
 * The one place a patch frame is built, so a live fanout and a delta resume cannot spell it two
 * ways. `writes` rides only when some keyed write made a patch here: an unkeyed change sends the
 * frame it always sent. `sig` is the signature of the cursor these patches leave the subscriber on
 * (`cursor-sign.ts`), last on the frame — `encodePatchFrame` spells the same order.
 */
export function patchFrame(
  sid: string,
  patches: readonly RowPatch[],
  lsn: string,
  writes: readonly string[],
  sig?: string,
): Frame {
  const base = { type: 'patch', v: PROTOCOL_VERSION, sid, patches, lsn } as const;
  const named = writes.length === 0 ? base : { ...base, writes };
  return sig === undefined ? named : { ...named, sig };
}

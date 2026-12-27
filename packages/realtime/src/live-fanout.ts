// One change, one query id, inside that query's lane: match it, fold it into the shared window,
// then one policy pass per subscriber over what came out. Split from `live-query.ts` because the
// registry owns the lanes and the entry table while this owns what happens inside one of them —
// and because one file runs one job. The lane itself is never taken here: the caller is holding it.

import { type Clock, isWriteDigest } from '@ultimat3/core';
import type { ChangeEvent } from './changefeed';
import type { ResumeSource } from './cursor';
import type { RowPatch } from './json';
import type { LiveSubscription } from './live-contract';
import { byRow, coveredByRead, landRead, moveByRead, readFor } from './live-reread';
import { markAll, type NamedWrite, resnapshot, resnapshotAll, sendMoved } from './live-send';
import {
  applyToWindow,
  bridgeChange,
  canAffect,
  leftTenant,
  type Projection,
  projectionOf,
} from './matcher-bridge';
import { placed, type QueryEntry, readInLane } from './query-window';
import type { SubscriberGate } from './subscriber-gate';
import { subscriptionKey } from './subscription-book';
import { floorHere, moveRows, stateOf } from './window-version';

export interface FanoutDeps {
  readonly gate: SubscriberGate;
  readonly source: ResumeSource;
  readonly clock: Clock;
  /** A page here is owed its window, and nothing on its way brings it: do it soon (`live-retry.ts`). */
  readonly owe?: (entry: QueryEntry) => void;
}

export interface FanoutResult {
  /** Frames that left this node for this query id. */
  readonly sent: number;
  /** `1` when the change was at or below the window's own lsn — `live.changes_stale`. */
  readonly stale: number;
}

/**
 * The fanout for one entry, run inside that entry's lane — so the window this mutates at the top is
 * still the window every subscriber's gate reads at the bottom, and the patches reach the retained
 * buffer in the order the client will be asked to fold them.
 */
export async function fanoutChange(
  deps: FanoutDeps,
  entry: QueryEntry,
  change: ChangeEvent,
): Promise<FanoutResult> {
  // A window that missed a change must be replaced before it is patched again, and it can only be
  // replaced here — a fanout holds this entry's lane, and `fillWindow` takes the same one.
  // No read has landed in this window yet: there is nothing to patch, and a patch folded into the
  // empty rows would move `entry.lsn` past the read in flight and get that read discarded as older
  // than the window — every row but the patched one lost, permanently. Marked stale instead, so the
  // read that lands is applied and followed by one that includes this change. Only a change to a
  // relation it READS (the guard `truncated` uses): any other is no hole in that read, and staling
  // on it made every new window on a busy node read twice and re-snapshot every subscriber.
  if (entry.applied === 0) {
    if (entry.shape.entities.includes(change.table)) entry.stale = true;
    return { sent: 0, stale: 0 };
  }
  if (change.op === 'truncate') return await truncated(deps, entry, change);
  // Too big for the bus: a value it lacks may be the one that changed, so the window is re-read —
  // this one, and not a list of another tenant's. One that names no tenant could be anybody's: a
  // re-read shows nobody a row, so here that opens every window rather than none (`canAffect`).
  if (change.oversized === true) {
    const { columns: _columns, tenantTables: _tables, ...shape } = entry.shape;
    const moved = canAffect(shape, change) || leftTenant(shape, change, entry.rows) !== false;
    return moved ? await truncated(deps, entry, change) : { sent: 0, stale: 0 };
  }
  // Screened, not trusted: a frame carrying anything but a digest is refused WHOLE by the decoder,
  // so a malformed label would cost every subscriber this change rather than one page its echo.
  const write = isWriteDigest(change.write) ? change.write : null;
  const writes = write === null ? [] : [write];
  // What a re-snapshot out of rows that hold this change may name: the write, by the row it made.
  const named = namedBy(entry, change, write);
  const reread = entry.stale;
  if (reread) {
    await readInLane(entry);
    // What was retained before this read has a hole exactly where the staleness came from.
    floorHere(deps.source, entry);
    // Every subscriber was fed from the rows this read just replaced, so each is owed a snapshot —
    // not only the ones `invalidate()` marked: a read that failed or timed out stales the window
    // and marks nobody.
    markAll(entry);
    // The read claims to hold this change already (`lsn` is the node's newest when it began), so
    // there is nothing to patch. Returning before the loop below was the defect: the guard after
    // this refused the change as stale and every desynced subscriber went without the change AND
    // without its snapshot — a run console frozen on its first event after one `updateWhere`.
    if (change.lsn <= entry.lsn) {
      readFor(entry, change);
      return { sent: await resnapshotAll(deps, entry, named), stale: 0 };
    }
  }
  // The consume-side twin of the replicator's own duplicate guard, which had none. `entry.lsn =
  // change.lsn` was unconditional, so a change the window already holds — a redelivery, or one
  // that arrived behind the snapshot that already included it — rewound every subscriber's cursor
  // to it and asked them to fold state they had already folded over newer rows. One the window's
  // last read returned ahead of the feed is no such thing: what is left of it is its write.
  if (entry.lsn !== '' && change.lsn <= entry.lsn) {
    const patches = coveredByRead(entry, change, write !== null);
    if (patches === null) return { sent: 0, stale: 1 };
    if (patches.length === 0) return { sent: 0, stale: 0 };
    return await sendMoved(deps, entry, { patches, at: change.at, writes: byRow(named), named });
  }
  const bridged = bridgeChange(entry.shape, entry.matcher, change, entry.rows);
  // Matching nothing ends the fanout, but never before a re-read's marks are answered. Named
  // nothing: that read began before this change, so it is not truth that holds its write.
  if (!bridged) return { sent: reread ? await resnapshotAll(deps, entry) : 0, stale: 0 };
  // What the change moved is the read's to say (`live-reread.ts`). One made above, for a stale
  // window, began after this change was handed over: it holds it, and everyone is owed its rows.
  if (bridged.reread === true) {
    if (reread) {
      entry.lsn = change.lsn;
      floorHere(deps.source, entry);
      return { sent: await resnapshotAll(deps, entry, named), stale: 0 };
    }
    return await moveByRead(deps, entry, change, named);
  }
  // Keyed ONCE, here, before the retained window stores them: a resume replays the same key.
  const result = { ...bridged, patches: keyPatches(entry, change, bridged.patches) };
  // Asked of the window as it stood BEFORE this change: the partial row must not teach it a shape.
  const partial = lacksOmitted(change, result.patches, projectionOf(entry.rows));
  entry.lsn = change.lsn;
  moveRows(
    entry,
    applyToWindow(entry.rows, result.patches, entry.rowKey),
    result.patches.length > 0,
  );
  // The window lost its tail — or adopted a row the change could not carry whole — so what it
  // holds is a guess: the next delivery re-reads it rather than patching a guess, and every
  // subscriber below is re-snapshotted out of what that returns.
  const guessed = result.refill || partial;
  if (guessed) entry.stale = true;
  // The retained window holds the pre-policy patch; resume re-filters it per subscriber. A partial
  // row is never retained: replayed, it is the same missing column on a resuming client. Each
  // retained patch keeps the write that made it, so a delta resume can name it too.
  if (partial) {
    // And the ring says so now, not at the re-read: a resume in between got a delta lacking it.
    floorHere(deps.source, entry);
  }
  return await sendMoved(deps, entry, {
    patches: placed(entry, result.patches),
    at: change.at,
    // Every patch here is this change's, so its write is behind each of them.
    writes: () => writes,
    named,
    guessed,
    retained: !partial,
  });
}

/**
 * Whether a row ENTERS the window without a column the change did not carry
 * (`ChangeEvent.omitted`: an unchanged out-of-line value Postgres logged no bytes for). An update
 * patch is safe — it merges onto a window row that already holds the column — but an add adopts
 * the row as the whole row, into the window, every later snapshot and the retained ring. An
 * unread projection (an empty window) cannot rule a column out, so every omitted one counts.
 */
function lacksOmitted(
  change: ChangeEvent,
  patches: readonly RowPatch[],
  projection: Projection,
): boolean {
  const omitted = change.omitted;
  if (omitted === undefined || omitted.length === 0) return false;
  return patches.some(
    (patch) =>
      patch.op === 'insert' &&
      patch.row !== null &&
      omitted.some(
        (column) =>
          (projection === undefined || projection.has(column)) &&
          !Object.hasOwn(patch.row ?? {}, column),
      ),
  );
}

/**
 * Every row of a relation this window reads is gone. There is nothing to patch from — a truncate
 * names no row — so the window is re-read now, in the lane, and every subscriber is re-snapshotted
 * out of what came back: a window that kept the truncated rows until its next change would serve
 * them to every new subscriber in the meantime.
 */
async function truncated(
  deps: FanoutDeps,
  entry: QueryEntry,
  change: ChangeEvent,
): Promise<FanoutResult> {
  if (!entry.shape.entities.includes(change.table)) return { sent: 0, stale: 0 };
  await readInLane(entry);
  readFor(entry, change);
  floorHere(deps.source, entry);
  markAll(entry);
  return { sent: await resnapshotAll(deps, entry), stale: 0 };
}

/**
 * The repair when no change is coming: the socket drained, and a query nobody writes to has no next
 * fanout to read the mark. Run in the entry's lane, and the mark asked inside it, so two drains
 * landing together send one snapshot. Named nothing: this window was not read for any write.
 *
 * Not out of a stale window: that one is owed a read, which answers its marks. One with a read out is
 * sent as it is, since that read tells every page what it moved.
 */
export async function repairSubscriber(
  deps: FanoutDeps,
  entry: QueryEntry,
  subscription: LiveSubscription,
): Promise<boolean> {
  if (entry.stale) return false;
  if (!subscription.socket.desynced.has(subscription.sid)) return false;
  const held = entry.subscribers.get(subscriptionKey(subscription.socket.id, subscription.sid));
  if (held !== subscription) return false;
  return await resnapshot(deps, entry, subscription, []);
}

/**
 * What one window owes, paid in its lane: by the retry that came due, or by the node's sweep. A stale
 * window is read once, however many pages are on it, and each is told what moved; a marked one is
 * sent it whole. Frames that left.
 */
export async function repairWindow(deps: FanoutDeps, entry: QueryEntry): Promise<number> {
  if (entry.stale && entry.subscribers.size > 0) {
    const sent = await landRead(deps, entry, await readInLane(entry));
    // A cursor that names a position alone may be of a node that heard what this one missed.
    if (!stateOf(entry).byRead) floorHere(deps.source, entry);
    return sent;
  }
  return await resnapshotAll(deps, entry);
}

/** The change's write, by the record key of the row it made; nothing for an unkeyed change. */
function namedBy(
  entry: QueryEntry,
  change: ChangeEvent,
  write: string | null,
): readonly NamedWrite[] {
  const whole = change.after ?? change.before;
  if (write === null || whole === null) return [];
  return [{ write, key: entry.rowKey === null ? whole.id : entry.rowKey(whole) }];
}

/**
 * A patch's record key, from the change's WHOLE row — an update patch carries only the changed
 * columns, and a key needs every primary-key column. Only stamped where it differs from `id`. One
 * about another row, which this change pushed out of a full window, has that row's. A matcher over a
 * window that holds two records of one `id` says by `key` or `index` which of them leaves.
 */
function keyPatches(
  entry: QueryEntry,
  change: ChangeEvent,
  patches: readonly RowPatch[],
): readonly RowPatch[] {
  const keyOf = entry.rowKey;
  const whole = change.after ?? change.before;
  if (keyOf === null || whole === null) return patches;
  const own = keyOf(whole);
  const leaving = ({ id, index }: RowPatch): string => {
    const placed = index === undefined ? undefined : entry.rows[index];
    if (placed?.id === id) return keyOf(placed);
    const held = entry.rows.filter((row) => row.id === id).map(keyOf);
    // Nothing says which: the row the change is about, where the window held it.
    return held.includes(own) ? own : (held[0] ?? (id === whole.id ? own : id));
  };
  return patches.map((patch) => {
    if (patch.key !== undefined) return patch;
    const about = patch.op !== 'delete' && patch.id === whole.id;
    const key = about ? own : leaving(patch);
    return key === patch.id ? patch : { ...patch, key };
  });
}

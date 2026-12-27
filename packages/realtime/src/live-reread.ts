// The read one change asks of a window. A change says THAT the rows moved, never what they are: the
// feed hands over the stored row, and only the query's `sql` says which of it is shown and how. So
// the window is read, in its lane, and what moved goes out as the patches between the two reads.
// Whoever asked for the read: a change, a page that was opened, or a repair.

import type { ChangeEvent } from './changefeed';
import type { RowPatch } from './json';
import type { FanoutDeps, FanoutResult } from './live-fanout';
import { markAll, type NamedWrite, sendMoved } from './live-send';
import { bridgeChange } from './matcher-bridge';
import { type Landing, placed, type QueryEntry, readInLane } from './query-window';
import { namePatch, recordIn, recordOf } from './window-diff';
import { floorHere, placeOf, stateOf } from './window-version';

/** The changes a window's last reads returned ahead of the feed: after `from`, up to its own lsn. */
const ahead = new WeakMap<QueryEntry, { from: string; readonly to: string }>();

/**
 * Reads the window `change` moved, and sends what moved. In the caller's lane, so the rows under the
 * read are the ones its subscribers were last sent.
 *
 * The rows are as of the READ, which may be later than the change: the window takes the position the
 * read claims, and what the feed still brings from before it is `coveredByRead`'s. A node that claims
 * none reads again for the next change, and finds nothing moved.
 */
export async function moveByRead(
  deps: FanoutDeps,
  entry: QueryEntry,
  change: ChangeEvent,
  named: readonly NamedWrite[],
): Promise<FanoutResult> {
  const { moved, before } = await readInLane(entry);
  readFor(entry, change);
  // The row the change is about is named even as it was: a change to a column no read returns is
  // still that row's, and another read may have brought its new values already.
  // One that is gone has none: its old image may hold too little of it to say which record it was.
  const record = change.after === null ? undefined : recordOf(change.after, entry.rowKey);
  const told = record === undefined || moved.some((patch) => recordIn(patch) === record);
  const patches = placed(entry, told ? moved : [...moved, ...nameOf(entry, record)]);
  const said = { patches, at: change.at, writes: byRow(named), named, before };
  return await sendMoved(deps, entry, said);
}

/**
 * The window was just read for `change`, and stands where that read says, or where the change does.
 * What the feed still brings from between the two is held already: `coveredByRead` tells of it.
 */
export function readFor(entry: QueryEntry, { lsn }: ChangeEvent): void {
  if (entry.lsn > lsn) ahead.set(entry, { from: lsn, to: entry.lsn });
  else entry.lsn = lsn;
}

/** A record of the window as an `update` of no column; nothing for one it does not hold. */
function nameOf(entry: QueryEntry, record: string): readonly RowPatch[] {
  const { rowKey } = entry;
  const records = entry.rows.map((row) => recordOf(row, rowKey));
  const index = records.indexOf(record);
  const row = entry.rows[index];
  return row === undefined ? [] : [namePatch(row, index, { lsn: placeOf(entry), rowKey })];
}

/**
 * A read nobody's change asked for landed on a window pages are open on: each is sent what it moved.
 *
 * One that moved rows and no position saw a commit whose change is still to come. Where a cursor names
 * the position alone it no longer says which rows it stands for, so the retained ring refuses it.
 */
export async function landRead(
  deps: FanoutDeps,
  entry: QueryEntry,
  { moved, from, before: rows }: Landing,
): Promise<number> {
  const further = entry.lsn > from;
  if (further) {
    // On the heels of another such read, what the feed has not brought of that one is still to come.
    const before = ahead.get(entry);
    ahead.set(entry, { from: before?.to === from ? before.from : from, to: entry.lsn });
  }
  const retained = further || stateOf(entry).byRead;
  if (!retained && moved.length > 0) floorHere(deps.source, entry);
  const at = deps.clock.now().getTime();
  try {
    const said = { patches: moved, at, writes: () => [], named: [], before: rows, retained };
    return (await sendMoved(deps, entry, said)).sent;
  } catch (error) {
    // Told to some, perhaps: nobody here holds the window for certain.
    markAll(entry);
    deps.owe?.(entry);
    throw error;
  }
}

/**
 * What is left to send of a change at or below the window's lsn: `null` when the window is past it
 * for any other reason than its last read — a redelivery, refused as stale. A change that read
 * returned has no value to add, only the write that made it: a page holding that write open settles
 * it by name, so a keyed one is one `update` of its row with the `id` alone.
 */
export function coveredByRead(
  entry: QueryEntry,
  change: ChangeEvent,
  keyed: boolean,
): readonly RowPatch[] | null {
  const read = ahead.get(entry);
  if (read === undefined || read.to !== entry.lsn || change.lsn <= read.from) return null;
  read.from = change.lsn;
  if (!keyed || change.op === 'delete' || change.after === null) return [];
  // Asked of the matcher too: a row of another relation may spell the same id.
  if (!bridgeChange(entry.shape, entry.matcher, change, entry.rows)) return [];
  return nameOf(entry, recordOf(change.after, entry.rowKey));
}

/**
 * The writes among `named` whose row is among some patches. A read may return more than the change
 * that asked for it, so a patch is a write's only when it is about the row that write made.
 */
export const byRow =
  (named: readonly NamedWrite[]) =>
  (patches: readonly RowPatch[]): readonly string[] =>
    named
      .filter(({ key }) => patches.some((patch) => recordIn(patch) === key))
      .map(({ write }) => write);

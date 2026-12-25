// The read one change asks of a window. A change says THAT the rows moved, never what they are: the
// feed hands over the stored row, and only the query's `sql` says which of it is shown and how. So
// the window is read, in its lane, and what moved goes out as the patches between the two reads.

import { type FlightGate, flightGate } from '@ultimat3/core';
import type { ChangeEvent } from './changefeed';
import type { RowPatch } from './json';
import type { NamedWrite } from './live-fanout';
import { bridgeChange } from './matcher-bridge';
import { type QueryEntry, refillWindowInLane } from './query-window';
import { diffWindows, namePatch } from './window-diff';

/**
 * Reads one node runs at once because of changes, for `REPAIR_WIDTH`'s reason: one write can move
 * every window over its table, and a read for each at the same moment is a queue on the pool that
 * the requests stand behind.
 */
export const REREAD_WIDTH = 8;

/** One gate per node, by what its registry hands every fanout. */
const gates = new WeakMap<object, FlightGate>();

function gateOf(node: object): FlightGate {
  const held = gates.get(node);
  if (held !== undefined) return held;
  // No bound on who waits: a lane waits with one read, so there are never more than windows.
  const gate = flightGate(
    { maxConcurrent: REREAD_WIDTH, maxQueued: Number.MAX_SAFE_INTEGER },
    { subject: 'live window reads' },
  );
  gates.set(node, gate);
  return gate;
}

/** The changes a window's last read returned ahead of the feed: after `from`, up to its own lsn. */
const ahead = new WeakMap<QueryEntry, { from: string; readonly to: string }>();

/**
 * Reads the window `change` moved, and answers what moved. In the caller's lane, so the rows under
 * the read are the ones its subscribers were last sent.
 *
 * The rows are as of the READ, which may be later than the change: the window takes the position the
 * read claims, and what the feed still brings from before it is `coveredByRead`'s. A node that claims
 * none reads again for the next change, and finds nothing moved.
 */
export function moveByRead(
  entry: QueryEntry,
  change: ChangeEvent,
  node: object,
): Promise<readonly RowPatch[]> {
  return gateOf(node).run(async () => {
    const before = entry.rows;
    await refillWindowInLane(entry);
    if (entry.lsn > change.lsn) ahead.set(entry, { from: change.lsn, to: entry.lsn });
    else entry.lsn = change.lsn;
    const id = (change.after ?? change.before)?.id;
    return diffWindows(before, entry.rows, {
      lsn: entry.lsn,
      touched: new Set(id === undefined ? [] : [id]),
      rowKey: entry.rowKey,
    });
  });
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
  const { id } = change.after;
  const index = entry.rows.findIndex((row) => row.id === id);
  const row = entry.rows[index];
  // Asked of the matcher too: a row of another relation may spell the same id.
  if (row === undefined || !bridgeChange(entry.shape, entry.matcher, change, entry.rows)) return [];
  return [namePatch(row, index, entry)];
}

/**
 * The writes among `named` whose row is among some patches. A read may return more than the change
 * that asked for it, so a patch is a write's only when it is about the row that write made.
 */
export const byRow =
  (named: readonly NamedWrite[]) =>
  (patches: readonly RowPatch[]): readonly string[] =>
    named
      .filter(({ key }) => patches.some((patch) => (patch.key ?? patch.id) === key))
      .map(({ write }) => write);

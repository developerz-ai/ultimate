// One subscriber resuming onto its window from a cursor: replay the retained patches when the
// cursor is inside them, serve one bounded snapshot when it is not. Split from `live-query.ts` at
// that file's size ceiling — the registry owns the entry table and who is attached to what; this
// owns what a returning subscriber is SENT. It attaches nothing: the caller seats the cursor.

import type { Clock } from '@ultimat3/core';
import {
  advance,
  type LiveCursor,
  makeCursor,
  type ReconnectBudget,
  type ResumeSource,
  resumeFrom,
} from './cursor';
import { signCursor } from './cursor-sign';
import { hasColumn, type JsonObject, type LiveRow, type RowPatch } from './json';
import type { SnapshotResult } from './live-contract';
import { type NamedWrite, patchFrame, snapshotFrame } from './live-send';
import { narrowRow } from './matcher-bridge';
import type { QueryEntry } from './query-window';
import type { Subscriber, SubscriberGate } from './subscriber-gate';
import type { Frame } from './sync-protocol';
import { recordOf, type WindowDiffOptions } from './window-diff';
import { stateOf } from './window-version';

export interface ResumeOntoDeps {
  readonly source: ResumeSource;
  readonly budget?: ReconnectBudget | undefined;
  readonly clock: Clock;
  readonly gate: SubscriberGate;
  /** The window, read once for the entry and filtered for THIS subscriber. */
  read(): Promise<SnapshotResult>;
  /** Fills an entry nothing has read yet: a database read the caller pays for. */
  fill(): Promise<void>;
}

/**
 * The frame a resuming subscriber needs and the cursor it is seated under. The caller has already
 * established that `cursor` names THIS window — a cursor is client data, and one minted for another
 * window is a cold start, never a replay of a ring this window does not own — and that it carries
 * a `sig` minted for this cursor and this subscriber (`CursorTrust.admits`). `null` when what is
 * retained does not end at the rows held: a read moved them and has told nobody yet, so how the page
 * comes to them nobody can say, and it is sent them whole.
 */
export async function resumeOnto(
  deps: ResumeOntoDeps,
  entry: QueryEntry,
  who: Subscriber,
  cursor: LiveCursor,
  now: number,
): Promise<{ readonly cursor: LiveCursor; readonly frame: Frame } | null> {
  const { retained } = stateOf(entry);
  const resumed = await resumeFrom(cursor, {
    source: deps.source,
    ...(deps.budget ? { budget: deps.budget } : {}),
    clock: deps.clock,
    snapshot: () => deps.read(),
  });
  if (resumed.kind !== 'delta') {
    // Read after every retained patch, so it holds their writes; `snapshotFrame` names only those
    // behind a row this subscriber was given. Out of the ring's window there is nothing to name,
    // and a write left unnamed settles on its own HTTP answer.
    const named = retainedWrites(deps.source.since(entry.qid, cursor.lsn) ?? []);
    const { lsn } = resumed.cursor;
    const fresh = signCursor(makeCursor(entry.qid, lsn, resumed.rows, now, entry.rowKey), who);
    return { cursor: fresh, frame: snapshotFrame(entry, who.sid, resumed.rows, fresh, named) };
  }
  // The gate decides about whole rows out of the shared window, and an entry nothing has read
  // yet has none — every patch would meet an empty window and be withheld. Filling is
  // conditional on purpose: a restart storm resumes onto entries that already hold a live
  // window, and re-reading per resuming subscriber is the cost a delta resume exists to skip.
  if (entry.lsn === '') await deps.fill();
  else if (stateOf(entry).version !== retained) return null;
  // The live entry on purpose: a resume runs outside the lane, so the window under it may
  // have moved on — always forwards, and a row whose grant was revoked in the meantime is
  // one this pass must refuse rather than replay from the state it had at the cursor's lsn.
  const net = netPatches(resumed.patches, entry.rows, entry.rowKey);
  const patches = await deps.gate.filterPatches(entry, who, net, new Set(cursor.ids));
  // Advanced over the FILTERED list, never over `resumed.cursor` — which `resumeFrom` built
  // by advancing across the retained window, and that window is PRE-POLICY. Seated as it
  // came back, this subscriber's `cursor.ids` gained the id of every row inserted for every
  // OTHER actor while it was away; `subscriber-gate` then reads `held.has(patch.id)` off it,
  // takes the "the subscriber holds this row" branch, and delivers a `delete` frame carrying
  // another tenant's row id and the instant it went. The leak that branch closes, re-opened
  // one layer up. `live-fanout.ts` advances over `allowed` for exactly this reason.
  // Signed where it is seated: the sig the client sent covered the cursor it sent, not this one.
  const seated = signCursor(advance(cursor, patches, resumed.cursor.lsn, now), who);
  const { bare, writes } = namedWrites(patches);
  return { cursor: seated, frame: patchFrame(who.sid, bare, seated.lsn, writes, seated.sig) };
}

/**
 * The writes behind the patches this subscriber is sent, each named once, and the patches as the
 * wire spells them. Read off the FILTERED list: a write behind a row the gate withheld is another
 * actor's, and naming it here would tell this page that write happened.
 */
function namedWrites(patches: readonly RowPatch[]): {
  readonly bare: readonly RowPatch[];
  readonly writes: readonly string[];
} {
  const writes = new Set<string>();
  const bare = patches.map((patch) => {
    if (patch.write === undefined) return patch;
    writes.add(patch.write);
    const { write: _named, ...rest } = patch;
    return rest;
  });
  return { bare, writes: [...writes] };
}

/** Each retained write, by the record key of the row its patch made. */
function retainedWrites(patches: readonly RowPatch[]): readonly NamedWrite[] {
  const named: NamedWrite[] = [];
  for (const patch of patches) {
    if (patch.write !== undefined) named.push({ write: patch.write, key: patch.key ?? patch.id });
  }
  return named;
}

// What several changes come to for a page that folds them at once: each one's place was a place among
// the rows of its own moment, and a page has only the first rows and the last. So every row is told once,
// as it ended, at its place among the last.

/**
 * `patches` over a window that ended as `rows`, in the order one diff of the two would have
 * (`diffWindows`): what left first, then what came or changed by ascending place. A row that left and
 * came back is both, and a row is one record whatever its `id`, as in that diff. The writes behind a row
 * are each still named, by an `update` that says no more; of one that is gone, the last.
 */
export function netPatches(
  patches: readonly RowPatch[],
  rows: readonly LiveRow[],
  rowKey: WindowDiffOptions['rowKey'],
): readonly RowPatch[] {
  const places = new Map(rows.map((row, index) => [recordOf(row, rowKey), index]));
  const byRow = new Map<string, RowPatch[]>();
  for (const patch of patches) {
    const record = patch.key ?? patch.id;
    const of = byRow.get(record);
    if (of === undefined) byRow.set(record, [patch]);
    else of.push(patch);
  }
  const gone: RowPatch[] = [];
  const here: { readonly index: number; readonly patches: readonly RowPatch[] }[] = [];
  for (const [record, of] of byRow) {
    const last = of.at(-1);
    if (last === undefined) continue;
    const index = places.get(record);
    const row = index === undefined ? undefined : rows[index];
    const { write: _write, index: _index, ...rest } = last;
    const left: RowPatch = { ...rest, op: 'delete', row: null };
    if (index === undefined || row === undefined) {
      gone.push(last.write === undefined ? left : { ...left, write: last.write });
      continue;
    }
    const columns = new Set(of.flatMap((patch) => Object.keys(patch.row ?? {})));
    // No update says that a column is gone, so a row that has one of them no more is replaced.
    const lost = [...columns].some((name) => !hasColumn(row, name));
    if (lost || of.some((patch) => patch.op === 'delete')) gone.push(left);
    const whole = lost || of.some((patch) => patch.op !== 'update');
    // Under the id it has now, which what is retained may not know yet: a record is its key.
    const { key: _key, ...said } = { ...rest, id: row.id };
    const named = record === row.id ? said : { ...said, key: record };
    // A matcher that places no row leaves each where it lands, here as in its own frame.
    const base = of.some((patch) => patch.index !== undefined) ? { ...named, index } : named;
    here.push({ index, patches: arrived(of, base, whole ? row : narrowRow(row, columns), whole) });
  }
  here.sort((a, b) => a.index - b.index);
  return [...gone, ...here.flatMap((row) => row.patches)];
}

/**
 * One row that is in the window: `whole` when it came meanwhile, else the columns that changed. Its
 * values are the window's, never a patch's: a rule asked about the row as it was would decide on another.
 */
function arrived(
  of: readonly RowPatch[],
  base: Omit<RowPatch, 'write'>,
  row: JsonObject,
  whole: boolean,
): readonly RowPatch[] {
  const said: RowPatch = { ...base, op: whole ? 'insert' : 'update', row };
  const [first, ...others] = of.flatMap((patch) => patch.write ?? []);
  if (first === undefined) return [said];
  const name = (write: string): RowPatch => ({
    ...base,
    op: 'update',
    row: { id: base.id },
    write,
  });
  return [{ ...said, write: first }, ...others.map(name)];
}

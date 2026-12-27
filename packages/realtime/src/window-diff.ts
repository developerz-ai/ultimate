// Two reads of one live window, as the patches between them: what a client folds onto the first to
// hold the second. Values and order are the later read's alone.

import { changedColumns, hasColumn, type LiveRow, type RowPatch } from './json';

export interface WindowDiffOptions {
  /** Where the later read sits in the change stream. */
  readonly lsn: string;
  /** The record key a row travels under; `null` = its `id`. */
  readonly rowKey: ((row: LiveRow) => string) | null;
}

/** An `update` that changes no column: it says which row a write was about, and carries its `id`. */
export function namePatch(
  row: LiveRow,
  index: number,
  { lsn, rowKey }: WindowDiffOptions,
): RowPatch {
  return { op: 'update', id: row.id, row: { id: row.id }, lsn, index, ...keyOf(row, rowKey) };
}

/** The record a row is, by name. */
export const recordOf = (row: LiveRow, rowKey: WindowDiffOptions['rowKey']): string =>
  rowKey === null ? row.id : rowKey(row);

/** The record a patch is about, by the same name. */
export const recordIn = (patch: RowPatch): string => patch.key ?? patch.id;

/** Stamped only where it differs from the `id`, as on every patch. */
const keyOf = (row: LiveRow, rowKey: WindowDiffOptions['rowKey']): { readonly key?: string } => {
  const key = recordOf(row, rowKey);
  return key === row.id ? {} : { key };
};

/** Whether `after` leaves out a column `before` had: a patch says what a column is now, never that. */
const lost = (before: LiveRow, after: LiveRow): boolean =>
  Object.keys(before).some((name) => hasColumn(before, name) && !hasColumn(after, name));

/**
 * Deletes first, then inserts and updates by ascending place, so an insert's `index` is its place in
 * a list that already holds every row before it. A row that moved is a delete and an insert: a held
 * row keeps its place when a patch is folded (`apply-patches.ts`). So is one that lost a column, sent
 * whole where it stood. A row is told from another by its record key, under which a page holds it.
 */
export function diffWindows(
  before: readonly LiveRow[],
  after: readonly LiveRow[],
  options: WindowDiffOptions,
): readonly RowPatch[] {
  const { lsn, rowKey } = options;
  const was = new Map(before.map((row, at) => [recordOf(row, rowKey), { row, at }]));
  const held = after.map((row) => {
    const same = was.get(recordOf(row, rowKey));
    return same === undefined || lost(same.row, row) ? undefined : same;
  });
  const stays = inPlace(held.map((same) => same?.at));
  const kept = new Set([...stays].map((index) => held[index]?.row));

  const patches: RowPatch[] = [];
  for (const row of before) {
    if (kept.has(row)) continue;
    patches.push({ op: 'delete', id: row.id, row: null, lsn, ...keyOf(row, rowKey) });
  }
  after.forEach((row, index) => {
    const same = stays.has(index) ? held[index] : undefined;
    if (same === undefined) {
      patches.push({ op: 'insert', id: row.id, row, lsn, index, ...keyOf(row, rowKey) });
      return;
    }
    const columns = changedColumns(same.row, row);
    if (Object.keys(columns).length === 0) return;
    const named = namePatch(row, index, options);
    patches.push({ ...named, row: { ...named.row, ...columns } });
  });
  return patches;
}

/** A row that both reads hold, and where it was. */
export interface StayingRow {
  readonly record: string;
  readonly was: number;
  /** Told as gone and come, and whether that tells of a move and of nothing else. */
  readonly told: boolean;
  readonly moved: boolean;
}

/**
 * The rows both reads hold, in the order of the later one; `null` where none is told as moved alone.
 * `about`: records a page is told of whatever became of them, since a write of its own made them.
 */
export function movedAlone(
  before: readonly LiveRow[],
  after: readonly LiveRow[],
  patches: readonly RowPatch[],
  rowKey: WindowDiffOptions['rowKey'],
  about: ReadonlySet<string>,
): readonly StayingRow[] | null {
  const inserted = new Set<string>();
  for (const patch of patches) if (patch.op === 'insert') inserted.add(recordIn(patch));
  const was = new Map(before.map((row, at) => [recordOf(row, rowKey), { row, at }]));
  const stay = after.flatMap((row): StayingRow[] => {
    const record = recordOf(row, rowKey);
    const same = was.get(record);
    if (same === undefined) return [];
    const told = inserted.has(record);
    const kept = told && !about.has(record) && !lost(same.row, row);
    const moved = kept && Object.keys(changedColumns(same.row, row)).length === 0;
    return [{ record, was: same.at, told, moved }];
  });
  return stay.some(({ moved }) => moved) ? stay : null;
}

/**
 * `allowed`, what the gate lets one reader see, less each row told as moved that stands where it stood
 * among the rows of theirs: what it passed, or was passed by, is a row they may not see. `held`: the
 * records they hold, all of them.
 */
export function forReader(
  allowed: readonly RowPatch[],
  stay: readonly StayingRow[] | null,
  held: ReadonlySet<string>,
): readonly RowPatch[] {
  if (stay === null || allowed.length === 0) return allowed;
  const back = new Set<string>();
  for (const patch of allowed) {
    if (patch.op === 'insert' && held.has(recordIn(patch))) back.add(recordIn(patch));
  }
  // One they lost with its move is off their list before any row is placed on it.
  const theirs = stay.filter((row) => held.has(row.record) && (!row.told || back.has(row.record)));
  // In place: after every row it stood after, and before every one it stood before.
  let last = -1;
  const behind = theirs.map(({ was }) => {
    const highest = last;
    last = Math.max(last, was);
    return highest;
  });
  const still = new Set<string>();
  let lowest = Number.POSITIVE_INFINITY;
  for (const [at, { record, was, moved }] of [...theirs.entries()].reverse()) {
    if (moved && was > (behind[at] ?? -1) && was < lowest) still.add(record);
    lowest = Math.min(lowest, was);
  }
  if (still.size === 0) return allowed;
  return allowed.filter((patch) => patch.op === 'update' || !still.has(recordIn(patch)));
}

/**
 * Which rows keep their place: the longest run whose earlier places ascend, by index into `places`.
 * `undefined` is a row that had none. The rest move, so one row dragged across a window is one move
 * and not one per row it passed.
 */
function inPlace(places: readonly (number | undefined)[]): ReadonlySet<number> {
  /** `ends[n]`: the index whose place ends the best run of length `n + 1` so far. */
  const ends: { readonly index: number; readonly place: number }[] = [];
  const previous = new Map<number, number>();
  places.forEach((place, index) => {
    if (place === undefined) return;
    let low = 0;
    let high = ends.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((ends[middle]?.place ?? 0) < place) low = middle + 1;
      else high = middle;
    }
    const shorter = ends[low - 1];
    if (shorter !== undefined) previous.set(index, shorter.index);
    ends[low] = { index, place };
  });
  const run = new Set<number>();
  for (let at = ends.at(-1)?.index; at !== undefined; at = previous.get(at)) run.add(at);
  return run;
}

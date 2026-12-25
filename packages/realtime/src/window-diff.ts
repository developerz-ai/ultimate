// Two reads of one live window, as the patches between them: what a client folds onto the first to
// hold the second. Values and order are the later read's alone.

import { changedColumns, type LiveRow, type RowPatch } from './json';

export interface WindowDiffOptions {
  /** Where the later read sits in the change stream. */
  readonly lsn: string;
  /** The record key a row travels under; `null` = its `id`. */
  readonly rowKey: ((row: LiveRow) => string) | null;
  /**
   * Rows the change behind this read is about. One that stayed as it was is still one `update`, as a
   * change to a column no read returns always was (`namePatch`).
   */
  readonly touched: ReadonlySet<string>;
}

/** An `update` that changes no column: it says which row a write was about, and carries its `id`. */
export function namePatch(
  row: LiveRow,
  index: number,
  { lsn, rowKey }: Pick<WindowDiffOptions, 'lsn' | 'rowKey'>,
): RowPatch {
  return { op: 'update', id: row.id, row: { id: row.id }, lsn, index, ...keyOf(row, rowKey) };
}

/** Stamped only where it differs from the `id`, as on every patch. */
const keyOf = (row: LiveRow, rowKey: WindowDiffOptions['rowKey']): { readonly key?: string } => {
  const key = rowKey === null ? row.id : rowKey(row);
  return key === row.id ? {} : { key };
};

/**
 * Deletes first, then inserts and updates by ascending place, so an insert's `index` is its place in
 * a list that already holds every row before it. A row that moved is a delete and an insert: a held
 * row keeps its place when a patch is folded (`apply-patches.ts`).
 */
export function diffWindows(
  before: readonly LiveRow[],
  after: readonly LiveRow[],
  options: WindowDiffOptions,
): readonly RowPatch[] {
  const { lsn, rowKey, touched } = options;
  const was = new Map(before.map((row, at) => [row.id, { row, at }]));
  const stays = inPlace(after.map((row) => was.get(row.id)?.at));
  const kept = new Set(after.filter((_row, at) => stays.has(at)).map((row) => row.id));

  const patches: RowPatch[] = [];
  for (const row of before) {
    if (kept.has(row.id)) continue;
    patches.push({ op: 'delete', id: row.id, row: null, lsn, ...keyOf(row, rowKey) });
  }
  after.forEach((row, index) => {
    const held = stays.has(index) ? was.get(row.id) : undefined;
    if (held === undefined) {
      patches.push({ op: 'insert', id: row.id, row, lsn, index, ...keyOf(row, rowKey) });
      return;
    }
    const columns = changedColumns(held.row, row);
    if (Object.keys(columns).length === 0 && !touched.has(row.id)) return;
    const named = namePatch(row, index, options);
    patches.push({ ...named, row: { ...named.row, ...columns } });
  });
  return patches;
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

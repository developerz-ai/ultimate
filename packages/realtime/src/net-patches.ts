// What the patches of several changes come to for a page that folds them at once, on its way back.
// Each one's place was a place among the rows of its own moment, and a page has only the first rows
// and the last: so every row is told once, as it ended, at its place among the last.

import { hasColumn, type JsonObject, type LiveRow, type RowPatch } from './json';
import { narrowRow } from './matcher-bridge';
import { recordOf, type WindowDiffOptions } from './window-diff';

/**
 * `patches` over a window that ended as `rows`, in the order one diff of the two would have
 * (`diffWindows`): what left first, then what came or changed by ascending place. A row that left and
 * came back is both, and a row is one record whatever its `id`, as in that diff. The writes behind a row are each still named, by an `update` that says no more;
 * of one that is gone, the last.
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

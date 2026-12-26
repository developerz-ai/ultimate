// One job: fold a patch list onto a result set. Pure and outside `LiveClient` because it is the only
// piece of the client with no socket, no signal and no state — which is what makes it the piece an
// app can reuse to apply the same patches to its own store.
//
// Order and values are folded separately: a live window keeps its ORDER here and its VALUES in the
// record store, so `applyPatches` is the array form of the same fold rather than a second one.

import type { JsonObject, LiveRow, RowPatch } from './json';

/**
 * Membership and order after a patch list, ids only. `index` places a row the set does not hold
 * yet; a row it already holds keeps its position, because a patch reorders nothing it did not say
 * to reorder.
 */
export function orderAfterPatches(
  ids: readonly string[],
  patches: readonly RowPatch[],
): readonly string[] {
  let next = ids;
  for (const patch of patches) {
    if (patch.op === 'delete') {
      next = next.filter((id) => id !== patch.id);
      continue;
    }
    if (patch.row === null) continue;
    if (next.includes(patch.id)) continue;
    if (patch.index !== undefined) {
      const copy = [...next];
      copy.splice(patch.index, 0, patch.id);
      next = copy;
      continue;
    }
    next = [...next, patch.id];
  }
  return next;
}

/** `patches`, each under the record it is about: the server names that where it is not the `id`. */
export const byRecord = (patches: readonly RowPatch[]): readonly RowPatch[] =>
  patches.map((patch) => (patch.key === undefined ? patch : { ...patch, id: patch.key }));

/**
 * Minimal in-place patch application: the shape a Solid store update maps onto directly.
 *
 * `rowKey` is a row's record key, as the server spells it in `RowPatch.key`. Say it for a query whose
 * rows may share an `id`, as under a key of two columns: without it a row is its `id`.
 */
export function applyPatches(
  rows: readonly LiveRow[],
  patches: readonly RowPatch[],
  rowKey?: (row: LiveRow) => string,
): readonly LiveRow[] {
  const keyOf = rowKey ?? ((row: LiveRow): string => row.id);
  const keyed = rowKey === undefined ? patches : byRecord(patches);
  const values = new Map<string, LiveRow>(rows.map((row) => [keyOf(row), row]));
  patches.forEach((patch, at) => {
    const record = keyed[at]?.id ?? patch.id;
    // Gone with its values: one that comes back in the same list is sent whole, and is only that.
    if (patch.op === 'delete') values.delete(record);
    if (patch.op === 'delete' || patch.row === null) return;
    values.set(record, mergeRow(values.get(record), patch.id, patch.row));
  });
  const out: LiveRow[] = [];
  for (const record of orderAfterPatches(rows.map(keyOf), keyed)) {
    const row = values.get(record);
    if (row !== undefined) out.push(row);
  }
  return out;
}

/** The one merge rule: changed columns over the current value, and `id` is never overwritten. */
function mergeRow(current: LiveRow | undefined, id: string, columns: JsonObject): LiveRow {
  const next: JsonObject = { ...(current ?? {}), ...columns };
  return { ...next, id };
}

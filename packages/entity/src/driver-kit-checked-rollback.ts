// Single responsibility: write the rows a per-row write moved BACK after a refusal part way, on a
// custom store — `updateMany`'s, and a multi-row `increment(n)`'s. A row is restored only while it
// still holds what this batch wrote — compare-and-set with `updateChecked`, else a filter on the
// written values — so a newer write is never clobbered, and the batch is refused as torn (#1379).

import { renderThrowable } from '@ultimat3/core';
import { driverError, SQLSTATE } from '@ultimat3/db';
import { valueAt } from './cursor';
import { MAX_CHECKED_RETRIES } from './driver-kit-checked-update';
import type { DriverScope } from './driver-scope';
import { namedColumns, readPlan } from './plan';
import type { RepoOptions, Tx } from './repo';
import { rowKey } from './row-key';

/** One row the batch wrote: as read before, as written, and the patch that moved it. */
export interface MovedRow<Row> {
  readonly stored: Row;
  readonly result: Row;
  readonly patch: object;
}

export interface Rollback {
  readonly op: string;
  /** Every column of the key a row is addressed by — a composite primary key names them all. */
  readonly keys: readonly string[];
  readonly options: RepoOptions | undefined;
  readonly tx: Tx | undefined;
}

/** Why a written row was kept rather than written back. */
const KEPT_BECAUSE =
  'were changed by another writer before they could be written back — kept as that writer left them';

/** A batch whose rollback met a newer write: left as the newer writer made it, and refused. */
export const tornBatch = (op: string, table: string, kept: readonly string[], cause: unknown) =>
  driverError(`update ${table}`, {
    code: SQLSTATE.serializationFailure,
    message: `${op} refused part way (${renderThrowable(cause)}), and ${String(kept.length)} row(s) it had written ${KEPT_BECAUSE} (${kept.join(', ')}); re-read them and re-run the batch`,
  });

/**
 * Writes each moved row back, newest first. Answers the keys left as another writer made them —
 * empty when every row was restored.
 */
export const restoreMoved = async <Row>(
  scope: DriverScope<Row>,
  moved: readonly MovedRow<Row>[],
  rollback: Rollback,
): Promise<readonly string[]> => {
  const { entity, raw } = scope;
  const { op, keys, options, tx } = rollback;
  const kept: string[] = [];
  for (const { stored, result, patch } of [...moved].reverse()) {
    // By every key column, as the forward write addressed it: one column of a composite key
    // matches its siblings too.
    const at = keys.map((column) => ({
      column,
      op: 'eq' as const,
      value: valueAt(result, column),
    }));
    const where = scope.storePlan(
      op,
      readPlan(entity, { ...options, where: at, limit: 1 }, op),
      true,
    );
    // Only what this row's patch named: a property it never touched is another writer's to keep.
    const named = [...namedColumns(patch).map(([property]) => property), ...keys];
    const values = Object.fromEntries(
      named.map((property) => [property, valueAt(stored, property)]),
    );
    const { updateChecked } = raw;
    if (updateChecked === undefined) {
      // A count-only store compares in its filter: the row is written back only while every
      // property still holds what the batch wrote, so another writer's increment is never undone.
      const unchanged = named.map((column) => {
        const value = valueAt(result, column);
        return value === null
          ? { column, op: 'is-null' as const }
          : { column, op: 'eq' as const, value };
      });
      const plan = { ...where, where: [...where.where, ...unchanged] };
      if ((await raw.update({ plan, tx }, values)) === 0) kept.push(rowKey(entity, result));
      continue;
    }
    let restored = false;
    for (let attempt = 0; attempt <= MAX_CHECKED_RETRIES && !restored; attempt += 1) {
      const read = await raw.select({ plan: where, after: undefined, limit: 1, tx });
      const [now] = scope.checked(op, where, read);
      const ours =
        now !== undefined &&
        named.every((property) =>
          Bun.deepEquals(valueAt(now, property), valueAt(result, property)),
        );
      if (!ours) break;
      restored = await updateChecked.call(raw, { plan: where, tx }, read, values);
    }
    if (!restored) kept.push(rowKey(entity, result));
  }
  return kept;
};

// Single responsibility: a `defineDriver` write whose values are per row (a version's `v + 1`, an
// `increment(n)`'s `c + n`), one store call per row, conditioned on the version, or on an unversioned
// row WHOLE through `updateChecked`. `update(id)`/`updateMany` compare-and-set on the version; a
// filtered write names none and, like Postgres's `set v = v + 1`, never answers stale.

import { driverError, SQLSTATE } from '@ultimat3/db';
import { valueAt } from './cursor';
import type { DriverAdvance } from './driver-kit-types';
import type { DriverScope } from './driver-scope';
import { mergedRow } from './memory-update';
import { isIncrement } from './patch-increment';
import { namedColumns } from './plan';
import type { Tx } from './repo';
import { rowKey } from './row-key';
import { assertRowTenant, type QueryPlan } from './tenancy';
import { versionOf } from './version-lock';
import { entityStale } from './version-lock-errors';

/**
 * How many times a filtered write re-reads one row a concurrent writer keeps moving. Each miss is
 * another writer's progress; the bound only stops a store whose conditioned update never matches.
 */
export const MAX_VERSION_RETRIES = 16;

export interface VersionedWrite<Row> {
  readonly op: string;
  readonly plan: QueryPlan;
  readonly patch: object;
  /**
   * The properties each row's write is conditioned on, as read: the version (`versionOf(entity)`)
   * when one is declared, else the columns the patch increments — and, over a store offering
   * `updateChecked`, every stored value of the row, since a rule may read a column the patch leaves.
   */
  readonly lock: readonly string[];
  /** The rows the plan matched, as read, each with the row the patch made of it. */
  readonly found: readonly Row[];
  readonly results: readonly Row[];
  readonly advance: DriverAdvance | undefined;
  readonly narrowed: Readonly<Record<string, unknown>>;
  readonly tx: Tx | undefined;
  /** Same-tenant references of a re-merged row, judged as the batch was. */
  readonly references: (rows: readonly Row[]) => Promise<void>;
  /**
   * Told each row this write wrote — the row as read, and what the patch made of it: a row gone or
   * out of the filter by then is skipped.
   */
  readonly wrote?: ((row: Row, result: Row) => void) | undefined;
}

/** Every conditioned write of one row missed: retryable, coded as Postgres codes a lost race. */
const lostEveryRace = (table: string, attempts: number) =>
  driverError(`update ${table}`, {
    code: SQLSTATE.serializationFailure,
    message: `a row this update increments moved before every one of ${attempts} conditioned writes — re-run the call`,
  });

/**
 * Writes every row conditioned on the version it was READ at. A miss is `X_ENTITY_STALE` when the
 * patch named the version; otherwise the row is re-read under the same plan — gone or out of the
 * filter is skipped, as Postgres re-checks the WHERE on the newer row — re-merged, re-judged and
 * written again at ITS version, so neither increment is lost. Answers how many rows were written.
 */
export const versionedWrites = async <Row>(
  scope: DriverScope<Row>,
  write: VersionedWrite<Row>,
): Promise<number> => {
  const { entity, raw } = scope;
  const { op, plan, patch, lock, advance, narrowed, tx } = write;
  const version = versionOf(entity) !== null;
  // Stale only when the patch NAMED a compared value it read — the version. An increment names its
  // column too, but as a step: a moved counter is another writer's progress, re-read and re-added.
  const checks = namedColumns(patch).some(
    ([key, value]) => lock.includes(key) && !isIncrement(value),
  );
  const keyed = (row: Row, withVersion: boolean): QueryPlan => ({
    ...plan,
    where: [
      ...plan.where,
      ...entity.$primaryKey.map((key) => ({
        column: key,
        op: 'eq' as const,
        value: valueAt(row, key),
      })),
      ...(withVersion
        ? lock.map((column) => ({ column, op: 'eq' as const, value: valueAt(row, column) }))
        : []),
    ],
  });
  // The narrowed values the merge produced, so the store holds what was judged; the version is
  // one past the read row's, and a searchable version the patch's instant the store advances.
  const valuesOf = (result: Row): Record<string, unknown> => {
    const merged = result as Readonly<Record<string, unknown>>;
    const values = Object.fromEntries(namedColumns(patch).map(([key]) => [key, merged[key]]));
    for (const column of lock) values[column] = merged[column];
    if (advance !== undefined) values[advance.property] = narrowed[advance.property];
    return values;
  };
  const stale = (row: Row) =>
    entityStale(
      entity.$name,
      lock[0] ?? '',
      rowKey(entity, row),
      valueAt(row, lock[0] ?? ''),
      undefined,
    );
  // Unversioned, the counter alone says nothing of a column a rule reads beside it, nor of the row
  // `updateWhereReturning` answers: a store that can compare the whole row is asked to.
  const { updateChecked } = raw;
  const conditioned = async (read: Row, result: Row): Promise<number> => {
    if (version || updateChecked === undefined) {
      return raw.update({ plan: keyed(read, true), tx }, valuesOf(result), advance);
    }
    const filter = { plan: keyed(read, false), tx };
    return (await updateChecked.call(raw, filter, [read], valuesOf(result), advance)) ? 1 : 0;
  };
  let written = 0;
  for (const [at, first] of write.found.entries()) {
    let read = first;
    let result = write.results[at] as Row;
    for (let attempt = 0; ; attempt += 1) {
      const count = await conditioned(read, result);
      if (count > 0) {
        written += count;
        write.wrote?.(read, result);
        break;
      }
      if (checks || (attempt >= MAX_VERSION_RETRIES && version)) throw stale(read);
      // Only increments compared: every miss was another writer's landed step, so running out is
      // a lost race, retryable as Postgres codes one — never "stale", which names a read version.
      if (attempt >= MAX_VERSION_RETRIES) throw lostEveryRace(entity.$table, attempt + 1);
      const again = keyed(read, false);
      const [fresh] = scope.checked(
        op,
        again,
        await raw.select({ plan: again, after: undefined, limit: 1, tx }),
      );
      if (fresh === undefined) break;
      read = fresh;
      result = mergedRow(entity, fresh, patch);
      assertRowTenant(entity.$name, entity.$tenantColumn, op, result);
      entity.$assert(result);
      await write.references([result]);
    }
  }
  return written;
};

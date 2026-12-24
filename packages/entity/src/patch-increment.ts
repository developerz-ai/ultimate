// Single responsibility: the atomic counter patch — `increment(n)`, the one patch value that is not
// the column's own value but "the stored value plus n", decided by the store inside the write, so
// two concurrent writers both land. Postgres says it `"c" = "c" + $n` (`pg-write-sql.ts`); a store
// merging in code resolves it against the row it holds (`memory-update.ts`).

import { got } from './column-values';
import { INT4_MAX, INT4_MIN } from './columns-scalar';
import { EntityError } from './errors';
import { refuseColumn } from './refuse';
import type { ColumnMeta, RowPatch } from './types';

/** Type-only: the brand that keeps `{ by: 1 }` from a JSON body from ever reading as an increment. */
declare const incrementBrand: unique symbol;

/** What `increment(n)` returns. Minted only there: a look-alike object is a value, and refused. */
export interface Increment {
  readonly by: number;
  readonly [incrementBrand]: true;
}

/**
 * A write's patch: `RowPatch`, plus `increment(n)` on a column whose row type is exactly `number` —
 * a NOT NULL `integer()`. A nullable one is excluded because `NULL + n` is `NULL`, a counter that
 * silently never counts. Taken by `update(id, patch)`, `updateWhere`, `updateWhereReturning` and a
 * chain's `updateAll`; never by a filter, an insert, an upsert or `updateMany` (each a type error).
 * The row type cannot tell a key or the tenant from a counter: an integer primary key or tenant
 * column type-checks here and is refused at runtime, before any statement (`assertIncrementable`).
 */
export type RowUpdate<Row> = {
  readonly [K in keyof Row]?: RowPatch<Row>[K] | ([Row[K]] extends [number] ? Increment : never);
};

/** Identity, not shape: only an object this module minted is an increment. */
const minted = new WeakSet<object>();

/**
 * `{ failures: increment(1) }`: add `by` to the stored value in the same statement that writes it.
 * A negative step counts down. `by` is a whole number in the int4 range, as the column is.
 */
export const increment = (by: number): Increment => {
  if (!Number.isSafeInteger(by) || by < INT4_MIN || by > INT4_MAX) {
    refuseColumn(
      'increment',
      `expected a whole step in the int4 range (${INT4_MIN}..${INT4_MAX}), ${got(by)}`,
      'increment(1)   // a whole step: Math.trunc(n) for a float, -1 counts down',
    );
  }
  const value = Object.freeze({ by });
  minted.add(value);
  return value as unknown as Increment;
};

export const isIncrement = (value: unknown): value is Increment =>
  typeof value === 'object' && value !== null && minted.has(value);

/** The properties a patch increments, in patch order. Empty for a patch of plain values. */
export const incrementedColumns = (patch: unknown): readonly string[] =>
  typeof patch === 'object' && patch !== null
    ? Object.entries(patch)
        .filter(([, value]) => isIncrement(value))
        .map(([property]) => property)
    : [];

/**
 * A column an increment may move: a NOT NULL `integer()` that is neither a key nor the tenant.
 * Asked by `$parsePatch`, so every driver refuses alike before a statement exists.
 */
export const assertIncrementable = (name: string, property: string, meta: ColumnMeta): void => {
  if (meta.primaryKey || meta.tenant) {
    throw new EntityError({
      code: 'X_INVARIANT_VIOLATED',
      cause: `${name}.${property}: increment() would move a ${meta.primaryKey ? 'primary key' : 'tenant'} column, which says where the row lives`,
      fix: `db.${name}.where(filter).updateAll({ ${property}: <the new value> })   # increment() moves a NOT NULL integer() counter, never a key or the tenant`,
    });
  }
  if (meta.kind !== 'integer') {
    throw new EntityError({
      code: 'X_INVARIANT_VIOLATED',
      cause: `${name}.${property}: increment() moves only an integer() column, and ${property} is ${meta.kind}`,
      fix: `db.${name}.where(filter).updateAll({ ${property}: <the new value> })   # set the value itself; increment() is for an integer() counter`,
    });
  }
  if (!meta.notNull) {
    throw new EntityError({
      code: 'X_INVARIANT_VIOLATED',
      cause: `${name}.${property}: increment() on a nullable column would leave NULL as NULL — a counter that never counts`,
      fix: `${property}: integer().default(0)   # in the entity's columns, then: x db gen "count ${property} from zero"`,
    });
  }
};

/**
 * `updateMany` sends one VALUES list of plain values, joined per row: no increment can ride in it.
 * Refused before any driver sees the batch; the per-row spelling is the filtered write.
 */
export const assertNoIncrement = (name: string, op: string, patch: unknown): void => {
  const [property] = incrementedColumns(patch);
  if (property === undefined) return;
  throw new EntityError({
    code: 'X_INVARIANT_VIOLATED',
    cause: `${name}.${op}() carries increment() on ${property}, and ${op}() writes plain values only`,
    fix: `db.${name}.where({ id }).updateAll({ ${property}: increment(1) })   # one atomic write per row; or compute the value and pass it to ${op}()`,
  });
};

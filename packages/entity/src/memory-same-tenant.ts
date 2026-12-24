// Single responsibility: the memory driver's half of a same-tenant key. A target found under another
// tenant is refused with the code Postgres answers the composite key with. A target not found stays
// accepted: this driver never asks whether a parent exists, and starting would break every parent-less
// fixture. Postgres answers absent and foreign identically, so nothing here can tell them apart.

import { driverError, sameTenantKeyName } from '@ultimat3/db';
import { keyOf } from './batch-read';
import { kindOf, valueAt } from './cursor';
import { describeReferences } from './describe';
import type { EntityCore } from './entity';
import type { ReferenceDescription } from './registry';

/** One repository's rows as a neighbour may look at them: unscoped, because a guard is reading. */
export interface MemoryTable {
  readonly entity: EntityCore;
  /** The stored row whose `property` holds `value`: the first that `prefer` takes, else the first. */
  find(property: string, value: unknown, prefer?: (row: unknown) => boolean): unknown;
  /**
   * A trigger's write, below every seam as the statement inside a Postgres trigger is: store `row`
   * as given, or replace the stored `before` with `after`. `memory-lifecycle.ts` is the one caller.
   */
  readonly raw?: {
    store(row: unknown, undo: (fn: () => void) => void): void;
    replace(before: unknown, after: unknown, undo: (fn: () => void) => void): void;
  };
}

/** One per driver, keyed by entity name: what a reference names (`Binding.table`). */
export type MemoryTables = Map<string, MemoryTable>;

/** The first of `rows` whose `property` holds `value` and that `prefer` takes, else the first. */
const holderIn = <Row>(
  rows: Iterable<Row>,
  entity: EntityCore<Row>,
  property: string,
  value: unknown,
  prefer: (row: unknown) => boolean,
): Row | undefined => {
  const kind = kindOf(entity, property) ?? '';
  const wanted = keyOf(kind, value);
  let other: Row | undefined;
  for (const row of rows) {
    if (keyOf(kind, valueAt(row, property)) !== wanted) continue;
    if (prefer(row)) return row;
    other ??= row;
  }
  return other;
};

/**
 * `entity`'s rows as its neighbours see them: found by the primary key when that is what is asked,
 * which is nearly every reference, else by a scan; written raw by a trigger.
 */
export const memoryTable = <Row>(
  entity: EntityCore<Row>,
  rows: Map<string, Row>,
  storeKey: (row: unknown) => string,
): MemoryTable => ({
  entity: entity as EntityCore,
  find: (property, value, prefer = () => true) => {
    const soleColumn = entity.$primaryKey.length === 1 ? entity.$primaryKey[0] : undefined;
    if (soleColumn === property) return rows.get(keyOf(kindOf(entity, property) ?? '', value));
    return holderIn(rows.values(), entity, property, value, prefer);
  },
  raw: {
    store: (row, undo) => {
      const key = storeKey(row);
      rows.set(key, row as Row);
      undo(() => rows.delete(key));
    },
    replace: (before, after, undo) => {
      const key = storeKey(before);
      rows.set(key, after as Row);
      undo(() => rows.set(key, before as Row));
    },
  },
});

/** Spelled the way Postgres would, so a uuid written in capitals is still the same row. */
const sameCell = (kind: string | undefined, left: unknown, right: unknown): boolean =>
  keyOf(kind ?? '', left) === keyOf(kind ?? '', right);

/** Whether a row, when there is one, is `whose`: the tenant half of the pair a key is. */
const belongsTo =
  (target: EntityCore, whose: unknown) =>
  (row: unknown): boolean => {
    const column = target.$tenantColumn;
    if (row === undefined || column === null) return false;
    return sameCell(kindOf(target, column), valueAt(row, column), whose);
  };

/** `MemoryTable.find`'s question, of the rows a statement writes beside the one that asks. */
const targetBeside = (
  entity: EntityCore,
  edge: ReferenceDescription,
  value: unknown,
  batch: readonly unknown[],
  mine: (row: unknown) => boolean,
): unknown =>
  edge.targetEntity === entity.$name
    ? holderIn(batch, entity, edge.targetProperty, value, mine)
    : undefined;

/** Whether `batch` holds the row's own target, so that what is stored elsewhere changes nothing. */
export const writtenBeside = (
  entity: EntityCore,
  edge: ReferenceDescription,
  row: unknown,
  batch: readonly unknown[],
): boolean => {
  const mine = belongsTo(entity, valueAt(row, entity.$tenantColumn ?? ''));
  return mine(targetBeside(entity, edge, valueAt(row, edge.property), batch, mine));
};

/** `23503` over the composite key, as Postgres names it. */
export const sameTenantViolation = (entity: EntityCore, edge: ReferenceDescription): Error => {
  const constraint = sameTenantKeyName(entity.$table, edge.column);
  return driverError(`memory write into ${entity.$table}`, {
    code: '23503',
    constraint,
    message: `insert or update on table "${entity.$table}" violates foreign key constraint "${constraint}"`,
  });
};

/**
 * The judge for one entity. The references are read on the first write and kept: a thunk cannot be
 * answered at declaration, and a write is the one moment both schema modules have evaluated.
 */
export const sameTenantJudge = <Row>(
  entity: EntityCore<Row>,
  tables: MemoryTables,
): ((row: Row, batch?: readonly Row[]) => void) => {
  let edges: readonly ReferenceDescription[] | undefined;
  const own = entity as EntityCore;
  return (row, batch = []) => {
    const tenant = entity.$tenantColumn;
    if (tenant === null) return;
    edges ??= describeReferences(entity.$name, Object.entries(entity.$columns)).filter(
      (edge) => edge.sameTenant !== null,
    );
    const rowTenant = valueAt(row, tenant);
    if (rowTenant === null || rowTenant === undefined) return;
    for (const edge of edges) {
      const value = valueAt(row, edge.property);
      if (value === null || value === undefined) continue;
      const table = tables.get(edge.targetEntity);
      if (table === undefined) continue;
      if (table.entity.$tenantColumn === null) continue;
      // This tenant's before anybody's: two may hold one value, a slug unique per org, and the key
      // is the pair. Anybody's is what tells a target elsewhere from one that is not there.
      const mine = belongsTo(table.entity, rowTenant);
      const stored = table.find(edge.targetProperty, value, mine);
      if (mine(stored)) continue;
      const beside = targetBeside(own, edge, value, batch, mine);
      if (mine(beside) || (stored === undefined && beside === undefined)) continue;
      throw sameTenantViolation(own, edge);
    }
  };
};

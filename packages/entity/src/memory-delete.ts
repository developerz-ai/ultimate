// Single responsibility: a row leaving a memory table for good — by a DELETE or by a key's cascade —
// undone with the transaction it left in, its triggers run, and the keys into it answered.

import type { EntityCore } from './entity';
import { undoingBatch } from './memory-batch';
import { applyForeignKeys, registerReferencingRows } from './memory-foreign-keys';
import { memoryJournal, undoRow } from './memory-journal';
import type { MemoryTables } from './memory-same-tenant';
import type { Tx } from './repo';

export interface DeletableRows<Row> {
  readonly entity: EntityCore<Row>;
  readonly tables: MemoryTables;
  readonly rows: Map<string, Row>;
  storeKey(row: unknown): string;
  /** The trigger half: history and counters (`memory-lifecycle.ts`). */
  changed(before: unknown, after: unknown, tx: Tx | undefined, inTransaction?: boolean): void;
}

/** One DELETE statement over `rows`: every doomed row, then what each foreign key into them does. */
export const memoryDeletes = <Row>({
  entity,
  tables,
  rows,
  storeKey,
  changed,
}: DeletableRows<Row>): ((doomed: readonly Row[], given: Tx | undefined) => void) => {
  const remove = (row: unknown, tx: Tx, inTransaction: boolean): void => {
    const key = storeKey(row);
    undoRow(tx, () => rows.set(key, row as Row));
    rows.delete(key);
    changed(row, undefined, tx, inTransaction);
  };
  registerReferencingRows(tables, {
    entity: entity as EntityCore,
    values: () => rows.values(),
    remove,
    replace: (before, after, tx, inTransaction) => {
      const key = storeKey(before);
      undoRow(tx, () => rows.set(key, before as Row));
      rows.set(key, after as Row);
      changed(before, after, tx, inTransaction);
    },
  });
  return (doomed, given) => {
    // Asked before the statement's own undo scope exists: with no transaction around it, the
    // history rows name no actor, as the trigger's do.
    const inTransaction = (given ?? memoryJournal()) !== undefined;
    undoingBatch(given, (tx) => {
      for (const row of doomed) remove(row, tx, inTransaction);
      applyForeignKeys(entity as EntityCore, tables, doomed, tx, inTransaction);
    });
  };
};

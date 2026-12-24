// DataTable's keyed rows: one cell per `rowKey`, so a live update leaves an unchanged row's DOM —
// its focus, its open "more" disclosure — exactly where it was. Pure over an injected runtime, so
// the rule is proven under real Solid without a renderer; `solid-js` stays a type-only import.

import { renderCauseValue } from '@ultimat3/core/page';
import { UI_ERROR_CODES, UiError } from '../errors';
import type { Accessor, SolidRuntime } from '../theme/solid-adapter';

/**
 * The slice of Solid the rule needs. `createRoot` under a scope the BODY made is the
 * load-bearing pair: a row built inside the body's computation is owned by it, and Solid disposes
 * what a computation owns each time it re-runs — so a kept node would keep its markup and lose every binding inside
 * it on the next tick. Solid 2 links even a root to the owner it is made in, hence `runWithOwner`.
 */
export type KeyedRowsRuntime = Pick<
  SolidRuntime,
  'createSignal' | 'createRoot' | 'onCleanup' | 'getOwner' | 'runWithOwner'
>;

interface Cell<Row, Node> {
  /** The object last seen under this key, held plainly: comparing it must not subscribe the body. */
  row: Row;
  readonly set: (next: Row) => void;
  readonly node: Node;
  readonly dispose: () => void;
}

/** Two rows under one key cannot both keep a node. */
function duplicateKeyError(key: string): UiError {
  return new UiError({
    code: UI_ERROR_CODES.invalidValue,
    cause: `<DataTable> rowKey answered ${renderCauseValue(key)} for two rows, so one node would have to be both — rowKey must be unique per row`,
    fix: 'rowKey: (row) => row.id   # on <DataTable>: the row primary key, unique within rows',
  });
}

/**
 * Call once, in the component body: the returned map is what the body runs on every update. The
 * same object under a key returns the same node and runs nothing; a new object under a kept key
 * returns the same node and sets its signal, so only the cells reading it redraw; a vanished key
 * disposes its row. Disposing the owner disposes every row.
 */
export function keyedRows<Row, Node>(
  runtime: KeyedRowsRuntime,
  keyOf: (row: Row) => string,
  build: (row: Accessor<Row>, key: string) => Node,
): (rows: readonly Row[]) => Node[] {
  const cells = new Map<string, Cell<Row, Node>>();
  // A scope of the rows' own, made here and linked to the body: rows are built under it from the
  // computation that maps them. Under the body's owner itself they would land on an ANCESTOR of
  // that computation, which Solid 2 reports (`RUN_WITH_ANCESTOR_OWNER`) — such children shift
  // their place among the body's, and with it the ids hydration matches.
  const owner = runtime.createRoot(() => runtime.getOwner());
  runtime.onCleanup(() => {
    for (const cell of cells.values()) cell.dispose();
    cells.clear();
  });

  const cellFor = (row: Row, key: string): Cell<Row, Node> => {
    const kept = cells.get(key);
    if (kept !== undefined) {
      if (kept.row !== row) {
        kept.row = row;
        kept.set(row);
      }
      return kept;
    }
    const made = runtime.runWithOwner(owner, () =>
      runtime.createRoot((dispose) => {
        // A row is data, never a function: Solid 2 would read a function as a compute or
        // updater. `ownedWrite`: the map that sets it runs inside the body's computation.
        const [current, write] = runtime.createSignal(
          { row },
          {
            ownedWrite: true,
          },
        );
        try {
          return {
            row,
            set: (next: Row) => write({ row: next }),
            node: build(() => current().row, key),
            dispose,
          };
        } catch (error) {
          // Never cached, so never disposed by a later run: what the build made so far goes now.
          dispose();
          throw error;
        }
      }),
    );
    cells.set(key, made);
    return made;
  };

  return (rows) => {
    const seen = new Set<string>();
    const nodes = rows.map((row) => {
      const key = keyOf(row);
      if (seen.has(key)) throw duplicateKeyError(key);
      seen.add(key);
      return cellFor(row, key).node;
    });
    for (const [key, cell] of cells) {
      if (!seen.has(key)) {
        cell.dispose();
        cells.delete(key);
      }
    }
    return nodes;
  };
}

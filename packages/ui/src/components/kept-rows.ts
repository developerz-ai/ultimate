// One node per key, for as long as the key is listed: a live update leaves an unchanged row's DOM —
// its focus, its open "more" disclosure — exactly where it was. Pure over an injected runtime, so
// the rule is proven under real Solid without a renderer; `solid-js` stays a type-only import. The
// error for two rows under one key is the caller's: a `Radio` has none, and no module for it.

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

/**
 * Call once, in the component body: the returned map is what the body runs on every update. The
 * same object under a key returns the same node and runs nothing; a new object under a kept key
 * returns the same node and sets its signal, so only the cells reading it redraw; a vanished key
 * disposes its row. Disposing the owner disposes every row. Two rows under one key are refused with
 * `refuse`; without it the second is the key's second, and neither is the other's node.
 */
export function keptRows<Row, Node>(
  runtime: KeyedRowsRuntime,
  keyOf: (row: Row) => string,
  build: (row: Accessor<Row>, key: string) => Node,
  refuse?: (key: string) => Error,
): (rows: readonly Row[]) => Node[] {
  /** A key's cells, one for each row under it, in the order the rows stand in. */
  const cells = new Map<string, Cell<Row, Node>[]>();
  // A scope of the rows' own, made here and linked to the body: rows are built under it from the
  // computation that maps them. Under the body's owner itself they would land on an ANCESTOR of
  // that computation, which Solid 2 reports (`RUN_WITH_ANCESTOR_OWNER`) — such children shift
  // their place among the body's, and with it the ids hydration matches.
  const owner = runtime.createRoot(() => runtime.getOwner());
  runtime.onCleanup(() => {
    for (const cell of [...cells.values()].flat()) cell.dispose();
    cells.clear();
  });

  const cellFor = (row: Row, key: string, nth: number): Cell<Row, Node> => {
    const twins = cells.get(key) ?? [];
    const kept = twins[nth];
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
    twins[nth] = made;
    cells.set(key, twins);
    return made;
  };

  return (rows) => {
    // Before any row is drawn: a refused list changes nothing of the one on the page.
    if (refuse !== undefined) {
      const once = new Set<string>();
      for (const row of rows) {
        const key = keyOf(row);
        if (once.has(key)) throw refuse(key);
        once.add(key);
      }
    }
    const seen = new Map<string, number>();
    const nodes = rows.map((row) => {
      const key = keyOf(row);
      const nth = seen.get(key) ?? 0;
      seen.set(key, nth + 1);
      return cellFor(row, key, nth).node;
    });
    for (const [key, twins] of cells) {
      const listed = seen.get(key) ?? 0;
      for (const cell of twins.splice(listed)) cell.dispose();
      if (listed === 0) cells.delete(key);
    }
    return nodes;
  };
}

/**
 * `keptRows` for a component that draws with no runtime registered too, its markup being the
 * platform's (`Radio`, `Accordion`): there each list is drawn once, and nothing is kept.
 */
export const rowsOf = <Row, Node>(
  runtime: KeyedRowsRuntime | null,
  keyOf: (row: Row) => string,
  build: (row: Accessor<Row>, key: string) => Node,
): ((rows: readonly Row[]) => Node[]) =>
  runtime === null
    ? (rows) => rows.map((row) => build(() => row, keyOf(row)))
    : keptRows(runtime, keyOf, build);

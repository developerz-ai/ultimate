// Single responsibility: one migration's sidecar laid over what the chain holds once its `up` ran. The
// sidecar of a branch that has not seen another adds what the chain neither has nor took away: what is
// held is held as it is, and a name that was dropped or renamed comes back from no old copy.

import type {
  CheckDescription,
  ColumnDescription,
  SchemaDescription,
  TableDescription,
} from './introspect';
import type { ForkNameKind, ForkObjectKind } from './migration-fork';
import { dropColumn } from './migration-fork-fold';
import { type Fold, indexDroppedBy, key } from './migration-fork-state';

type Named = { readonly name: string };

/** The schema a sidecar describes: a view in it records none of its own. */
const schemaOf = (snapshot: SchemaDescription): string => snapshot.tables[0]?.schema ?? 'public';

export const byName = <T extends { readonly name: string }>(a: T, b: T): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/** `first`, plus what only `more` has, in name order. */
function union<T extends Named>(first: readonly T[], more: readonly T[]): readonly T[] {
  const names = new Set(first.map((item) => item.name));
  const extra = more.filter((item) => !names.has(item.name));
  return extra.length === 0 ? first : [...first, ...extra].sort(byName);
}

/** A CHECK's predicate, its whitespace aside: a respelling is not a redefinition. */
export const predicateOf = (check: CheckDescription): string =>
  check.expression.replace(/\s+/g, ' ').trim();

/** Dense and alphabetical, what `snapshotOf` writes, whenever the merge changed the set. */
function mergedColumns(
  held: readonly ColumnDescription[],
  next: readonly ColumnDescription[],
): readonly ColumnDescription[] {
  const columns = union(next, held);
  return columns === next
    ? next
    : columns.map((column, index) => ({ ...column, position: index + 1 }));
}

/** An index an earlier migration dropped and no `create` since rebuilt: this sidecar predates it. */
const droppedBefore = (fold: Fold, schema: string, name: string, id: string): boolean => {
  const by = indexDroppedBy(fold, schema, name);
  return by !== undefined && by !== id;
};

type PartKind = Extract<ForkNameKind, 'table' | 'column' | 'constraint'>;
/** Whether the sidecar has a name of what the chain dropped or renamed before. */
type IsOld = (kind: PartKind, table: string, name: string) => boolean;

/** The names of one kind that `tables` have: of all, or of one table. */
function namesOf(
  tables: readonly TableDescription[],
  kind: PartKind,
  table: string,
): readonly string[] {
  if (kind === 'table') return tables.map((each) => each.name);
  const own = tables.find((each) => each.name === table);
  const items =
    kind === 'column' ? own?.columns : [...(own?.checks ?? []), ...(own?.foreignKeys ?? [])];
  return (items ?? []).map((item) => item.name);
}

/**
 * A name is old while nothing else has it. Where something has, the sidecar has the old one if it
 * lacks what that is called now, and the chain does not. The constraint a migration drops itself may be
 * in its own sidecar, as an index may: a later step makes it again.
 */
function oldNames(fold: Fold, snapshot: SchemaDescription, id: string): IsOld {
  return (kind, table, name) => {
    const by = fold.gone.get(key(kind, table, name));
    if (by !== undefined) return kind !== 'constraint' || by !== id;
    const became = fold.became.get(key(kind, table, name));
    return (
      became !== undefined &&
      namesOf([...fold.tables.values()], kind, table).includes(became) &&
      !namesOf(snapshot.tables, kind, table).includes(became)
    );
  };
}

function overlayTable(
  fold: Fold,
  next: TableDescription,
  id: string,
  isOld: IsOld,
): TableDescription {
  // With all that hung off it: the other branch's sidecar still records the CHECK, the index and the
  // key of a column this chain dropped or renamed, and the next diff would drop each a second time.
  const { checks: written = [], ...stated } = next.columns
    .filter((column) => isOld('column', next.name, column.name))
    .reduce((table, column) => dropColumn(table, column.name), next);
  const held = fold.tables.get(next.name);
  const isOwn = ({ name }: Named): boolean => !isOld('constraint', next.name, name);
  const checks = union(held?.checks ?? [], written.filter(isOwn));
  const foreignKeys = stated.foreignKeys.filter(
    (foreign) =>
      isOwn(foreign) &&
      !isOld('table', foreign.referencedTable, foreign.referencedTable) &&
      !foreign.referencedColumns.some((column) => isOld('column', foreign.referencedTable, column)),
  );
  const indexes = stated.indexes.filter(
    (index) => !droppedBefore(fold, next.schema, index.name, id),
  );
  return {
    ...stated,
    primaryKey:
      held === undefined || held.primaryKey.length === 0 ? stated.primaryKey : held.primaryKey,
    columns: mergedColumns(held?.columns ?? [], stated.columns),
    indexes: union(held?.indexes ?? [], indexes),
    foreignKeys: union(held?.foreignKeys ?? [], foreignKeys),
    // Absent, never `[]`: what `snapshotOf` writes for a table with none.
    ...(checks.length === 0 ? {} : { checks }),
  };
}

export const partsOf = (table: TableDescription) =>
  [
    ['column', table.columns],
    ['index', table.indexes],
    ['foreign key', table.foreignKeys],
    ['check', table.checks ?? []],
  ] as const;

export function overlay(fold: Fold, snapshot: SchemaDescription, id: string): void {
  const isOld = oldNames(fold, snapshot, id);
  const recorded = (kind: ForkObjectKind, table: string, name: string): void => {
    const at = key(kind, table, name);
    if (!fold.recordedBy.has(at)) fold.recordedBy.set(at, id);
  };
  // What a migration dropped and still records it made again, in a statement that is not read.
  const isThere = (kind: 'constraint' | 'view', table: string, name: string): void => {
    const at = key(kind, table, name);
    if (fold.gone.get(at) === id) fold.gone.delete(at);
  };
  // Each judged by what the chain held before the first of them was laid over it.
  const tables = snapshot.tables
    .filter(({ name }) => !isOld('table', name, name))
    .map((next) => overlayTable(fold, next, id, isOld));
  for (const table of tables) {
    fold.tables.set(table.name, table);
    recorded('table', table.name, table.name);
    for (const [kind, items] of partsOf(table)) {
      for (const item of items) recorded(kind, table.name, item.name);
      if (kind !== 'check' && kind !== 'foreign key') continue;
      for (const item of items) isThere('constraint', table.name, item.name);
    }
  }
  fold.built.clear();
  for (const view of snapshot.views ?? []) {
    isThere('view', view.name, view.name);
    if (fold.views.has(view.name) || fold.gone.has(key('view', view.name, view.name))) continue;
    fold.views.set(view.name, view);
    fold.viewSchemas.set(view.name, schemaOf(snapshot));
    recorded('view', view.name, view.name);
  }
}

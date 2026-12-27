// Single responsibility: the running answer to "what has this chain built so far", one event of an
// `up` at a time: what it takes away, renames, or cannot run without. Its sidecar is laid over that
// after (`migration-fork-overlay.ts`), and `migration-fork.ts` reads the result.

import { namesColumn, withColumnRenamed } from './column-names';
import type { SchemaDescription, TableDescription } from './introspect';
import { createIndex, dropIndex, renameIndex } from './migration-fork-index';
import type { ForkEvent } from './migration-fork-sql';
import {
  columnAt,
  constraintAt,
  type Fold,
  indexKey,
  isTaken,
  key,
  mapTables,
  needs,
  relationAt,
} from './migration-fork-state';
import { indexDependsOn } from './retype-dependents';

const withoutNamed = <T extends { readonly name: string }>(
  items: readonly T[],
  name: string,
): readonly T[] => items.filter((item) => item.name !== name);

/** A name that no CHECK, key or index of it has may be the primary key's: what is said of that next is new. */
function dropConstraint(
  fold: Fold,
  { table, name }: Extract<ForkEvent, { op: 'drop-constraint' }>,
  id: string,
): void {
  const held = fold.tables.get(table);
  const at = constraintAt(held, name);
  const isKey = held?.indexes.some((index) => index.primary && index.name === name) === true;
  fold.gone.set(key('constraint', table, name), id);
  fold.redefinedBy.set(key('check', table, name), id);
  if (held === undefined) return;
  if (at?.kind === 'index') fold.gone.set(indexKey(held.schema, name), id);
  fold.tables.set(table, {
    ...held,
    ...(at?.kind === 'index' ? { indexes: withoutNamed(held.indexes, name) } : {}),
    ...(at === undefined || isKey ? { primaryKey: [] } : {}),
    foreignKeys: withoutNamed(held.foreignKeys, name),
    ...(held.checks === undefined ? {} : { checks: withoutNamed(held.checks, name) }),
  });
}

/** Postgres takes an index, key or check over a dropped column with it, and writes no statement. */
export function dropColumn(table: TableDescription, column: string): TableDescription {
  const { checks = [], ...rest } = table;
  const held = checks.filter((check) => !namesColumn(check.expression, column));
  return {
    ...rest,
    columns: withoutNamed(table.columns, column),
    primaryKey: table.primaryKey.includes(column) ? [] : table.primaryKey,
    indexes: table.indexes.filter((index) => !indexDependsOn(index, column)),
    foreignKeys: table.foreignKeys.filter((foreign) => !foreign.columns.includes(column)),
    // Absent, never `[]`: what `snapshotOf` writes for a table with none.
    ...(held.length === 0 ? {} : { checks: held }),
  };
}

function dropTable(fold: Fold, table: string, id: string): void {
  fold.tables.delete(table);
  for (const [held, index] of fold.built) if (index.table === table) fold.built.delete(held);
  fold.gone.set(key('table', table, table), id);
  dropKeysOnto(fold, table);
}

/** The keys onto a table that goes, or onto one column of it, go too: it would not go without them. */
function dropKeysOnto(fold: Fold, table: string, column?: string): void {
  mapTables(fold, (each) => ({
    ...each,
    foreignKeys: each.foreignKeys.filter(
      (foreign) =>
        foreign.referencedTable !== table ||
        (column !== undefined && !foreign.referencedColumns.includes(column)),
    ),
  }));
}

type Part = Omit<Extract<ForkEvent, { op: 'needs' }>, 'op'>;

/** Its key in `gone` and in `became`. */
const partKey = ({ kind, table, name }: Part): string => key(kind, table, name);

/** Everything the chain says of a table's columns and constraints, by the table's name. */
const partKeys = (table: string): readonly string[] =>
  (['column', 'constraint', 'check', 'foreign key'] as const).map((kind) => key(kind, table, ''));

/** Nothing of a table that is there, or there again, is gone, and none of it had another name. */
function isBack(fold: Fold, table: string): void {
  fold.gone.delete(key('table', table, table));
  for (const said of [fold.gone, fold.became]) {
    for (const name of said.keys()) {
      if (partKeys(table).some((part) => name.startsWith(part))) said.delete(name);
    }
  }
}

/**
 * What the migration's own sidecar has over what its `up` just made is as new as that: the index of a
 * `unique` in its clause, a CHECK or a key there that Postgres names.
 */
function isMadeWith(fold: Fold, snapshot: SchemaDescription, table: string, column?: string): void {
  const own = snapshot.tables.find((each) => each.name === table);
  if (own === undefined) return;
  const rest = column === undefined ? undefined : dropColumn(own, column);
  const made = <T extends { readonly name: string }>(all: readonly T[], left?: readonly T[]) =>
    all.filter((each) => left?.includes(each) !== true).map(({ name }) => name);
  for (const name of made(own.indexes, rest?.indexes)) {
    fold.gone.delete(indexKey(own.schema, name));
    fold.gone.delete(indexKey(undefined, name));
  }
  const rules = [
    ...made(own.checks ?? [], rest === undefined ? undefined : (rest.checks ?? [])),
    ...made(own.foreignKeys, rest?.foreignKeys),
  ];
  for (const name of rules) fold.gone.delete(key('constraint', table, name));
}

function createTable(
  fold: Fold,
  event: Extract<ForkEvent, { op: 'create-table' }>,
  id: string,
  snapshot: SchemaDescription,
): void {
  const { table } = event;
  const held = fold.tables.has(table) ? ({ kind: 'table', table } as const) : undefined;
  if (!event.guarded) isTaken(fold, held, table, id);
  isBack(fold, table);
  isMadeWith(fold, snapshot, table);
}

function addColumn(
  fold: Fold,
  event: Extract<ForkEvent, { op: 'add-column' }>,
  id: string,
  snapshot: SchemaDescription,
): void {
  if (!event.guarded) isTaken(fold, columnAt(fold, event.table, event.column), event.column, id);
  fold.gone.delete(key('column', event.table, event.column));
  isMadeWith(fold, snapshot, event.table, event.column);
}

/** The old name is gone, the new one is back, and a name that led to the old one leads to the new. */
function remember(
  fold: Fold,
  { kind, table, name, to }: Part & { readonly to: string },
  id: string,
): void {
  const at = (own: string): string => key(kind, kind === 'table' ? own : table, own);
  const among = kind === 'table' ? 'table\0' : key(kind, table, '');
  for (const [was, now] of fold.became) {
    if (now === name && was.startsWith(among)) fold.became.set(was, to);
  }
  fold.became.set(at(name), to);
  fold.gone.set(at(name), id);
  fold.gone.delete(at(to));
}

/** Its columns, its constraints and each key onto it follow it, whichever branch wrote them. */
function renameTable(fold: Fold, table: string, to: string, id: string): void {
  const held = fold.tables.get(table);
  // Gone already: `needs` ahead of it said so, or it is guarded and does nothing.
  if (fold.gone.has(key('table', table, table))) return;
  const at = held === undefined ? undefined : relationAt(fold, held.schema, to);
  if (isTaken(fold, at, to, id)) return;
  isBack(fold, to);
  remember(fold, { kind: 'table', table, name: table, to }, id);
  for (const said of [fold.gone, fold.became, fold.recordedBy, fold.redefinedBy]) {
    movedKeys(said, partKeys(table), to);
  }
  fold.tables.delete(table);
  if (held !== undefined) fold.tables.set(to, { ...held, name: to });
  mapTables(fold, (each) => ({
    ...each,
    foreignKeys: each.foreignKeys.map((foreign) =>
      foreign.referencedTable === table ? { ...foreign, referencedTable: to } : foreign,
    ),
  }));
}

function movedKeys(said: Map<string, string>, parts: readonly string[], to: string): void {
  for (const [at, value] of said) {
    if (!parts.some((part) => at.startsWith(part))) continue;
    const [kind = '', , name = ''] = at.split('\0');
    said.delete(at);
    said.set([kind, to, name].join('\0'), value);
  }
}

/** What reads the column goes on reading it, under its new name: Postgres drops none of it. */
function renameColumn(
  fold: Fold,
  { table, column, to }: Extract<ForkEvent, { op: 'rename-column' }>,
  id: string,
): void {
  if (fold.gone.has(key('column', table, column))) return;
  if (isTaken(fold, columnAt(fold, table, to), to, id)) return;
  remember(fold, { kind: 'column', table, name: column, to }, id);
  for (const each of withColumnRenamed([...fold.tables.values()], table, column, to)) {
    fold.tables.set(each.name, each);
  }
}

/** The index of a UNIQUE one has its name too, and is renamed as one. */
function renameConstraint(
  fold: Fold,
  { table, name, to }: Extract<ForkEvent, { op: 'rename-constraint' }>,
  id: string,
  snapshot: SchemaDescription,
): void {
  const held = fold.tables.get(table);
  if (fold.gone.has(key('constraint', table, name))) return;
  if (isTaken(fold, constraintAt(held, to), to, id)) return;
  if (constraintAt(held, name)?.kind === 'index') {
    renameIndex(
      fold,
      { op: 'rename-index', schema: held?.schema, name, to, guarded: true },
      id,
      snapshot,
    );
  }
  remember(fold, { kind: 'constraint', table, name, to }, id);
  if (held === undefined) return;
  const named = <T extends { readonly name: string }>(items: readonly T[]): readonly T[] =>
    items.map((item) => (item.name === name ? { ...item, name: to } : item));
  const checks = held.checks === undefined ? {} : { checks: named(held.checks) };
  const now = fold.tables.get(table) ?? held;
  fold.tables.set(table, { ...now, foreignKeys: named(held.foreignKeys), ...checks });
}

/** One event of the `up` of migration `id`, whose sidecar is `snapshot`. */
export function apply(fold: Fold, event: ForkEvent, id: string, snapshot: SchemaDescription): void {
  const altered = 'table' in event ? fold.tables.get(event.table) : undefined;
  switch (event.op) {
    case 'needs':
      needs(fold, event, event.name, fold.gone.get(partKey(event)), id);
      return;
    case 'create-table':
      createTable(fold, event, id, snapshot);
      return;
    case 'drop-table':
      dropTable(fold, event.table, id);
      return;
    case 'rename-table':
      renameTable(fold, event.table, event.to, id);
      return;
    case 'add-column':
      addColumn(fold, event, id, snapshot);
      return;
    case 'drop-column':
      fold.gone.set(key('column', event.table, event.column), id);
      if (altered !== undefined) fold.tables.set(event.table, dropColumn(altered, event.column));
      dropKeysOnto(fold, event.table, event.column);
      return;
    case 'rename-column':
      renameColumn(fold, event, id);
      return;
    case 'rename-constraint':
      renameConstraint(fold, event, id, snapshot);
      return;
    case 'drop-constraint':
      dropConstraint(fold, event, id);
      return;
    case 'add-constraint':
      if (event.name === undefined) {
        isMadeWith(fold, snapshot, event.table);
        return;
      }
      fold.gone.delete(key('constraint', event.table, event.name));
      fold.gone.delete(indexKey(altered?.schema, event.name));
      fold.gone.delete(indexKey(undefined, event.name));
      return;
    case 'create-index':
      createIndex(fold, event);
      return;
    case 'drop-index':
      dropIndex(fold, event, id, snapshot);
      return;
    case 'rename-index':
      renameIndex(fold, event, id, snapshot);
      return;
    case 'create-view':
      fold.gone.delete(key('view', event.name, event.name));
      fold.views.delete(event.name);
      return;
    case 'drop-view':
      fold.gone.set(key('view', event.name, event.name), id);
      fold.views.delete(event.name);
      fold.viewSchemas.delete(event.name);
  }
}

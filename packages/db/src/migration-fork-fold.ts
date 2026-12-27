// Single responsibility: the running answer to "what has this chain built so far", one migration at
// a time: an `up`'s events take objects away, its sidecar adds what it records. `migration-fork.ts`
// reads the result.

import { namesColumn, withColumnRenamed } from './column-names';
import type {
  CheckDescription,
  ColumnDescription,
  ForeignKeyDescription,
  IndexDescription,
  SchemaDescription,
  TableDescription,
  ViewDescription,
} from './introspect';
import type { ForkCollision, ForkObjectKind, ForkUnresolvedIndex } from './migration-fork';
import { freeName } from './migration-fork-name';
import type { ForkEvent } from './migration-fork-sql';
import { indexDependsOn } from './retype-dependents';

export interface Fold {
  readonly tables: Map<string, TableDescription>;
  readonly views: Map<string, ViewDescription>;
  /** Each view's schema: the one its sidecar describes, since a view records no schema. */
  readonly viewSchemas: Map<string, string>;
  /**
   * The indexes the `up` being applied has built so far, by `indexKey`: each holds its name before
   * the next unnamed build is named. Its sidecar records them, so `overlay` empties it.
   */
  readonly built: Map<string, BuiltIndex>;
  readonly recordedBy: Map<string, string>;
  /**
   * What an `up` removed, by the migration that removed it. An index is keyed by its schema and name
   * (unique per schema, and `drop index` names no table; an unqualified drop of a name no table
   * holds is schema `''`), and its own migration's sidecar may still record it — rebuilt by a
   * `create` in a later concurrent step — so only a LATER sidecar is held to it.
   */
  readonly gone: Map<string, string>;
  /**
   * The CHECKs the `up` being applied dropped (a redefinition is a drop and an add): its sidecar's
   * definition of one is new, while any other sidecar's may be a stale copy of its parent's (#1611).
   * `overlay` empties it.
   */
  readonly redefined: Set<string>;
  /** Which migration last redefined each CHECK: the one a stale copy's loss names. */
  readonly redefinedBy: Map<string, string>;
  readonly collisions: ForkCollision[];
  /** Bare-name index drops and renames more than one schema could mean: no merge can pick one. */
  readonly unresolved: ForkUnresolvedIndex[];
}

export interface BuiltIndex {
  readonly schema: string | undefined;
  readonly table: string;
  readonly name: string;
}

export const key = (kind: ForkObjectKind, table: string, name: string): string =>
  `${kind}\0${table}\0${name}`;

/** An index's `gone` key: its schema and name, since `drop index` names no table. */
const indexKey = (schema: string | undefined, name: string): string =>
  key('index', schema ?? '', name);

/** Which migration dropped the index `name` of a table in `schema`, if one did. */
export const indexDroppedBy = (fold: Fold, schema: string, name: string): string | undefined =>
  fold.gone.get(indexKey(schema, name)) ?? fold.gone.get(indexKey(undefined, name));

/** Whether a relation in `held` is in `schema`: an unqualified name, any schema. */
const inSchema = (held: { readonly schema?: string | undefined }, schema: string | undefined) =>
  schema === undefined || held.schema === undefined || held.schema === schema;

/** The schema a sidecar describes: a view in it records none of its own. */
const schemaOf = (snapshot: SchemaDescription): string => snapshot.tables[0]?.schema ?? 'public';

/** Every relation name the fold holds in `schema`: an index's name is unique among them. */
function relationsIn(fold: Fold, schema: string | undefined): Set<string> {
  const names = new Set<string>();
  for (const table of fold.tables.values()) {
    if (!inSchema(table, schema)) continue;
    names.add(table.name);
    for (const index of table.indexes) names.add(index.name);
  }
  for (const view of fold.views.keys()) {
    if (inSchema({ schema: fold.viewSchemas.get(view) }, schema)) names.add(view);
  }
  for (const index of fold.built.values()) if (inSchema(index, schema)) names.add(index.name);
  return names;
}

type CreateIndex = Extract<ForkEvent, { op: 'create-index' }>;

/** A build's schema: the one its table is qualified with, else the one the fold holds that table in. */
const buildSchema = (fold: Fold, event: CreateIndex) =>
  event.schema ?? fold.tables.get(event.table)?.schema;

function builtIndex(fold: Fold, index: BuiltIndex): void {
  fold.gone.delete(indexKey(index.schema, index.name));
  fold.gone.delete(indexKey(undefined, index.name));
  fold.built.set(indexKey(index.schema, index.name), index);
}

function createIndex(fold: Fold, event: CreateIndex): void {
  const schema = buildSchema(fold, event);
  const name =
    'name' in event ? event.name : freeName(relationsIn(fold, schema), event.table, event.keys);
  builtIndex(fold, { schema, table: event.table, name });
}

/** Whether `snapshot` records an index `name` on a table of `schema`. */
const records = (snapshot: SchemaDescription, schema: string, name: string): boolean =>
  snapshot.tables.some(
    (table) => table.schema === schema && table.indexes.some((index) => index.name === name),
  );

/**
 * The schema an unqualified `drop index` or `alter index` reaches. The default `search_path` reads
 * `public` first, so a `public` index wins; one schema holding the name is that one. Among two
 * others, the one the statement's own sidecar no longer records; when it cannot tell (it records
 * both, or neither: after a rebuild, or beside a sibling branch's index it never saw) the target is
 * unknown: `null`. The statement marks nothing, and the fork it is part of cannot be merged until
 * the statement names its schema (`unresolved`).
 */
function targetSchema(
  fold: Fold,
  name: string,
  snapshot: SchemaDescription,
): string | undefined | null {
  const holders = new Set(
    [...fold.tables.values()]
      .filter((table) => table.indexes.some((index) => index.name === name))
      .map((table) => table.schema),
  );
  for (const index of fold.built.values()) {
    if (index.name === name && index.schema !== undefined) holders.add(index.schema);
  }
  if (holders.has('public')) return 'public';
  if (holders.size <= 1) return [...holders][0];
  const lost = [...holders].filter((schema) => !records(snapshot, schema, name));
  return lost.length === 1 ? lost[0] : null;
}

/** The table of the index `name` the fold holds in `schema`: built by this `up`, or recorded before. */
const tableOf = (fold: Fold, schema: string, name: string): string | undefined =>
  fold.built.get(indexKey(schema, name))?.table ??
  [...fold.tables.values()].find(
    (table) => table.schema === schema && table.indexes.some((index) => index.name === name),
  )?.name;

/** Every index of `schema` named `name` renamed by `rename`, or dropped when it answers `undefined`. */
function changeIndexes(
  fold: Fold,
  schema: string | undefined,
  name: string,
  rename: (index: IndexDescription) => IndexDescription | undefined,
): void {
  mapTables(fold, (table) =>
    inSchema(table, schema)
      ? {
          ...table,
          indexes: table.indexes.flatMap((index) => {
            if (index.name !== name) return [index];
            const kept = rename(index);
            return kept === undefined ? [] : [kept];
          }),
        }
      : table,
  );
  for (const [held, index] of fold.built) {
    if (index.name === name && inSchema(index, schema)) fold.built.delete(held);
  }
}

type NamedIndex = { readonly name: string; readonly schema: string | undefined };

function dropIndex(fold: Fold, event: NamedIndex, id: string, snapshot: SchemaDescription): void {
  const schema = event.schema ?? targetSchema(fold, event.name, snapshot);
  if (schema === null) {
    fold.unresolved.push({ name: event.name, by: id });
    return;
  }
  fold.gone.set(indexKey(schema, event.name), id);
  changeIndexes(fold, schema, event.name, () => undefined);
}

/**
 * A rename drops the old name and builds the new one, in the old one's schema. With no index of the
 * old name held, `alter index if exists` does nothing (and without the guard the file fails), so
 * no drop of the new name is undone.
 */
function renameIndex(
  fold: Fold,
  event: Extract<ForkEvent, { op: 'rename-index' }>,
  id: string,
  snapshot: SchemaDescription,
): void {
  const schema = event.schema ?? targetSchema(fold, event.name, snapshot);
  if (schema === null) fold.unresolved.push({ name: event.name, by: id });
  // An unqualified name no schema holds resolves to `undefined`: nothing to rename either.
  const table = schema == null ? undefined : tableOf(fold, schema, event.name);
  if (schema == null || table === undefined) return;
  fold.gone.set(indexKey(schema, event.name), id);
  changeIndexes(fold, schema, event.name, (index) => ({ ...index, name: event.to }));
  builtIndex(fold, { schema, table, name: event.to });
}

export const byName = <T extends { readonly name: string }>(a: T, b: T): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

const withoutNamed = <T extends { readonly name: string }>(
  items: readonly T[],
  name: string,
): readonly T[] => items.filter((item) => item.name !== name);

function dropConstraint(table: TableDescription, name: string): TableDescription {
  return {
    ...table,
    indexes: withoutNamed(table.indexes, name),
    foreignKeys: withoutNamed(table.foreignKeys, name),
    ...(table.checks === undefined ? {} : { checks: withoutNamed(table.checks, name) }),
  };
}

/** Postgres takes an index, key or check over a dropped column with it, and writes no statement. */
function dropColumn(table: TableDescription, column: string): TableDescription {
  const { checks = [], ...rest } = table;
  const held = checks.filter((check) => !namesColumn(check.expression, column));
  return {
    ...rest,
    columns: withoutNamed(table.columns, column),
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
  for (const [name, other] of fold.tables) {
    fold.tables.set(name, {
      ...other,
      foreignKeys: other.foreignKeys.filter((foreign) => foreign.referencedTable !== table),
    });
  }
}

function collide(
  fold: Fold,
  kind: 'table' | 'column',
  table: string,
  name: string,
  again: string,
): void {
  const first = fold.recordedBy.get(key(kind, table, name)) ?? again;
  fold.collisions.push({ kind, table, name, first, again });
}

/** Nothing of a table that is there, or there again, is gone. */
function isBack(fold: Fold, table: string): void {
  fold.gone.delete(key('table', table, table));
  const columnsOf = key('column', table, '');
  for (const name of fold.gone.keys()) if (name.startsWith(columnsOf)) fold.gone.delete(name);
}

function createTable(
  fold: Fold,
  event: Extract<ForkEvent, { op: 'create-table' }>,
  id: string,
): void {
  if (!event.guarded && fold.tables.has(event.table)) {
    collide(fold, 'table', event.table, event.table, id);
  }
  isBack(fold, event.table);
}

function addColumn(fold: Fold, event: Extract<ForkEvent, { op: 'add-column' }>, id: string): void {
  const held = fold.tables.get(event.table)?.columns.some((c) => c.name === event.column) === true;
  if (!event.guarded && held) collide(fold, 'column', event.table, event.column, id);
  fold.gone.delete(key('column', event.table, event.column));
}

/** A key onto the table follows it, one that another branch wrote included. */
function renameTable(fold: Fold, table: string, to: string, id: string): void {
  const held = fold.tables.get(table);
  fold.tables.delete(table);
  fold.gone.set(key('table', table, table), id);
  isBack(fold, to);
  if (held !== undefined) fold.tables.set(to, { ...held, name: to });
  mapTables(fold, (each) => ({
    ...each,
    foreignKeys: each.foreignKeys.map((foreign) =>
      foreign.referencedTable === table ? { ...foreign, referencedTable: to } : foreign,
    ),
  }));
}

/** What reads the column goes on reading it, under its new name: Postgres drops none of it. */
function renameColumn(
  fold: Fold,
  { table, column, to }: Extract<ForkEvent, { op: 'rename-column' }>,
  id: string,
): void {
  addColumn(fold, { op: 'add-column', table, column: to, guarded: false }, id);
  fold.gone.set(key('column', table, column), id);
  for (const each of withColumnRenamed([...fold.tables.values()], table, column, to)) {
    fold.tables.set(each.name, each);
  }
}

/** The index of a UNIQUE one has its name too. */
function renameConstraint(
  fold: Fold,
  { table, name, to }: Extract<ForkEvent, { op: 'rename-constraint' }>,
  id: string,
  snapshot: SchemaDescription,
): void {
  const schema = fold.tables.get(table)?.schema;
  if (schema !== undefined && tableOf(fold, schema, name) === table) {
    renameIndex(fold, { op: 'rename-index', schema, name, to }, id, snapshot);
  }
  const named = <T extends { readonly name: string }>(items: readonly T[]): readonly T[] =>
    items.map((item) => (item.name === name ? { ...item, name: to } : item));
  const held = fold.tables.get(table);
  if (held === undefined) return;
  const checks = held.checks === undefined ? {} : { checks: named(held.checks) };
  fold.tables.set(table, { ...held, foreignKeys: named(held.foreignKeys), ...checks });
}

function mapTables(fold: Fold, change: (table: TableDescription) => TableDescription): void {
  for (const [name, table] of fold.tables) fold.tables.set(name, change(table));
}

/** One event of the `up` of migration `id`, whose sidecar is `snapshot`. */
export function apply(fold: Fold, event: ForkEvent, id: string, snapshot: SchemaDescription): void {
  const altered = 'table' in event ? fold.tables.get(event.table) : undefined;
  switch (event.op) {
    case 'create-table':
      createTable(fold, event, id);
      return;
    case 'drop-table':
      dropTable(fold, event.table, id);
      return;
    case 'rename-table':
      renameTable(fold, event.table, event.to, id);
      return;
    case 'add-column':
      addColumn(fold, event, id);
      return;
    case 'drop-column':
      fold.gone.set(key('column', event.table, event.column), id);
      if (altered !== undefined) fold.tables.set(event.table, dropColumn(altered, event.column));
      return;
    case 'rename-column':
      renameColumn(fold, event, id);
      return;
    case 'rename-constraint':
      renameConstraint(fold, event, id, snapshot);
      return;
    case 'drop-constraint':
      fold.redefined.add(key('check', event.table, event.name));
      if (altered !== undefined) fold.tables.set(event.table, dropConstraint(altered, event.name));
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
    case 'drop-view':
      fold.views.delete(event.name);
      fold.viewSchemas.delete(event.name);
  }
}

/** `next`, plus what only `held` has, in name order; `next` wins on a shared name. */
function union<T extends { readonly name: string }>(
  held: readonly T[],
  next: readonly T[],
): readonly T[] {
  const names = new Set(next.map((item) => item.name));
  const extra = held.filter((item) => !names.has(item.name));
  return extra.length === 0 ? next : [...next, ...extra].sort(byName);
}

/** A CHECK's predicate, its whitespace aside: a respelling is not a redefinition. */
export const predicateOf = (check: CheckDescription): string =>
  check.expression.replace(/\s+/g, ' ').trim();

/**
 * `next`'s CHECKs over `held`'s, but a definition the chain holds stays unless this migration's
 * `up` dropped that CHECK: a sidecar generated beside another branch carries its parent's copy.
 */
function mergedChecks(
  fold: Fold,
  table: string,
  held: readonly CheckDescription[],
  next: readonly CheckDescription[],
): readonly CheckDescription[] {
  const kept = next.map((check) => {
    const prior = held.find((item) => item.name === check.name);
    if (prior === undefined || fold.redefined.has(key('check', table, check.name))) return check;
    return predicateOf(prior) === predicateOf(check) ? check : prior;
  });
  return union(held, kept);
}

/** Dense and alphabetical, what `snapshotOf` writes, whenever the merge changed the set. */
function mergedColumns(
  held: readonly ColumnDescription[],
  next: readonly ColumnDescription[],
): readonly ColumnDescription[] {
  const columns = union(held, next);
  return columns === next
    ? next
    : columns.map((column, index) => ({ ...column, position: index + 1 }));
}

/** An index an earlier migration dropped and no `create` since rebuilt: this sidecar predates it. */
const droppedBefore = (fold: Fold, schema: string, name: string, id: string): boolean => {
  const by = indexDroppedBy(fold, schema, name);
  return by !== undefined && by !== id;
};

function overlayTable(fold: Fold, next: TableDescription, id: string): TableDescription {
  // With all that hung off it: the other branch's sidecar still records the CHECK, the index and the
  // key of a column this chain dropped or renamed, and the next diff would drop each a second time.
  const without = next.columns
    .filter((column) => fold.gone.has(key('column', next.name, column.name)))
    .reduce((table, column) => dropColumn(table, column.name), next);
  const built = without.indexes.filter(
    (index) => !droppedBefore(fold, next.schema, index.name, id),
  );
  const stated = built.length === without.indexes.length ? without : { ...without, indexes: built };
  const held = fold.tables.get(next.name);
  if (held === undefined) return stated;
  const checks = mergedChecks(fold, next.name, held.checks ?? [], stated.checks ?? []);
  // A key over a column this chain renamed or dropped, and one onto it, is the other branch's copy
  // of what the chain has moved since: what became of it is in `held`, or it is gone.
  const stale = (table: string, columns: readonly string[]): boolean =>
    columns.some((column) => fold.gone.has(key('column', table, column)));
  const foreignKeys: readonly ForeignKeyDescription[] = union(
    held.foreignKeys,
    stated.foreignKeys.filter(
      (foreign) => !stale(foreign.referencedTable, foreign.referencedColumns),
    ),
  );
  return {
    ...stated,
    primaryKey: stale(next.name, stated.primaryKey) ? held.primaryKey : stated.primaryKey,
    columns: mergedColumns(held.columns, stated.columns),
    indexes: union(held.indexes, stated.indexes),
    foreignKeys,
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
  for (const next of snapshot.tables) {
    if (fold.gone.has(key('table', next.name, next.name))) continue;
    const table = overlayTable(fold, next, id);
    fold.tables.set(next.name, table);
    const tableKey = key('table', next.name, next.name);
    if (!fold.recordedBy.has(tableKey)) fold.recordedBy.set(tableKey, id);
    for (const [kind, items] of partsOf(table)) {
      for (const item of items) {
        const itemKey = key(kind, next.name, item.name);
        if (!fold.recordedBy.has(itemKey)) fold.recordedBy.set(itemKey, id);
      }
    }
  }
  fold.built.clear();
  for (const check of fold.redefined) fold.redefinedBy.set(check, id);
  fold.redefined.clear();
  for (const view of snapshot.views ?? []) {
    fold.views.set(view.name, view);
    fold.viewSchemas.set(view.name, schemaOf(snapshot));
    const viewKey = key('view', view.name, view.name);
    if (!fold.recordedBy.has(viewKey)) fold.recordedBy.set(viewKey, id);
  }
}

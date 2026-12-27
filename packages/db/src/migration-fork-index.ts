// Single responsibility: the indexes a migration's `up` builds, drops and renames, in the fold of its
// chain: each by its schema and name, since no such statement but the build says a table.

import type { IndexDescription, SchemaDescription } from './introspect';
import { freeName } from './migration-fork-name';
import type { ForkEvent } from './migration-fork-sql';
import {
  type BuiltIndex,
  type Fold,
  type Holder,
  indexDroppedBy,
  indexKey,
  inSchema,
  isTaken,
  mapTables,
  needs,
  relationAt,
} from './migration-fork-state';

type CreateIndex = Extract<ForkEvent, { op: 'create-index' }>;

/** A build's schema: the one its table is qualified with, else the one the fold holds that table in. */
const buildSchema = (fold: Fold, event: CreateIndex) =>
  event.schema ?? fold.tables.get(event.table)?.schema;

function builtIndex(fold: Fold, index: BuiltIndex): void {
  fold.gone.delete(indexKey(index.schema, index.name));
  fold.gone.delete(indexKey(undefined, index.name));
  fold.built.set(indexKey(index.schema, index.name), index);
}

export function createIndex(fold: Fold, event: CreateIndex): void {
  const schema = buildSchema(fold, event);
  const name =
    'name' in event
      ? event.name
      : freeName((each) => relationAt(fold, schema, each) !== undefined, event.table, event.keys);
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

export function dropIndex(
  fold: Fold,
  event: NamedIndex,
  id: string,
  snapshot: SchemaDescription,
): void {
  const schema = event.schema ?? targetSchema(fold, event.name, snapshot);
  if (schema === null) {
    fold.unresolved.push({ name: event.name, by: id });
    return;
  }
  fold.gone.set(indexKey(schema, event.name), id);
  changeIndexes(fold, schema, event.name, () => undefined);
}

/** The table an index was on, off the key its first recording has. */
const wasAt = (fold: Fold, name: string): Holder => {
  const at = [...fold.recordedBy.keys()]
    .map((each) => each.split('\0'))
    .find(([kind, , own]) => kind === 'index' && own === name);
  return { kind: 'index', table: at?.[1] ?? '' };
};

/**
 * A rename drops the old name and builds the new one, in the old one's schema. With no index of the
 * old name held, `alter index if exists` does nothing (and without the guard the file fails), so
 * no drop of the new name is undone.
 */
export function renameIndex(
  fold: Fold,
  event: Extract<ForkEvent, { op: 'rename-index' }>,
  id: string,
  snapshot: SchemaDescription,
): void {
  const schema = event.schema ?? targetSchema(fold, event.name, snapshot);
  if (schema === null) fold.unresolved.push({ name: event.name, by: id });
  // An unqualified name no schema holds resolves to `undefined`: nothing to rename either.
  const table = schema == null ? undefined : tableOf(fold, schema, event.name);
  if (schema == null || table === undefined) {
    // Unqualified, the server looks in `public` first.
    const by = schema === null ? undefined : indexDroppedBy(fold, schema ?? 'public', event.name);
    if (!event.guarded) needs(fold, wasAt(fold, event.name), event.name, by, id);
    return;
  }
  if (isTaken(fold, relationAt(fold, schema, event.to), event.to, id)) return;
  fold.gone.set(indexKey(schema, event.name), id);
  changeIndexes(fold, schema, event.name, (index) => ({ ...index, name: event.to }));
  builtIndex(fold, { schema, table, name: event.to });
}

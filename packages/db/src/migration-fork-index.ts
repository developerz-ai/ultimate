// Single responsibility: the indexes and the views a migration's `up` makes, drops and renames, in the
// fold of its chain, and the name Postgres gives an index that its statement does not name.

import type { SchemaDescription, ViewDescription } from './introspect';
import { freeName, nameAt } from './migration-fork-name';
import type { ForkEvent } from './migration-fork-sql';
import {
  type Applied,
  claimFor,
  type Fold,
  forget,
  type HeldView,
  holderAt,
  isOld,
  key,
  madeAt,
  make,
  missing,
  moveKey,
  moveNames,
  type Place,
  pathOf,
  placeOf,
  putTable,
  putView,
  type Relation,
  relationsOf,
  relationTaken,
  takeRelation,
} from './migration-fork-state';

type Of<Op extends ForkEvent['op']> = Extract<ForkEvent, { op: Op }>;

const NAME = String.raw`(?:"(?:[^"]|"")+"|[\w$\u0080-\uffff]+)`;

/** `statement` with the relation after `word` under its new name, in the schema it is in. */
const respelled = (statement: string, word: 'view' | 'index' | 'on', to: string): string => {
  const guard = String.raw`(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?`;
  const named = String.raw`(\b${word}\s+${guard}(?:${NAME}\s*\.\s*)?)${NAME}`;
  return statement.replace(
    new RegExp(named, 'i'),
    (_, before: string) => `${before}"${to.replaceAll('"', '""')}"`,
  );
};

export const describedView = (view: HeldView): ViewDescription => ({
  name: view.name,
  ...(view.materialized ? { materialized: true as const } : {}),
  create: [view.create, ...view.indexes.map((index) => index.statement)],
});

/** The key and whether it is unique of each index of a sidecar, those of its views included. */
export function indexesOf(snapshot: SchemaDescription): ReadonlyMap<string, boolean> {
  const isUnique = (index: Relation['indexes'][number]): boolean =>
    'unique' in index ? index.unique : /^\s*create\s+unique\b/i.test(index.statement);
  const all = relationsOf(snapshot).flatMap(({ schema, indexes }) =>
    indexes.map((each) => [key('index', { schema, name: each.name }), isUnique(each)] as const),
  );
  return new Map(all);
}

/**
 * The name Postgres gives an unnamed index here, and which one of its own sidecar it is: another,
 * where one of the two names is taken. It is its sidecar's as long as the chain does not say why not.
 */
function generated(fold: Fold, up: Applied, on: Place, event: Of<'create-index'>): string {
  const { keys, unique } = event;
  const at = (name: string): Place => ({ schema: on.schema, name });
  const keyOf = (name: string): string => key('index', at(name));
  const isTaken = (name: string): boolean => holderAt(fold, at(name)) !== undefined;
  const free = freeName(isTaken, on.name, keys);
  let known: string | undefined;
  for (let pass = 0; pass <= up.indexes.size; pass += 1) {
    const name = nameAt(on.name, keys, pass);
    const isSaid = up.named.has(keyOf(name)) || up.made.has(keyOf(name));
    if (isSaid || up.indexes.get(keyOf(name)) !== unique) continue;
    known = name;
    if (!fold.recordedBy.has(keyOf(name))) break;
  }
  if (known === undefined) return free;
  const name = isTaken(known) || isOld(fold, up, keyOf(free)) ? free : known;
  up.named.set(keyOf(known), keyOf(name));
  // The name its own sidecar has for it is nobody's here, by the hand of who left the other one free.
  const by = fold.gone.get(keyOf(name));
  if (name !== known && by !== undefined) fold.gone.set(keyOf(known), by);
  return name;
}

export function createIndex(fold: Fold, up: Applied, event: Of<'create-index'>): void {
  const on = placeOf(fold, up, event.at);
  if (on === undefined) return;
  const holder = holderAt(fold, on);
  if (holder === undefined) {
    missing(fold, up, { kind: 'table', table: on.name, name: on.name }, key('table', on));
    return;
  }
  const name = event.name ?? generated(fold, up, on, event);
  const at = { schema: on.schema, name };
  const by = holderAt(fold, at);
  if (by === undefined) {
    make(fold, up, key('index', at));
    claimFor(fold, at, { kind: 'index', owner: on });
    return;
  }
  up.skipped.add(key('index', at));
  if (!event.guarded) relationTaken(fold, up, by, at);
}

/** An index under another name, in the statement a view has of it too. */
export const called = <T extends { readonly name: string }>(index: T, name: string): T => ({
  ...index,
  name,
  ...('statement' in index ? { statement: respelled(String(index.statement), 'index', name) } : {}),
});

/** The table or the view at `owner` with its indexes as `change` leaves them. */
function changeIndexes(
  fold: Fold,
  owner: Place,
  change: <T extends { readonly name: string }>(index: T) => readonly T[],
): void {
  const table = fold.tables.get(pathOf(owner));
  const view = fold.views.get(pathOf(owner));
  if (table !== undefined) putTable(fold, { ...table, indexes: table.indexes.flatMap(change) });
  if (view !== undefined) putView(fold, { ...view, indexes: view.indexes.flatMap(change) });
}

/** The index at `at`, that is there. */
export function dropIndex(fold: Fold, up: Applied, at: Place): void {
  const holder = holderAt(fold, at);
  if (holder === undefined) return;
  changeIndexes(fold, holder.owner, (index) => (index.name === at.name ? [] : [index]));
  fold.names.delete(pathOf(at));
  forget(fold, up, key('index', at));
}

/** The index at `at`, that is there, under a name that is free. */
export function renameIndex(fold: Fold, up: Applied, at: Place, to: Place): void {
  const holder = holderAt(fold, at);
  if (holder === undefined) return;
  changeIndexes(fold, holder.owner, (index) =>
    index.name === at.name ? [called(index, to.name)] : [index],
  );
  fold.names.delete(pathOf(at));
  if (holderAt(fold, to) === undefined) claimFor(fold, to, holder);
  moveKey(fold, up, key('index', at), key('index', to));
}

export function createView(fold: Fold, up: Applied, event: Of<'create-view'>): void {
  const guarded = event.guarded || event.replaces;
  const { at, holder } = madeAt(fold, up, 'view', { at: event.at, guarded });
  if (!event.replaces || holder?.kind !== 'view') return;
  // `or replace` makes what is there anew.
  make(fold, up, key('view', at));
  fold.settled.set(key('view', at), up.id);
}

export function dropView(fold: Fold, up: Applied, at: Place): void {
  for (const { name } of fold.views.get(pathOf(at))?.indexes ?? []) {
    forget(fold, up, key('index', { schema: at.schema, name }));
  }
  takeRelation(fold, at);
  forget(fold, up, key('view', at));
}

/** The view at `at`, that is there, under a name that is free, with what is on it. */
export function renameView(fold: Fold, up: Applied, at: Place, to: Place): void {
  const held = fold.views.get(pathOf(at));
  moveNames(fold, at, to);
  if (held !== undefined) {
    const create = respelled(held.create, 'view', to.name);
    const indexes = held.indexes.map(({ name, statement }) => ({
      name,
      statement: respelled(statement, 'on', to.name),
    }));
    putView(fold, { ...held, name: to.name, create, indexes });
  }
  moveKey(fold, up, key('view', at), key('view', to));
}

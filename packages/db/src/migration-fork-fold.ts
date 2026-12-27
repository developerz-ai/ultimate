// Single responsibility: the running answer to "what has this chain built so far", one event of an
// `up` at a time: what it makes, takes away, renames, or cannot run without. Its sidecar describes that
// after (`migration-fork-overlay.ts`), and `migration-fork.ts` reads the result.

import { namesColumn, withColumnRenamed } from './column-names';
import type { ForeignKeyDescription, TableDescription } from './introspect';
import {
  createIndex,
  createView,
  dropIndex,
  dropView,
  renameIndex,
  renameView,
} from './migration-fork-index';
import type { Change, ForkEvent, Rule } from './migration-fork-sql';
import {
  type Applied,
  claimFor,
  constraintAt,
  type Fold,
  forget,
  type HeldView,
  has,
  holderAt,
  homeOf,
  isAt,
  isStated,
  key,
  kindOf,
  madeAt,
  make,
  missing,
  moveKey,
  moveNames,
  type Named,
  type PartKind,
  type Place,
  partKey,
  pathOf,
  placeOf,
  putTable,
  RELATIONS,
  type Relation,
  relationsOf,
  relationTaken,
  staysGone,
  taken,
  takeRelation,
} from './migration-fork-state';
import { indexDependsOn } from './retype-dependents';
import { isWord, nameOf, tokensOf } from './sql-tokens';

const without = <T extends Named>(items: readonly T[], name: string): readonly T[] =>
  items.filter((item) => item.name !== name);
const renamed = <T extends Named>(items: readonly T[], name: string, to: string): readonly T[] =>
  items.map((item) => (item.name === name ? { ...item, name: to } : item));

/** Absent, never `[]`: what `snapshotOf` writes for a table with none. */
export function withChecks(
  { checks: _, ...rest }: TableDescription,
  checks: TableDescription['checks'] = [],
): TableDescription {
  return checks.length === 0 ? rest : { ...rest, checks };
}

/** Postgres takes an index, key or check over a dropped column with it, and writes no statement. */
export const dropColumn = (table: TableDescription, column: string): TableDescription =>
  withChecks(
    {
      ...table,
      columns: without(table.columns, column),
      primaryKey: table.primaryKey.includes(column) ? [] : table.primaryKey,
      indexes: table.indexes.filter((index) => !indexDependsOn(index, column)),
      foreignKeys: table.foreignKeys.filter((foreign) => !foreign.columns.includes(column)),
    },
    table.checks?.filter((check) => !namesColumn(check.expression, column)),
  );

/** The parts of a table, by the kind their key says. */
export const partsOf = (table: TableDescription): readonly (readonly [PartKind, string])[] => [
  ...table.columns.map(({ name }) => ['column', name] as const),
  ...table.indexes.map(({ name }) => ['index', name] as const),
  ...[...(table.checks ?? []), ...table.foreignKeys].map(
    ({ name }) => ['constraint', name] as const,
  ),
  ...(table.primaryKey.length > 0 ? [['primary key', ''] as const] : []),
];

/** The table as `kept`, or none at all, with each part that it had more gone. */
function reduce(fold: Fold, up: Applied, held: TableDescription, kept?: TableDescription): void {
  const left = new Set((kept === undefined ? [] : partsOf(kept)).map((part) => part.join('\0')));
  for (const part of partsOf(held)) {
    if (!left.has(part.join('\0'))) forget(fold, up, partKey(part[0], held, part[1]));
  }
  if (kept === undefined) takeRelation(fold, held);
  else putTable(fold, kept);
}

/** Whether `foreign`, a key of `owner`, is onto the table at `at`: it says no schema. */
const isOnto = (fold: Fold, owner: Place, foreign: ForeignKeyDescription, at: Place): boolean =>
  foreign.referencedTable === at.name &&
  (owner.schema === at.schema || !fold.tables.has(pathOf({ ...at, schema: owner.schema })));

/** The keys onto a table that goes, or onto one column of it, go too: it would not go without them. */
function dropKeysOnto(fold: Fold, up: Applied, at: Place, column?: string): void {
  for (const owner of [...fold.tables.values()]) {
    const foreignKeys = owner.foreignKeys.filter(
      (foreign) =>
        !isOnto(fold, owner, foreign, at) ||
        (column !== undefined && !foreign.referencedColumns.includes(column)),
    );
    if (foreignKeys.length < owner.foreignKeys.length)
      reduce(fold, up, owner, { ...owner, foreignKeys });
  }
}

function dropTable(fold: Fold, up: Applied, at: Place): void {
  dropKeysOnto(fold, up, at);
  const held = fold.tables.get(pathOf(at));
  if (held === undefined) takeRelation(fold, at);
  else reduce(fold, up, held);
  forget(fold, up, key('table', at));
}

/** The tables with a key onto the one at `at`. */
const ownersOf = (fold: Fold, at: Place): readonly TableDescription[] =>
  [...fold.tables.values()].filter((on) => on.foreignKeys.some((of) => isOnto(fold, on, of, at)));

/** Its columns, its constraints and each key onto it follow it, whichever branch wrote them. */
function renameTable(fold: Fold, up: Applied, at: Place, to: Place): void {
  const held = fold.tables.get(pathOf(at));
  const pointed = ownersOf(fold, at).map(
    (owner): TableDescription => ({
      ...owner,
      foreignKeys: owner.foreignKeys.map((foreign) => {
        if (!isOnto(fold, owner, foreign, at)) return foreign;
        follow(fold, partKey('constraint', owner, foreign.name));
        return { ...foreign, referencedTable: to.name };
      }),
    }),
  );
  for (const owner of pointed) putTable(fold, owner);
  unsettleViews(fold, at.name);
  moveKey(fold, up, key('table', at), key('table', to));
  const now = fold.tables.get(pathOf(at));
  moveNames(fold, at, to);
  if (held === undefined || now === undefined) return;
  // What is gone of the one is gone of the other: a sidecar may have it under the new name.
  for (const kind of ['column', 'constraint', 'primary key'] as const) {
    for (const [each, by] of fold.gone) {
      const own = partKey(kind, at);
      if (each.startsWith(own)) fold.gone.set(`${partKey(kind, to)}${each.slice(own.length)}`, by);
    }
  }
  for (const [kind, name] of partsOf(held)) {
    // An index has no table in its name: it is where it was.
    if (kind !== 'index') moveKey(fold, up, partKey(kind, at, name), partKey(kind, to, name));
  }
  putTable(fold, { ...now, name: to.name });
}

/** It is no more as it was recorded, though no statement made it anew. */
function follow(fold: Fold, at: string): void {
  if (!fold.settled.has(at)) fold.settled.set(at, '');
}

/** A view's text follows what it reads, and the sidecar says how: which one is behind is not known. */
function unsettleViews(fold: Fold, name: string, column?: string): void {
  for (const view of fold.views.values()) {
    if (isReader(view, name, column)) fold.settled.delete(key('view', view));
  }
}

type Added = Extract<Change, { op: 'add-column' }>;
function addColumn(fold: Fold, up: Applied, at: Place, change: Added): void {
  const { column: name, guarded, rules } = change;
  const own = partKey('column', at, name);
  if (has(fold.tables.get(pathOf(at))?.columns, name)) {
    up.skipped.add(own);
    if (!guarded) taken(fold, up, { kind: 'column', table: at.name, name }, own);
    return;
  }
  make(fold, up, own);
  for (const rule of rules) addRule(fold, up, at, rule, guarded);
}

/** What reads the column goes on reading it, under its new name: Postgres drops none of it. */
function renameColumn(fold: Fold, up: Applied, at: Place, name: string, to: string): void {
  const held = fold.tables.get(pathOf(at));
  const own = partKey('column', at, to);
  if (has(held?.columns, to)) {
    taken(fold, up, { kind: 'column', table: at.name, name: to }, own);
    return;
  }
  moveKey(fold, up, partKey('column', at, name), own);
  unsettleViews(fold, at.name, name);
  if (held === undefined) return;
  const read = [held, ...ownersOf(fold, at).filter((owner) => !isAt(owner, at))];
  // Another table of the name, in another schema, is another table.
  const others = read.map((each) => (isAt(each, at) ? each : { ...each, name: `\0${each.name}` }));
  withColumnRenamed(others, at.name, name, to).forEach((now, index) => {
    const was = read[index] ?? now;
    putTable(fold, { ...now, name: was.name });
    for (const [kind, part] of partsOf(was)) {
      if (kind !== 'column') follow(fold, partKey(kind, was, part));
    }
  });
}

/** One with a name is that; one without is among what its own sidecar has of the table. */
function addRule(fold: Fold, up: Applied, at: Place, { name, kind }: Rule, guarded: boolean): void {
  if (kind === 'primary') {
    const own = up.snapshot.tables.find((table) => isAt(table, at));
    // They are `not null` from now on, which stays when the key goes.
    for (const column of own?.primaryKey ?? []) {
      follow(fold, partKey('column', at, column));
      up.made.add(partKey('column', at, column));
    }
    make(fold, up, partKey('primary key', at));
    fold.settled.set(partKey('primary key', at), up.id);
  }
  if (name === undefined) {
    up.made.add(partKey('constraint', at));
    return;
  }
  const held = fold.tables.get(pathOf(at));
  const index = { schema: at.schema, name };
  const by = constraintAt(held, name);
  const holder = kind === 'other' ? undefined : holderAt(fold, index);
  if (by !== undefined && by !== 'index') {
    up.skipped.add(partKey('constraint', at, name));
    const has = { kind: by, table: at.name, name };
    if (!guarded) taken(fold, up, has, partKey('constraint', at, name));
  } else if (holder !== undefined) {
    up.skipped.add(key('index', index));
    if (!guarded) relationTaken(fold, up, holder, index);
  } else if (kind === 'other') make(fold, up, partKey('constraint', at, name));
  else {
    make(fold, up, key('index', index));
    claimFor(fold, index, { kind: 'index', owner: at });
  }
}

/**
 * The one of the table that `name` is. One that no sidecar has a name of is the primary key's where that
 * is what Postgres calls it, or its own sidecar has the key no more.
 */
function dropRule(fold: Fold, up: Applied, at: Place, name: string, guarded: boolean): void {
  const held = fold.tables.get(pathOf(at));
  const own = partKey('constraint', at, name);
  const by = constraintAt(held, name);
  const index = { schema: at.schema, name };
  if (by === undefined && up.made.has(key('index', index))) {
    dropIndex(fold, up, index);
    return;
  }
  if (held === undefined || by === undefined) {
    const stated = up.snapshot.tables.find((table) => isAt(table, at));
    const isGone = stated !== undefined && stated.primaryKey.length === 0;
    const isUnsaid = held?.indexes.some((index) => index.primary) === false;
    const isKey = isUnsaid && held !== undefined && held.primaryKey.length > 0;
    if (isKey && (isGone || name === `${at.name}_pkey`)) {
      reduce(fold, up, held, { ...held, primaryKey: [] });
    } else if (held !== undefined && !guarded) missingRule(fold, up, at, name);
    forget(fold, up, own);
    return;
  }
  const isKey = held.indexes.some((index) => index.primary && index.name === name);
  const kept = {
    ...held,
    ...(by === 'index' ? { indexes: without(held.indexes, name) } : {}),
    ...(isKey ? { primaryKey: [] } : {}),
    foreignKeys: without(held.foreignKeys, name),
  };
  reduce(fold, up, held, withChecks(kept, without(held.checks ?? [], name)));
}

/** Its name is a constraint's or, where that has one, an index's. */
function missingRule(fold: Fold, up: Applied, at: Place, name: string): void {
  const of = { kind: 'constraint', table: at.name, name } as const;
  for (const kind of ['constraint', 'index'] as const)
    missing(fold, up, of, partKey(kind, at, name));
}

/** The index of a UNIQUE one has its name too, and is renamed as one. */
function renameRule(fold: Fold, up: Applied, at: Place, name: string, to: string): void {
  const held = fold.tables.get(pathOf(at));
  const by = constraintAt(held, name);
  const [from, next] = [name, to].map((each) => ({ schema: at.schema, name: each }));
  const other = constraintAt(held, to);
  if (held === undefined || from === undefined || next === undefined) return;
  if (other !== undefined && other !== 'index') {
    taken(fold, up, { kind: other, table: at.name, name: to }, partKey('constraint', at, to));
  } else if (by === 'index' || (by === undefined && up.made.has(key('index', from)))) {
    const holder = holderAt(fold, next);
    if (holder === undefined) renameIndex(fold, up, from, next);
    else relationTaken(fold, up, holder, next);
  } else {
    const own = partKey('constraint', at, name);
    if (by === undefined && !up.made.has(own)) {
      missingRule(fold, up, at, name);
      return;
    }
    staysGone(fold, key('index', from), key('index', next));
    const foreignKeys = renamed(held.foreignKeys, name, to);
    putTable(fold, withChecks({ ...held, foreignKeys }, renamed(held.checks ?? [], name, to)));
    moveKey(fold, up, own, partKey('constraint', at, to));
  }
}

function changeTable(fold: Fold, up: Applied, at: Place, change: Change): void {
  const held = fold.tables.get(pathOf(at));
  if (change.op === 'add-column') addColumn(fold, up, at, change);
  else if (change.op === 'add-constraint') addRule(fold, up, at, change.rule, change.guarded);
  else if (change.op === 'drop-constraint') dropRule(fold, up, at, change.name, change.guarded);
  else if (change.op === 'rename-constraint') renameRule(fold, up, at, change.name, change.to);
  else if (change.op === 'drop-readers') dropReaders(fold, up, at.name, change.column);
  else {
    const { column: name } = change;
    const own = partKey('column', at, name);
    const isThere = has(held?.columns, name) || up.made.has(own);
    // Of a table it made itself nothing was taken.
    if (!isThere && held !== undefined && !(change.op === 'drop-column' && change.guarded)) {
      missing(fold, up, { kind: 'column', table: at.name, name }, own);
    }
    if (!isThere) return;
    if (change.op === 'rename-column') renameColumn(fold, up, at, name, change.to);
    else if (change.op === 'alter-column') {
      up.made.add(own);
      fold.settled.set(own, up.id);
    } else {
      dropKeysOnto(fold, up, at, name);
      const now = fold.tables.get(pathOf(at));
      if (now !== undefined) reduce(fold, up, now, dropColumn(now, name));
      forget(fold, up, own);
    }
  }
}

/** Whether a view's text has the name of the relation, and of the column (or `*`), or for `''` a GROUP BY. */
function isReader({ create }: HeldView, name: string, column = name): boolean {
  const tokens = tokensOf(create);
  const isName = (_: string, at: number) => !isWord(tokens[at - 1], 'as') && tokens[at + 1] !== '.';
  const names = new Set(tokens.filter(isName).map(nameOf));
  return (
    names.has(name) && (column === '' ? names.has('group') : names.has(column) || names.has('*'))
  );
}

/** What may read it went with `cascade` if its own sidecar has that no more, or, of a key, is in doubt. */
function dropReaders(fold: Fold, up: Applied, name: string, column = name, isKey = !column): void {
  for (const view of [...fold.views.values()].filter((each) => isReader(each, name, column))) {
    const at = key('view', view);
    if (fold.recordedBy.get(at) === '' || isStated(up.snapshot, view)) continue;
    if (isKey) fold.recordedBy.set(at, '');
    else dropView(fold, up, view);
    dropReaders(fold, up, view.name, view.name, isKey);
  }
}

/** What a bare name under a path that was set may be, and what names that, is as its own sidecar says. */
export function doubt(fold: Fold, up: Applied, ...names: readonly string[]): void {
  const isNear = (of: Relation): boolean =>
    [of, ...of.indexes].some(({ name }) => names.includes(name)) ||
    ('create' in of
      ? names.some((name) => isReader(of, name))
      : of.foreignKeys.some(({ referencedTable }) => names.includes(referencedTable)));
  for (const of of relationsOf(up.snapshot)) if (isNear(of)) up.made.add(key(kindOf(of), of));
  for (const at of [...fold.tables.values(), ...fold.views.values()].filter(isNear)) {
    takeRelation(fold, at);
    if ('create' in at) doubt(fold, up, at.name);
  }
}

const DROPS = { table: dropTable, index: dropIndex, view: dropView };
const RENAMES = { table: renameTable, index: renameIndex, view: renameView };
type OfRelation = Extract<ForkEvent, { op: 'alter-table' | 'drop' | 'rename' }>;

/** The relation that a statement is of: which one is there comes first, and its guard after that. */
function findRelation(fold: Fold, up: Applied, event: OfRelation): void {
  const kind = event.op === 'alter-table' ? 'table' : event.kind;
  const to = event.op === 'rename' ? event.to : '';
  const takes = event.op !== 'alter-table';
  const at = placeOf(fold, up, event.at, { asks: event.guarded, takes, to });
  if (at === undefined) {
    if (kind === 'index') fold.unresolved.push({ name: event.at.name, by: up.id });
    return;
  }
  const { isUnread } = up;
  // Whether it found the one in another schema is the search path's to say.
  up.isUnread ||= event.guarded && event.at.schema === undefined && at.schema !== homeOf(fold);
  changeRelation(fold, up, event, at);
  up.isUnread = isUnread;
}

/** What it does to that, or that it is missing: one that asks first does nothing then. */
function changeRelation(fold: Fold, up: Applied, event: OfRelation, at: Place): void {
  const kind = event.op === 'alter-table' ? 'table' : event.kind;
  const holder = holderAt(fold, at);
  const { name } = at;
  if (holder === undefined) {
    // The constraints of a table that it made itself are not read: the index may be of one of those.
    const isOwn = kind === 'index' && [...up.made].some((each) => each.startsWith('table'));
    const isSaid = !isOwn && !event.guarded && (kind !== 'view' || event.op === 'rename');
    const table = kind === 'index' ? (fold.indexedOn.get(key(kind, at)) ?? '') : name;
    if (isSaid) missing(fold, up, { kind, table, name }, key(kind, at));
    if (event.op !== 'rename') return;
    const next = { ...at, name: event.to };
    for (const each of RELATIONS) staysGone(fold, key(each, at), key(each, next));
  } else if (event.op !== 'rename') {
    if (holder.kind !== kind) return;
    if (event.op === 'drop') DROPS[kind](fold, up, at);
    else for (const change of event.changes) changeTable(fold, up, at, change);
    if (event.op === 'drop' && event.cascades) dropReaders(fold, up, name);
  } else if (kind !== 'view' || holder.kind === kind) {
    // `alter table` and `alter index` rename a relation of any kind.
    const next = { schema: at.schema, name: event.to };
    const by = holderAt(fold, next);
    for (const each of RELATIONS) {
      if (up.skipped.has(key(each, at))) up.skipped.add(key(each, next));
    }
    if (by !== undefined) relationTaken(fold, up, by, next);
    else RENAMES[holder.kind](fold, up, at, next);
  }
}

/** One event of the `up` of the migration that is applied. */
export function apply(fold: Fold, up: Applied, event: ForkEvent): void {
  if (event.op === 'create-table') madeAt(fold, up, 'table', event);
  else if (event.op === 'create-index') createIndex(fold, up, event);
  else if (event.op === 'create-view') createView(fold, up, event);
  else if (event.op === 'unread') up.isUnread = true;
  else if (event.op !== 'path') findRelation(fold, up, event);
}

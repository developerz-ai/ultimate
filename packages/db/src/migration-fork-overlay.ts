// Single responsibility: one migration's sidecar laid over what the chain holds once its `up` ran. It
// describes what that made, and what no statement was read of. The rest of the sidecar of a branch that
// has not seen another is behind: what is held is held, and what was taken away comes back from no copy.

import type { ColumnDescription, TableDescription } from './introspect';
import { dropColumn, partsOf, withChecks } from './migration-fork-fold';
import { called } from './migration-fork-index';
import {
  type Applied,
  type Fold,
  type HeldView,
  has,
  holderAt,
  isAt,
  isOld,
  key,
  type Named,
  type PartKind,
  type Place,
  partKey,
  pathOf,
  putTable,
  putView,
  unclaim,
  viewsOf,
} from './migration-fork-state';
import { spelledAlike } from './sql-tokens';

export const byName = <T extends Named>(a: T, b: T): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

const SAYS = [
  ...['dataType', 'nullable', 'columns', 'unique', 'where', 'expression', 'create', 'statement'],
  ...['include', 'referencedTable', 'referencedColumns', 'onDelete'],
];
const SQL = new Set(['where', 'expression', 'create', 'statement']);

/**
 * What of a thing says it is another than it was: not its place, nor a key that only one version of the
 * CLI writes, nor how its SQL is spelled.
 */
export function shapeOf(item: Named): string {
  const said = item as Partial<Record<string, unknown>>;
  const shape = Object.fromEntries(SAYS.map((field) => [field, said[field] ?? null]));
  return JSON.stringify(shape, (field, each: unknown) => {
    // An index's key that is an expression stands in parentheses.
    const isSql = typeof each === 'string' && (SQL.has(field) || each.startsWith('('));
    return isSql ? spelledAlike(each) : each;
  });
}

/** How a sidecar's table or view stands to the one that is held. */
interface Stand {
  readonly at: Place;
  readonly own: string;
  /** Made by this migration: all of it is as its sidecar says. */
  readonly isNew: boolean;
  /** Its `create … if not exists` found another's here: nothing of it was made. */
  readonly isBehind: boolean;
}

const standOf = (up: Applied, own: string, at: Place): Stand => {
  const isNew = up.made.has(own);
  return { at, own, isNew, isBehind: !isNew && up.skipped.has(own) };
};

/** Whether a table or a view of the sidecar that is not held is behind, or its name is another's. */
const isLeft = (fold: Fold, up: Applied, { at, isBehind }: Stand, own: string): boolean =>
  isBehind || isOld(fold, up, own) || holderAt(fold, at) !== undefined;

/** Whether a part of the sidecar that is not held is there: made by a statement, or by one not read. */
function isThere(fold: Fold, up: Applied, stand: Stand, kind: PartKind, name = ''): boolean {
  const { at, isNew, isBehind } = stand;
  const own = partKey(kind, at, name);
  if (isNew || up.made.has(own)) return true;
  // A constraint that its statement does not name is any of those that were not there.
  const isLoose = kind !== 'column' && up.made.has(partKey('constraint', at));
  return !isBehind && !up.skipped.has(own) && (isLoose || !isOld(fold, up, own));
}

/** Whether what is held is described by the sidecar: not where that is of before a change to it. */
const isTold = (fold: Fold, up: Applied, { isBehind }: Stand, own: string): boolean =>
  up.made.has(own) || !(isBehind || up.skipped.has(own) || fold.settled.has(own));

/** Its own statement found one there, and its sidecar has another: told of it, and of each after it. */
function settle(fold: Fold, up: Applied, own: string, isSame: boolean): void {
  if (isSame || up.isUnread || fold.settled.has(own)) return;
  fold.settled.set(own, fold.recordedBy.get(own) ?? '');
}

/** What its own `create table if not exists` would have made, had it not found that table there. */
function neverMade(fold: Fold, up: Applied, { own, isBehind }: Stand, part: string): void {
  const first = fold.recordedBy.get(own);
  if (!isBehind || up.isUnread || first === undefined || fold.gone.has(part)) return;
  fold.gone.set(part, first);
}

/** The parts of one kind: those that are held, as they are described by now, and those that are new. */
function merged<T extends Named>(
  fold: Fold,
  up: Applied,
  stand: Stand,
  kind: PartKind,
  held: readonly T[],
  stated: readonly T[],
  rest: readonly T[] = stated,
): readonly T[] {
  const ownOf = (name: string): string => partKey(kind, stand.at, name);
  const statedAs = new Map(stated.map((item) => [item.name, item]));
  const heldNames = new Set(held.map((item) => item.name));
  const given = new Set(up.named.values());
  const kept = held.map((item) => {
    const own = ownOf(item.name);
    const said = up.named.has(own) ? undefined : statedAs.get(item.name);
    if (said === undefined || isTold(fold, up, stand, own)) return said ?? item;
    const isSame = !(stand.isBehind || up.skipped.has(own)) || shapeOf(item) === shapeOf(said);
    settle(fold, up, own, isSame);
    return item;
  });
  const added = stated.flatMap((item): readonly T[] => {
    const said = up.named.get(ownOf(item.name));
    const name = said?.split('\0')[2] ?? item.name;
    // The name is a new one's here: what had it when this was written is gone.
    if (heldNames.has(name) || (said === undefined && given.has(ownOf(name)))) return [];
    const isMade = stand.isNew || up.made.has(ownOf(name)) || rest.includes(item);
    const holder = kind === 'index' ? holderAt(fold, { ...stand.at, name }) : undefined;
    const isFree = holder === undefined || isAt(holder.owner, stand.at);
    if (!isMade || !isFree || !isThere(fold, up, stand, kind, name)) {
      neverMade(fold, up, stand, ownOf(name));
      return [];
    }
    return [name === item.name ? item : called(item, name)];
  });
  for (const { name } of added) {
    if (fold.gone.delete(ownOf(name))) fold.settled.set(ownOf(name), up.id);
  }
  // As the sidecar has them, which is as the entity declares them: by name, each table of a merged fork
  // "changed", and changed back in the migration after it. One it has not stands before the part it stood
  // before, or at the end.
  const places = new Map(stated.map(({ name }, at) => [name, at]));
  let next = places.size;
  for (const { name } of kept.toReversed()) {
    const place = places.get(name);
    if (place === undefined) places.set(name, next - 0.5);
    else next = place;
  }
  const placeOf = ({ name }: T): number => places.get(name) ?? places.size;
  return [...kept, ...added].sort((a, b) => placeOf(a) - placeOf(b));
}

/** In the sidecar's order where it has the same ones, else dense and alphabetical, as `snapshotOf`. */
function inOrder(
  columns: readonly ColumnDescription[],
  stated: readonly ColumnDescription[],
): readonly ColumnDescription[] {
  const isSame = columns.length === stated.length && columns.every(({ name }) => has(stated, name));
  return isSame
    ? stated.map((each) => ({
        ...(columns.find(({ name }) => name === each.name) ?? each),
        position: each.position,
      }))
    : [...columns].sort(byName).map((column, index) => ({ ...column, position: index + 1 }));
}

function primaryKeyOf(
  fold: Fold,
  up: Applied,
  stand: Stand,
  held: readonly string[],
  stated: readonly string[],
): readonly string[] {
  const own = partKey('primary key', stand.at);
  if (held.length === 0 && stated.length > 0) {
    if (!isThere(fold, up, stand, 'primary key')) {
      neverMade(fold, up, stand, own);
      return held;
    }
    fold.gone.delete(own);
    return stated;
  }
  if (stand.isBehind) settle(fold, up, own, `${held}` === `${stated}`);
  // A sidecar that has none may be of before it was made.
  return isTold(fold, up, stand, own) && (stated.length > 0 || up.made.has(own)) ? stated : held;
}

function overlayTable(fold: Fold, up: Applied, stated: TableDescription): void {
  const own = key('table', stated);
  const found = fold.tables.get(pathOf(stated));
  const stand = standOf(up, own, stated);
  if (found === undefined && !stand.isNew && isLeft(fold, up, stand, own)) return;
  const none = { ...stated, columns: [], primaryKey: [], indexes: [], foreignKeys: [] };
  const held = found ?? withChecks(none);
  // With all that hung off it: the other branch's sidecar still records the CHECK, the index and the
  // key of a column this chain dropped or renamed, and the next diff would drop each a second time.
  const rest = stated.columns
    .filter(({ name }) => !has(held.columns, name) && !isThere(fold, up, stand, 'column', name))
    .reduce((table, column) => dropColumn(table, column.name), stated);
  const part = <T extends Named>(
    kind: PartKind,
    of: (table: TableDescription) => readonly T[],
  ): readonly T[] => merged(fold, up, stand, kind, of(held), of(stated), of(rest));
  fold.gone.delete(own);
  const columns = part('column', (each) => each.columns);
  const checks = part('constraint', (each) => each.checks ?? []);
  const table = {
    ...stated,
    columns: inOrder(columns, stated.columns),
    primaryKey: primaryKeyOf(fold, up, stand, held.primaryKey, rest.primaryKey),
    indexes: part('index', (each) => each.indexes),
    foreignKeys: part('constraint', (each) => each.foreignKeys),
  };
  putTable(fold, withChecks(table, checks));
}

function overlayView(fold: Fold, up: Applied, stated: HeldView): void {
  const own = key('view', stated);
  const found = fold.views.get(pathOf(stated));
  const stand = standOf(up, own, stated);
  if (found === undefined && !stand.isNew && isLeft(fold, up, stand, own)) return;
  fold.gone.delete(own);
  const held = found ?? { ...stated, indexes: [] };
  if (stand.isBehind) settle(fold, up, own, shapeOf(held) === shapeOf(stated));
  const indexes = merged(fold, up, stand, 'index', held.indexes, stated.indexes);
  putView(fold, { ...(isTold(fold, up, stand, own) ? stated : held), indexes });
}

/** The first sidecar to have each thing of the chain. */
function record(fold: Fold, id: string): void {
  const recorded = (at: string): void => {
    if (!fold.recordedBy.has(at)) fold.recordedBy.set(at, id);
  };
  for (const [name, { kind }] of fold.names) recorded(`${kind}\0${name}\0`);
  for (const table of fold.tables.values()) {
    for (const [kind, name] of partsOf(table)) recorded(partKey(kind, table, name));
    for (const { name } of table.indexes) {
      fold.indexedOn.set(partKey('index', table, name), table.name);
    }
  }
}

export function overlay(fold: Fold, up: Applied): void {
  unclaim(fold);
  for (const table of up.snapshot.tables) overlayTable(fold, up, table);
  for (const view of viewsOf(up.snapshot)) overlayView(fold, up, view);
  record(fold, up.id);
}

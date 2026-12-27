// Single responsibility: what the fold of a migration chain holds, and the one namespace every create,
// rename and unnamed build asks: in one schema, what has a name. Tables, views and names are written
// here together, so that they cannot tell different stories. `migration-fork-fold.ts` applies events.

import { mayBeConstraintBacked } from './index-ddl';
import type { SchemaDescription, TableDescription, ViewDescription } from './introspect';
import type { ForkCollision, ForkNameKind, ForkUnresolvedIndex } from './migration-fork';
import { forkEventsOf, type Name, type RelationKind } from './migration-fork-sql';

/** Where a relation is: two schemas may each have a table of one name. */
export interface Place {
  readonly schema: string;
  readonly name: string;
}

/** What has a name: a table, a view, or an index, of the table or view that owns it. */
export interface Holder {
  readonly kind: RelationKind;
  readonly owner: Place;
  /** By a statement of the `up` that is applied: no sidecar has it yet. */
  readonly isSaid?: boolean;
}

export type Named = { readonly name: string };
export const has = (items: readonly Named[] | undefined, name: string): boolean =>
  items?.some((item) => item.name === name) === true;

export interface HeldView extends Place {
  readonly materialized: boolean;
  readonly create: string;
  /** Of a materialized one: each `create index`, by the name it gives. */
  readonly indexes: readonly { readonly name: string; readonly statement: string }[];
}

/** The view as the fold has it. Its schema is in its statement, or the one its sidecar describes. */
function heldView(view: ViewDescription, snapshot: SchemaDescription): HeldView {
  const [create = '', ...rest] = view.create;
  return {
    schema: forkEventsOf(create)[0]?.at.schema ?? snapshot.tables[0]?.schema ?? 'public',
    name: view.name,
    materialized: view.materialized === true,
    create,
    indexes: rest.flatMap((statement) =>
      forkEventsOf(statement).flatMap((event) =>
        event.op === 'create-index' && event.name !== undefined
          ? [{ name: event.name, statement }]
          : [],
      ),
    ),
  };
}

export const viewsOf = (snapshot: SchemaDescription): readonly HeldView[] =>
  (snapshot.views ?? []).map((view) => heldView(view, snapshot));

export type Relation = TableDescription | HeldView;
export const kindOf = (of: Relation): 'table' | 'view' => ('create' in of ? 'view' : 'table');
export const relationsOf = (snapshot: SchemaDescription): readonly Relation[] => [
  ...snapshot.tables,
  ...viewsOf(snapshot),
];

/** The migration whose `up` is applied. */
export interface Applied {
  readonly id: string;
  readonly snapshot: SchemaDescription;
  /** Made by a statement of its own: its sidecar describes it, whatever the chain held before. */
  readonly made: Set<string>;
  /** Made by none, though its sidecar has it: `create … if not exists` found another's here. */
  readonly skipped: Set<string>;
  /** Whether each index of its sidecar is a unique one, by its key. */
  readonly indexes: ReadonlyMap<string, boolean>;
  /** The key that an unnamed index of its sidecar has here, by its key there. */
  readonly named: Map<string, string>;
  /** A block took away what is not read: no name is certain to be there, or gone, after it. */
  isUnread: boolean;
}

export interface Fold {
  readonly tables: Map<string, TableDescription>;
  readonly views: Map<string, HeldView>;
  /** Tables, views, their indexes and the indexes behind their constraints: one namespace a schema. */
  readonly names: Map<string, Holder>;
  /** The schemas the chain's sidecars speak of. */
  readonly schemas: ReadonlySet<string>;
  /** The first sidecar to record each thing, `''` once it is in doubt whether that is there. */
  readonly recordedBy: Map<string, string>;
  /** The table each index is on, or was: no statement but its build says that. */
  readonly indexedOn: Map<string, string>;
  /** What an `up` took away or renamed and no later one made again, by the migration that did. */
  readonly gone: Map<string, string>;
  /**
   * What is no more as it was first recorded, by the migration whose statement made it anew: a
   * sidecar that says otherwise is behind. `''` where it only followed a rename.
   */
  readonly settled: Map<string, string>;
  readonly collisions: ForkCollision[];
  /** Bare-name index drops and renames more than one schema could mean: no merge can pick one. */
  readonly unresolved: ForkUnresolvedIndex[];
}

export type PartKind = 'column' | 'constraint' | 'primary key' | 'index';

export const pathOf = ({ schema, name }: Place): string => `${schema}\0${name}`;
export const isAt = (a: Place, b: Place): boolean => a.schema === b.schema && a.name === b.name;
export const holderAt = (fold: Fold, at: Place): Holder | undefined => fold.names.get(pathOf(at));

/** A relation's key is its kind and its place. */
export const key = (kind: RelationKind, at: Place): string => `${kind}\0${pathOf(at)}\0`;
/** A part's has its name in its table after that; an index is in the schema, whichever table it is on. */
export const partKey = (kind: PartKind, { schema, name: of }: Place, name = ''): string =>
  kind === 'index' ? key(kind, { schema, name }) : `${kind}\0${schema}\0${of}\0${name}`;

const namesOf = (held: Place & { readonly indexes: readonly Named[] }): readonly string[] =>
  [held, ...held.indexes].map(({ name }) => pathOf({ schema: held.schema, name }));

/** `at` has a holder that only a statement says so far: the next one of the same `up` asks for it. */
export const claimFor = (fold: Fold, at: Place, holder: Holder): unknown =>
  fold.names.set(pathOf(at), { ...holder, isSaid: true });

/** What only a statement said to have a name has it no more: its sidecar says what does. */
export function unclaim(fold: Fold): void {
  for (const [at, { isSaid }] of fold.names) if (isSaid === true) fold.names.delete(at);
}

/** `held` in place of what it was, with its name and its indexes'. */
function put<T extends Relation>(
  fold: Fold,
  kind: 'table' | 'view',
  all: Map<string, T>,
  held: T,
): void {
  const owner = { schema: held.schema, name: held.name };
  const own = pathOf(owner);
  const isOwn = (at: string): boolean => isAt(fold.names.get(at)?.owner ?? owner, owner);
  const was = all.get(own);
  for (const at of was === undefined ? [] : namesOf(was)) if (isOwn(at)) fold.names.delete(at);
  // Two of one name are told by who asks for it: the first goes on having it.
  for (const at of namesOf(held)) {
    if (isOwn(at)) fold.names.set(at, { kind: at === own ? kind : 'index', owner });
  }
  all.set(own, held);
}
export const putTable = (fold: Fold, table: TableDescription): void =>
  put(fold, 'table', fold.tables, table);
export const putView = (fold: Fold, view: HeldView): void => put(fold, 'view', fold.views, view);

/** The relation at `at` is there no more, nor what is on it, nor any of their names. */
export function takeRelation(fold: Fold, at: Place): void {
  for (const [name, { owner }] of fold.names) if (isAt(owner, at)) fold.names.delete(name);
  fold.tables.delete(pathOf(at));
  fold.views.delete(pathOf(at));
}

/** The names of the relation at `at` are of the one at `to`, which has another and nothing else yet. */
export function moveNames(fold: Fold, at: Place, to: Place): void {
  for (const [name, holder] of [...fold.names]) {
    if (!isAt(holder.owner, at)) continue;
    fold.names.delete(name);
    fold.names.set(holder.kind === 'index' ? name : pathOf(to), { ...holder, owner: to });
  }
  fold.tables.delete(pathOf(at));
  fold.views.delete(pathOf(at));
}

/** `at` is there no more, by the hand of the migration that is applied. */
export function forget(fold: Fold, up: Applied, at: string): void {
  fold.gone.set(at, up.id);
  up.made.delete(at);
}

/** `at` is there by a statement of the migration that is applied: again, if it was before. */
export function make(fold: Fold, up: Applied, at: string): void {
  if (fold.gone.delete(at)) fold.settled.set(at, up.id);
  up.made.add(at);
  up.skipped.delete(at);
}

/** The old name is gone, the new one is there, and what is said of the old one is said of the new. */
export function moveKey(fold: Fold, up: Applied, from: string, to: string): void {
  for (const said of [fold.recordedBy, fold.settled]) {
    const by = said.get(from);
    if (by !== undefined) said.set(to, by);
  }
  for (const has of [up.made, up.skipped]) if (has.has(from)) has.add(to);
  for (const [stated, here] of up.named) {
    // One that its own sidecar has another name for is not what the statement renamed there.
    if (here === from && stated === from) up.named.delete(stated);
    else if (here === from) up.named.set(stated, to);
  }
  forget(fold, up, from);
  if (fold.gone.delete(to)) fold.settled.set(to, up.id);
}

/** What was not there to be renamed is as gone under the new name, though its own sidecar has it. */
export function staysGone(fold: Fold, from: string, to: string): void {
  const by = fold.gone.get(from);
  if (by !== undefined) fold.gone.set(to, by);
}

/** Whether a sidecar that has `at` is behind the chain: another migration took that away. */
export function isOld(fold: Fold, up: Applied, at: string): boolean {
  const by = fold.gone.get(at);
  return by !== undefined && by !== up.id;
}

interface Thing {
  readonly kind: ForkNameKind;
  readonly table: string;
  readonly name: string;
}

function collide(fold: Fold, up: Applied, of: Thing, first: string | undefined, missing?: true) {
  // A migration runs on its own branch: what it does twice, or not at all, is not read right.
  if (up.isUnread || first === undefined || first === up.id) return;
  const { kind, table, name } = of;
  const where = kind === 'index' || kind === 'view' ? 'table' : 'column';
  const entry: ForkCollision = {
    ...(kind === 'table' || kind === 'column' ? { kind } : { kind: where, is: kind }),
    ...{ table, name, first, again: up.id },
    ...(missing === undefined ? {} : { missing }),
  };
  // Said once of each migration, however many of its statements it is true of.
  const said = JSON.stringify(entry);
  if (!fold.collisions.some((each) => JSON.stringify(each) === said)) fold.collisions.push(entry);
}

/** That a name has a holder already: Postgres refuses to give it again, and the merge does too. */
export const taken = (fold: Fold, up: Applied, of: Thing, at: string): void =>
  collide(fold, up, of, fold.recordedBy.get(at) || undefined);

/** The same of a relation, whatever has the name. */
export const relationTaken = (fold: Fold, up: Applied, { kind, owner }: Holder, at: Place): void =>
  taken(fold, up, { kind, table: owner.name, name: at.name }, key(kind, at));

/**
 * That the migration needs what another took away. Only of what a sidecar recorded: a table that
 * each of two migrations makes for itself and drops is nobody else's.
 */
export const missing = (fold: Fold, up: Applied, of: Thing, at: string): void =>
  collide(fold, up, of, fold.recordedBy.has(at) ? fold.gone.get(at) : undefined, true);

/**
 * Which of a table's constraints has `name`, each of them once. The index of a UNIQUE or a primary
 * key is one under its own name, where no CHECK and no foreign key has that: any other index of the
 * name is nobody's.
 */
export function constraintAt(
  table: TableDescription | undefined,
  name: string,
): 'check' | 'foreign key' | 'index' | undefined {
  if (table === undefined) return undefined;
  if (has(table.checks, name)) return 'check';
  if (has(table.foreignKeys, name)) return 'foreign key';
  const backs = table.indexes.filter((index) => index.primary || mayBeConstraintBacked(index));
  return has(backs, name) ? 'index' : undefined;
}

/** Where a bare name is made: `public`, which the default search path reads first. */
export function homeOf({ schemas }: Fold): string {
  const [only = 'public'] = schemas;
  return schemas.size > 1 ? 'public' : only;
}

/** What has the name of a table or a view that is made at `at`, which its sidecar has then or not. */
export function madeAt(
  fold: Fold,
  up: Applied,
  kind: 'table' | 'view',
  { at: { schema, name }, guarded }: { readonly at: Name; readonly guarded: boolean },
): { readonly at: Place; readonly holder: Holder | undefined } {
  const at = { schema: schema ?? homeOf(fold), name };
  const holder = holderAt(fold, at);
  if (holder === undefined) {
    make(fold, up, key(kind, at));
    claimFor(fold, at, { kind, owner: at });
  } else {
    up.skipped.add(key(kind, at));
    // A bare name that its own sidecar does not have there is made in another schema.
    const isKnown = schema !== undefined || isStated(up.snapshot, at);
    if (!guarded && isKnown) relationTaken(fold, up, holder, at);
  }
  return { at, holder };
}

/**
 * The relation `name` means. One with its schema is that one, unless no sidecar speaks of that schema:
 * they name another, and what they hold under the name is meant. A bare one is the home schema's, else
 * the only one there is; of several, the one its own sidecar has no more; else it is not known:
 * `undefined`. One that is nowhere is where it was taken from. One that only another schema has is that,
 * unless its own sidecar says nothing was taken away there, or renamed `to` its new name.
 */
export function placeOf(
  fold: Fold,
  up: Applied,
  { schema, name }: Name,
  { asks = false, takes = false, to = '' } = {},
): Place | undefined {
  if (schema !== undefined && fold.schemas.has(schema)) return { schema, name };
  const home = homeOf(fold);
  const all = [...new Set([home, ...fold.schemas])].map((each) => ({ schema: each, name }));
  const there = all.filter((at) => holderAt(fold, at) !== undefined);
  const [first = { schema: home, name }] = there;
  if (there.length === 0) {
    const isGone = (at: Place) => RELATIONS.some((kind) => fold.gone.has(key(kind, at)));
    return all.find(isGone) ?? first;
  }
  if (first.schema === home && !asks) return first;
  const lost = there.filter((at) => !isStated(up.snapshot, at));
  const isMoved = to === '' || isStated(up.snapshot, { ...first, name: to });
  const isKept = !lost.includes(first) || !isMoved;
  if (schema !== undefined && asks && isKept) return { schema, name };
  if (first.schema === home) return first;
  if (there.length === 1) return takes && isKept ? { schema: home, name } : first;
  return lost.length === 1 ? lost[0] : undefined;
}

export const RELATIONS: readonly RelationKind[] = ['table', 'index', 'view'];

export const isStated = (snapshot: SchemaDescription, at: Place): boolean =>
  relationsOf(snapshot).some((each) => namesOf(each).includes(pathOf(at)));

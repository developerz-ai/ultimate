// Single responsibility: what the fold of a migration chain holds, and what it can be asked: who has a
// name in the namespace Postgres looks it up in, which migration took one away. The collisions it
// answers with are written here too. `migration-fork-fold.ts` applies the events.

import { mayBeConstraintBacked } from './index-ddl';
import type { TableDescription, ViewDescription } from './introspect';
import type { ForkCollision, ForkNameKind, ForkUnresolvedIndex } from './migration-fork';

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
   * What an `up` removed or renamed, by the migration that did. An index is keyed by its schema and name
   * (unique per schema, and `drop index` names no table; an unqualified drop of a name no table
   * holds is schema `''`), and its own migration's sidecar may still record it — rebuilt by a
   * `create` in a later concurrent step — so only a LATER sidecar is held to it.
   */
  readonly gone: Map<string, string>;
  /**
   * What a name that a rename took away is called now. `gone` has the old name too, until something
   * else is made under it: then this is what tells a sidecar of the first from one of the second.
   */
  readonly became: Map<string, string>;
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

export const key = (kind: ForkNameKind, table: string, name: string): string =>
  `${kind}\0${table}\0${name}`;

/** An index's `gone` key: its schema and name, since `drop index` names no table. */
export const indexKey = (schema: string | undefined, name: string): string =>
  key('index', schema ?? '', name);

/** Which migration dropped the index `name` of a table in `schema`, if one did. */
export const indexDroppedBy = (fold: Fold, schema: string, name: string): string | undefined =>
  fold.gone.get(indexKey(schema, name)) ?? fold.gone.get(indexKey(undefined, name));

/** Whether a relation in `held` is in `schema`: an unqualified name, any schema. */
export const inSchema = (
  held: { readonly schema?: string | undefined },
  schema: string | undefined,
) => schema === undefined || held.schema === undefined || held.schema === schema;

export interface Holder {
  readonly kind: ForkNameKind;
  readonly table: string;
}

/** What has `name` in `schema`: tables, views and indexes share one namespace there. */
export function relationAt(
  fold: Fold,
  schema: string | undefined,
  name: string,
): Holder | undefined {
  for (const table of fold.tables.values()) {
    if (!inSchema(table, schema)) continue;
    if (table.name === name) return { kind: 'table', table: name };
    if (table.indexes.some((index) => index.name === name)) {
      return { kind: 'index', table: table.name };
    }
  }
  if (fold.views.has(name) && inSchema({ schema: fold.viewSchemas.get(name) }, schema)) {
    return { kind: 'view', table: name };
  }
  for (const index of fold.built.values()) {
    if (index.name === name && inSchema(index, schema))
      return { kind: 'index', table: index.table };
  }
  return undefined;
}

/**
 * Which of a table's constraints has `name`, each of them once. The index of a UNIQUE or a primary
 * key is one under its own name, where no CHECK and no foreign key has that: any other index of the
 * name is nobody's.
 */
export function constraintAt(
  table: TableDescription | undefined,
  name: string,
): Holder | undefined {
  if (table === undefined) return undefined;
  const has = (items: readonly { readonly name: string }[] = []): boolean =>
    items.some((item) => item.name === name);
  if (has(table.checks)) return { kind: 'check', table: table.name };
  if (has(table.foreignKeys)) return { kind: 'foreign key', table: table.name };
  return has(table.indexes.filter((index) => index.primary || mayBeConstraintBacked(index)))
    ? { kind: 'index', table: table.name }
    : undefined;
}

export const columnAt = (fold: Fold, table: string, column: string): Holder | undefined =>
  fold.tables.get(table)?.columns.some((each) => each.name === column) === true
    ? { kind: 'column', table }
    : undefined;

export function mapTables(fold: Fold, change: (table: TableDescription) => TableDescription): void {
  for (const [name, table] of fold.tables) fold.tables.set(name, change(table));
}

type Said = Omit<ForkCollision, 'kind' | 'is' | 'table'> & Holder;

const collide = (fold: Fold, { kind, ...rest }: Said): void => {
  const entry: ForkCollision =
    kind === 'table' || kind === 'column'
      ? { kind, ...rest }
      : { kind: kind === 'index' || kind === 'view' ? 'table' : 'column', is: kind, ...rest };
  // Said once of each migration, however many of its statements it is true of.
  const said = JSON.stringify(entry);
  if (!fold.collisions.some((each) => JSON.stringify(each) === said)) fold.collisions.push(entry);
};

/** Whether `name` has a holder already: Postgres refuses to give it again, and the merge does too. */
export function isTaken(
  fold: Fold,
  by: Holder | undefined,
  name: string,
  again: string,
): by is Holder {
  if (by === undefined) return false;
  const first = fold.recordedBy.get(key(by.kind, by.table, name)) ?? again;
  collide(fold, { ...by, name, first, again });
  return true;
}

/**
 * What migration `again` needs, and `first` took away, if one did. Only of what a sidecar recorded: a
 * table that each of two migrations makes for itself and drops is nobody else's.
 */
export function needs(
  fold: Fold,
  { kind, table }: Holder,
  name: string,
  first: string | undefined,
  again: string,
): void {
  const kinds = kind === 'constraint' ? (['check', 'foreign key', 'index'] as const) : [kind];
  const isRecorded = kinds.some((each) => fold.recordedBy.has(key(each, table, name)));
  if (first === undefined || !isRecorded) return;
  collide(fold, { kind, table, name, first, again, missing: true });
}

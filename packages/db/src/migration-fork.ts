// Single responsibility: is this migration chain two branches' work merged side by side, and what
// schema does it really build? No database: the sidecars and the `up` text answer it.
//
// `x db gen` diffs against the newest sidecar, so two branches generated from one parent each write
// a sidecar that has never heard of the other's work. Every `.sql` stays valid; only the newest
// sidecar is wrong. Taking it at its word made `drift` ask for a second `create table`.
//
// In doubt there is no collision: a chain that runs and is refused is an outage, and one that cannot
// run is named by the statement that stops it. Of a bare name that is not where it is expected, or of
// what a block may have done, the newest sidecar is believed (`migration-fork-oracle.live.test.ts`).

import type { SchemaDescription } from './introspect';
import { apply, dropColumn } from './migration-fork-fold';
import { describedView, indexesOf } from './migration-fork-index';
import { byName, overlay } from './migration-fork-overlay';
import { forkEventsOf } from './migration-fork-sql';
import {
  type Applied,
  type Fold,
  isAt,
  key,
  type Named,
  type PartKind,
  partKey,
  pathOf,
  type Relation,
  relationsOf,
} from './migration-fork-state';
import type { Migration } from './migration-ledger';

export type ForkObjectKind = 'table' | 'column' | 'index' | 'foreign key' | 'check' | 'view';
/** A constraint too, by its name alone: `drop constraint` does not say which it is. */
export type ForkNameKind = ForkObjectKind | 'constraint';

/** Built by the chain, missing from the newest sidecar. */
export interface ForkLoss {
  readonly kind: ForkObjectKind;
  readonly table: string;
  readonly name: string;
  readonly recordedBy: string;
}

/** Dropped by the chain, still in the newest sidecar. */
export interface ForkStale {
  /** Where the name lives: among the schema's tables, or within one of them. */
  readonly kind: 'table' | 'column';
  /** What has it, where that is a view or a constraint. */
  readonly is?: ForkNameKind | undefined;
  readonly table: string;
  readonly name: string;
  readonly droppedBy: string;
}

/** An index the chain dropped and no later `create index` rebuilt, still in the newest sidecar. */
export interface ForkStaleIndex {
  readonly table: string;
  readonly name: string;
  readonly droppedBy: string;
}

/** A bare-name `drop index` or `alter index` that more than one schema's index could answer. */
export interface ForkUnresolvedIndex {
  readonly name: string;
  /** The migration whose `up` names it. */
  readonly by: string;
}

/**
 * One name created twice with no guard, or renamed to where the other has it: `again` fails on any
 * database that ran `first`.
 */
export interface ForkCollision {
  /** Where the name lives: among the schema's tables, views and indexes, or within one table. */
  readonly kind: 'table' | 'column';
  /** What has it, where that is neither a table nor a column. */
  readonly is?: ForkNameKind | undefined;
  readonly table: string;
  readonly name: string;
  readonly first: string;
  readonly again: string;
  /** The other way round: what `again` needs is what `first` dropped, or renamed. */
  readonly missing?: true | undefined;
}

export interface MigrationFork {
  readonly newest: string;
  /** What the chain builds: the sidecar the newest migration should have written. */
  readonly merged: SchemaDescription;
  readonly lost: readonly ForkLoss[];
  readonly stale: readonly ForkStale[];
  /** Always set by `migrationFork`; optional so a `MigrationFork` built before it still types. */
  readonly staleIndexes?: readonly ForkStaleIndex[];
  /** Set by `migrationFork` when non-empty: a merge cannot tell which index these statements drop. */
  readonly unresolvedIndexes?: readonly ForkUnresolvedIndex[];
  readonly collisions: readonly ForkCollision[];
}

/**
 * What of a thing says it is another than it was: not its place, nor a key that only one version of the
 * CLI writes, nor how Postgres spells an expression.
 */
function shapeOf(item: Named): string {
  const says = [
    ...['dataType', 'nullable', 'columns', 'unique', 'where', 'expression', 'create'],
    ...['referencedTable', 'referencedColumns', 'onDelete'],
  ];
  return JSON.stringify(
    says.map((each) => (item as Partial<Record<string, unknown>>)[each] ?? null),
  )
    .replace(/\\"|[()\s]/g, '')
    .toLowerCase();
}

const kindOf = (of: Relation): 'table' | 'view' => ('create' in of ? 'view' : 'table');

/** Everything that hangs on a table or a view, by its kind and its key in the fold. */
function partsIn(of: Relation) {
  const part = (kind: ForkObjectKind, on: PartKind, items: readonly Named[] = []) =>
    items.map((item) => ({ kind, item, name: item.name, at: partKey(on, of, item.name) }));
  const indexes = part('index', 'index', of.indexes);
  return 'create' in of
    ? indexes
    : [
        ...part('column', 'column', of.columns),
        ...indexes,
        ...part('foreign key', 'constraint', of.foreignKeys),
        ...part('check', 'constraint', of.checks),
      ];
}

/** Its name where one is known: a sidecar that names no index of a primary key says the key alone. */
const isKeyNamed = (of: Relation): boolean =>
  of.indexes.some((index) => 'primary' in index && index.primary);

/** What the chain builds and the newest sidecar omits, or has as it was before it was made anew. */
function lostFrom(fold: Fold, last: Applied): readonly ForkLoss[] {
  const lost: ForkLoss[] = [];
  const compare = (part: Omit<ForkLoss, 'recordedBy'>, at: string, held: Named, stated?: Named) => {
    // Its own statement found another's under the name, and made none.
    const by = last.skipped.has(at) || stated === undefined ? fold.recordedBy : fold.settled;
    const recordedBy = by.get(at) ?? '';
    const isBehind = recordedBy !== '' && recordedBy !== last.id;
    const isSame = stated !== undefined && shapeOf(held) === shapeOf(stated);
    if (stated === undefined || (isBehind && !isSame)) lost.push({ ...part, recordedBy });
  };
  const stated = relationsOf(last.snapshot);
  const held = [
    ...[...fold.tables.values()].sort(byName),
    ...[...fold.views.values()].sort(byName),
  ];
  for (const of of held) {
    const { name } = of;
    const kind = kindOf(of);
    const own = stated.find((each) => isAt(each, of) && kindOf(each) === kind);
    const isAnew = kind === 'view' && own !== undefined;
    if (own === undefined || isAnew) compare({ kind, table: name, name }, key(kind, of), of, own);
    if (own === undefined) continue;
    const said = new Map(partsIn(own).map((part) => [`${part.kind} ${part.name}`, part.item]));
    for (const part of partsIn(of)) {
      const loss = { kind: part.kind, table: name, name: part.name };
      compare(loss, part.at, part.item, said.get(`${part.kind} ${part.name}`));
    }
    const recordedBy = fold.settled.get(partKey('primary key', of)) ?? '';
    const isTold = 'create' in of || 'create' in own || of.primaryKey.length === 0;
    if (isTold || isKeyNamed(of) || recordedBy === '' || recordedBy === last.id) continue;
    const [there, here] = [own, of].map((each) => String(each.primaryKey));
    if (there === here) continue;
    lost.push({ kind: 'index', table: name, name: `${name}_pkey`, recordedBy });
  }
  return lost;
}

/**
 * What the newest sidecar has and another migration took away, or never made. The dropping one's own may
 * record its constraint, its view or its index: a later step makes it again.
 */
function staleFrom(fold: Fold, last: Applied) {
  const stale: ForkStale[] = [];
  const staleIndexes: ForkStaleIndex[] = [];
  const { id, snapshot, skipped, isUnread } = last;
  for (const stated of relationsOf(snapshot)) {
    const kind = kindOf(stated);
    const own = key(kind, stated);
    const held = kind === 'view' ? fold.views.get(pathOf(stated)) : fold.tables.get(pathOf(stated));
    const { name: table } = stated;
    if (held === undefined) {
      const droppedBy = fold.gone.get(own);
      if (droppedBy === undefined || (kind === 'view' && droppedBy === id)) continue;
      const is = kind === 'view' ? { is: kind } : {};
      stale.push({ kind: 'table', ...is, table, name: table, droppedBy });
      continue;
    }
    // Its own `create table if not exists` found that one there: what only it has was never made.
    const first = skipped.has(own) && !isUnread ? fold.recordedBy.get(own) : undefined;
    const isHeld = new Set(partsIn(held).map((part) => part.at));
    let left: Relation = stated;
    for (const { kind: of, name, at } of partsIn(stated)) {
      const gone = fold.gone.get(at);
      const isOwn = gone === id && of !== 'column';
      const droppedBy = isHeld.has(at) || isOwn ? undefined : (gone ?? first);
      // What hung on a column went with it, and is not told a second time.
      if (droppedBy === undefined || !partsIn(left).some((part) => part.at === at)) continue;
      if (of === 'index') staleIndexes.push({ table, name, droppedBy });
      else if (of !== 'column')
        stale.push({ kind: 'column', is: 'constraint', table, name, droppedBy });
      else {
        stale.push({ kind: 'column', table, name, droppedBy });
        if (!('create' in left)) left = dropColumn(left, name);
      }
    }
    const droppedBy = fold.gone.get(partKey('primary key', stated));
    if (droppedBy === undefined || droppedBy === id || 'create' in left || isKeyNamed(left))
      continue;
    if (left.primaryKey.length === 0) continue;
    stale.push({ kind: 'column', is: 'constraint', table, name: `${table}_pkey`, droppedBy });
  }
  return { stale, staleIndexes };
}

const emptyFold = (schemas: ReadonlySet<string>): Fold => ({
  tables: new Map(),
  views: new Map(),
  names: new Map(),
  schemas,
  recordedBy: new Map(),
  gone: new Map(),
  settled: new Map(),
  collisions: [],
  unresolved: [],
});

/**
 * The fork in `migrations`, or `undefined` for a chain that agrees with itself.
 *
 * A fold over the chain: every `up` does what it does to what is held by then, and every sidecar adds
 * what it alone knows. What survives is what a replay builds, so it needs no record of which branch
 * wrote what, and a loss a later sidecar restored is no loss. A migration with no sidecar was written
 * by hand and may do anything, so what earlier sidecars claim ends there. A newest one with no sidecar
 * is `X_MIGRATION_SNAPSHOT_MISSING`'s, and answers `undefined` here.
 */
export function migrationFork(migrations: readonly Migration[]): MigrationFork | undefined {
  const ordered = [...migrations].sort((a, b) => (a.id < b.id ? -1 : 1));
  const newest = ordered.at(-1);
  if (newest?.snapshot === undefined) return undefined;
  const said = ordered.flatMap(({ snapshot }) =>
    snapshot === undefined ? [] : relationsOf(snapshot),
  );
  const schemas = new Set(said.map(({ schema }) => schema));
  let fold = emptyFold(schemas);
  let last: Applied | undefined;
  for (const { id, up: sql, snapshot } of ordered) {
    if (snapshot === undefined) {
      const { collisions, unresolved } = fold;
      fold = { ...emptyFold(schemas), collisions, unresolved };
      continue;
    }
    const up: Applied = {
      ...{ id, snapshot, isUnread: false },
      ...{ made: new Set(), skipped: new Set(), named: new Map() },
      indexes: indexesOf(snapshot),
    };
    last = up;
    for (const event of forkEventsOf(sql)) apply(fold, up, event);
    overlay(fold, up);
  }
  if (last === undefined) return undefined;
  const lost = lostFrom(fold, last);
  const { stale, staleIndexes } = staleFrom(fold, last);
  const clean = lost.length === 0 && stale.length === 0 && staleIndexes.length === 0;
  if (clean && fold.collisions.length === 0) return undefined;
  const views = [...fold.views.values()].sort(byName).map(describedView);
  return {
    newest: newest.id,
    merged: {
      tables: [...fold.tables.values()].sort(byName),
      ...(views.length === 0 ? {} : { views }),
    },
    lost,
    stale,
    staleIndexes,
    ...(fold.unresolved.length === 0 ? {} : { unresolvedIndexes: fold.unresolved }),
    collisions: fold.collisions,
  };
}

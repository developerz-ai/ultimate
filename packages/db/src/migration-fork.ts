// Single responsibility: is this migration chain two branches' work merged side by side, and what
// schema does it really build? No database: the sidecars and the `up` text answer it.
//
// `x db gen` diffs against the newest sidecar, so two branches generated from one parent each write
// a sidecar that has never heard of the other's work. Every `.sql` stays valid; only the newest
// sidecar is wrong. Taking it at its word made `drift` ask for a second `create table`.

import type { SchemaDescription, TableDescription } from './introspect';
import { apply } from './migration-fork-fold';
import { byName, overlay, partsOf, predicateOf } from './migration-fork-overlay';
import { forkEventsOf } from './migration-fork-sql';
import { type Fold, indexDroppedBy, key } from './migration-fork-state';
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

function lostFrom(fold: Fold, newest: SchemaDescription, newestId: string): readonly ForkLoss[] {
  const recordedBy = (kind: ForkObjectKind, table: string, name: string): string =>
    fold.recordedBy.get(key(kind, table, name)) ?? newestId;
  const recorded = new Map(newest.tables.map((table) => [table.name, table]));
  const lost: ForkLoss[] = [];
  for (const table of [...fold.tables.values()].sort(byName)) {
    const stated = recorded.get(table.name);
    if (stated === undefined) {
      const by = recordedBy('table', table.name, table.name);
      lost.push({ kind: 'table', table: table.name, name: table.name, recordedBy: by });
      continue;
    }
    const statedParts = partsOf(stated);
    partsOf(table).forEach(([kind, items], index) => {
      const names = new Set((statedParts[index]?.[1] ?? []).map((item) => item.name));
      for (const item of items) {
        if (names.has(item.name)) continue;
        const by = recordedBy(kind, table.name, item.name);
        lost.push({ kind, table: table.name, name: item.name, recordedBy: by });
      }
    });
    lost.push(...redefinedChecks(fold, table, stated));
  }
  const views = new Set((newest.views ?? []).map((view) => view.name));
  for (const view of [...fold.views.values()].sort(byName)) {
    if (views.has(view.name)) continue;
    const by = recordedBy('view', view.name, view.name);
    lost.push({ kind: 'view', table: view.name, name: view.name, recordedBy: by });
  }
  return lost;
}

/**
 * A CHECK the newest sidecar records with another branch's older predicate: lost too, as its
 * definition. `recordedBy` is the migration that redefined it, the first to record what it is.
 */
function redefinedChecks(
  fold: Fold,
  built: TableDescription,
  stated: TableDescription,
): readonly ForkLoss[] {
  return (built.checks ?? []).flatMap((check) => {
    const recorded = stated.checks?.find((item) => item.name === check.name);
    if (recorded === undefined || predicateOf(recorded) === predicateOf(check)) return [];
    const checkKey = key('check', built.name, check.name);
    const recordedBy = fold.redefinedBy.get(checkKey) ?? fold.recordedBy.get(checkKey) ?? '';
    return [{ kind: 'check' as const, table: built.name, name: check.name, recordedBy }];
  });
}

/** The dropping migration's own sidecar may record its constraint: a later step makes it again. */
function staleFrom(fold: Fold, newest: SchemaDescription, newestId: string): readonly ForkStale[] {
  const stale: ForkStale[] = [];
  for (const table of newest.tables) {
    const droppedTable = fold.gone.get(key('table', table.name, table.name));
    if (droppedTable !== undefined) {
      const name = table.name;
      stale.push({ kind: 'table', table: name, name, droppedBy: droppedTable });
      continue;
    }
    for (const column of table.columns) {
      const droppedBy = fold.gone.get(key('column', table.name, column.name));
      if (droppedBy === undefined) continue;
      stale.push({ kind: 'column', table: table.name, name: column.name, droppedBy });
    }
    for (const { name } of [...(table.checks ?? []), ...table.foreignKeys]) {
      const droppedBy = fold.gone.get(key('constraint', table.name, name));
      if (droppedBy === undefined || droppedBy === newestId) continue;
      stale.push({ kind: 'column', is: 'constraint', table: table.name, name, droppedBy });
    }
  }
  for (const { name } of newest.views ?? []) {
    const droppedBy = fold.gone.get(key('view', name, name));
    if (droppedBy === undefined || droppedBy === newestId) continue;
    stale.push({ kind: 'table', is: 'view', table: name, name, droppedBy });
  }
  return stale;
}

/** The dropping migration's own sidecar may record its index: its concurrent follow-up rebuilds it. */
function staleIndexesFrom(
  fold: Fold,
  newest: SchemaDescription,
  newestId: string,
): readonly ForkStaleIndex[] {
  return newest.tables.flatMap((table) =>
    table.indexes.flatMap((index) => {
      const droppedBy = indexDroppedBy(fold, table.schema, index.name);
      return droppedBy === undefined || droppedBy === newestId
        ? []
        : [{ table: table.name, name: index.name, droppedBy }];
    }),
  );
}

/**
 * The fork in `migrations`, or `undefined` for a chain that agrees with itself.
 *
 * A fold over the chain: every sidecar adds what it records, every `up` removes what it drops.
 * What survives is what a replay builds, so it needs no record of which branch wrote what, and a
 * loss a later sidecar restored is no loss. A migration with no sidecar was written by hand and may
 * do anything, so what earlier sidecars claim ends there. A newest one with no sidecar is
 * `X_MIGRATION_SNAPSHOT_MISSING`'s, and answers `undefined` here.
 */
export function migrationFork(migrations: readonly Migration[]): MigrationFork | undefined {
  const ordered = [...migrations].sort((a, b) => (a.id < b.id ? -1 : 1));
  const newest = ordered.at(-1);
  if (newest?.snapshot === undefined) return undefined;
  const fold: Fold = {
    tables: new Map(),
    views: new Map(),
    viewSchemas: new Map(),
    built: new Map(),
    recordedBy: new Map(),
    gone: new Map(),
    became: new Map(),
    redefinedBy: new Map(),
    collisions: [],
    unresolved: [],
  };
  for (const migration of ordered) {
    if (migration.snapshot === undefined) {
      fold.tables.clear();
      fold.views.clear();
      fold.viewSchemas.clear();
      fold.built.clear();
      fold.gone.clear();
      fold.became.clear();
      fold.recordedBy.clear();
      fold.redefinedBy.clear();
      continue;
    }
    const { snapshot } = migration;
    for (const event of forkEventsOf(migration.up)) apply(fold, event, migration.id, snapshot);
    overlay(fold, snapshot, migration.id);
  }
  const lost = lostFrom(fold, newest.snapshot, newest.id);
  const stale = staleFrom(fold, newest.snapshot, newest.id);
  const staleIndexes = staleIndexesFrom(fold, newest.snapshot, newest.id);
  const clean = lost.length === 0 && stale.length === 0 && staleIndexes.length === 0;
  if (clean && fold.collisions.length === 0) return undefined;
  const views = [...fold.views.values()].sort(byName);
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

// The entity registry. Every `entity()` call registers here, which is what makes
// `x.manifest.json`, the admin dashboard generator and the migration emitter able to see the
// whole domain without importing it — and what makes a duplicate name a build error rather
// than a silent last-one-wins.

import type {
  CounterDescriptionLike,
  HistoryDescriptionLike,
  IndexMethod,
  IndexOperatorClass,
  RetainDescriptionLike,
} from '@ultimat3/db';
import type { EntityCore } from './entity';
import { entityDuplicate } from './entity-error';
import type { InvariantKind } from './invariants';
import type { PartitionDescription } from './partition';
import type { RecordProjection } from './record-projection';
import type { ColumnDefault, OnDelete } from './types';

/**
 * A `references()` whose two ends share a tenant: the physical tenant column on each side, which is
 * what makes the key composite (`(column, key) -> target (targetColumn, its key)`).
 */
export interface SameTenantKey {
  readonly column: string;
  readonly targetColumn: string;
}

export interface ColumnDescription {
  readonly property: string;
  readonly column: string;
  readonly kind: string;
  /**
   * `text().collate('C')`, absent otherwise — so no description written before it moves the drift
   * hash. Crosses to `@ultimat3/db` (tier 1) structurally, as `onDelete` does, or reaches no DDL.
   */
  readonly collation?: 'C';
  readonly notNull: boolean;
  readonly primaryKey: boolean;
  readonly unique: boolean;
  readonly hasDefault: boolean;
  readonly check: string | null;
  readonly references: string | null;
  /**
   * The `references()` rule, `null` when the key declared none. Beside `references` rather than
   * inside it because that field is a flat `"<table>.<column>"` string with no room for it, and
   * `@ultimat3/db` is tier 1: it cannot import this package, so a rule that is not on this
   * projection reaches no `alter table` at all. It reached none until 3.0.
   */
  readonly onDelete: OnDelete | null;
  /**
   * The `generated always as (<expr>) stored` body, when the DATABASE computes this column rather
   * than a writer. Absent on every ordinary column, matching `IndexDescription.using`: a
   * description written before this existed reads the same, so nothing regenerates.
   *
   * `@ultimat3/db` is tier 1 and cannot import this package, so — exactly like `onDelete` — a
   * field that is not on this projection reaches no DDL at all.
   */
  readonly generated?: string;
  /**
   * The declared default, when there is one — the VALUE, not merely `hasDefault`'s boolean.
   *
   * Same reason as `onDelete` and `generated`: `@ultimat3/db` is tier 1 and cannot import this
   * package, so a fact that is not on this projection reaches no DDL. `hasDefault` alone let the
   * generator infer only `gen_random_uuid()` and `now()`; every other default was dropped in
   * silence, and a regenerated `examples/dummy` lost nine of them. Absent on a column declaring
   * none, so a description written before this existed reads the same and nothing regenerates.
   */
  readonly default?: ColumnDefault;
  /**
   * Present when the key is same-tenant, absent otherwise: `x verify` hashes this projection, and
   * an entity with no such edge must hash exactly what it hashed before. `null` is `@ultimat3/db`'s
   * own word for absent, and this package never writes one here.
   */
  readonly sameTenant?: SameTenantKey;
}

/**
 * One `references()`, resolved: both ends, both names. `ColumnDescription.references` renders
 * this as `"<table>.<column>"` for the migration generator (tier 1, which cannot import this
 * package) and the manifest — physical names, which is their whole vocabulary. A traversal needs
 * the row *properties* too, so it reads the record; the string is written, never parsed back.
 */
export interface ReferenceDescription {
  /** Property key on the declaring row — what a JS caller reads and a preload collects. */
  readonly property: string;
  /** Physical column on the declaring table — what SQL names. */
  readonly column: string;
  /** The key accepts null, so a target that resolves to nothing is data, not a broken key. */
  readonly nullable: boolean;
  /** The entity referenced. Not necessarily registered — an entity may point outside a set. */
  readonly targetEntity: string;
  /** Its physical table, what the key names: the entity's name unless `{ table }` was declared. */
  readonly targetTable: string;
  readonly targetProperty: string;
  readonly targetColumn: string;
  /** What the database does to this row when the target goes. `null` is Postgres' `no action`. */
  readonly onDelete: OnDelete | null;
  /** `null` is a plain key: an end with no tenant, the tenant column itself, or `crossTenant`. */
  readonly sameTenant: SameTenantKey | null;
}

export interface InvariantDescription {
  readonly name: string;
  readonly kind: InvariantKind;
  readonly message: string;
  /** `null` for an `assert`: a JS predicate the database was never told about. */
  readonly sql: string | null;
  readonly where: string | null;
  /**
   * The physical columns this rule reads — the same list `Invariant.columns` holds, for every
   * kind, never narrowed to `unique`.
   *
   * Same reason as `onDelete`, `generated` and `default` on `ColumnDescription`: `@ultimat3/db` is
   * tier 1 and cannot import this package, so a fact absent here is a fact the generator has to
   * recover from a rendering. Without it `uniqueColumns()` split a `unique` rule's `sql` on commas
   * and re-validated each part as an identifier — a comma-split of text this package joined, which
   * is the shape `parseIndexName` failed at when `posts_org_id_created_at_idx` became the single
   * column `"org_id_created_at"`. Carried, so the split has nothing left to do.
   */
  readonly columns: readonly string[];
}

/**
 * An index as the migration generator has to emit it. The columns are carried, never recovered
 * from `name`: `<table>_<a>_<b>_idx` is one string for two columns, and the convention that built
 * it cannot be run backwards — `posts_org_id_created_at_idx` reads as the single column
 * `"org_id_created_at"`, which is a `42703` at apply time. `where` and `order` are here for the
 * same reason: a partial index emitted as a total one refuses rows the entity allows.
 */
export interface IndexDescription {
  readonly name: string;
  /** Physical columns, in index order. Always at least one. */
  readonly columns: readonly string[];
  readonly unique: boolean;
  /** Partial index predicate as SQL, `null` when the index covers every row. */
  readonly where: string | null;
  /** `null` is Postgres' own default (`asc`), never written out. */
  readonly order: 'asc' | 'desc' | null;
  /**
   * The access method, `undefined` for the `btree` every index was before this existed. Absent
   * rather than `null`, matching `IndexDescriptionLike.using` in `@ultimat3/db`: a snapshot that
   * predates the field and an index that declares nothing read the same, so nothing regenerates.
   */
  readonly using?: IndexMethod | undefined;
  /**
   * How the index is built, when the entity asked: `true` for `create index concurrently` outside a
   * transaction, `false` for the plain build `x db gen` marks `-- lock-heavy: true`. Absent is the
   * default (concurrently on an existing table), so an entity that never asked hashes as before.
   */
  readonly concurrently?: boolean | undefined;
  /**
   * The four key parts (E8), each absent unless the entity declared it, for `using`'s reason: a
   * description written before them hashes and records as it did. `IndexDescriptionLike` in
   * `@ultimat3/db` is the reader. `expression` is the ONE key; `columns` names what it reads.
   */
  readonly expression?: string | undefined;
  /** A direction per key, in key order; `null` writes none. Never beside `order`. */
  readonly orders?: readonly ('asc' | 'desc' | null)[] | undefined;
  /** INCLUDE payload columns, physical. */
  readonly include?: readonly string[] | undefined;
  /** An operator class on every key — `gin_trgm_ops`, on a gin index. */
  readonly operatorClass?: IndexOperatorClass | undefined;
}

export interface EntityDescription {
  readonly name: string;
  readonly table: string;
  readonly primaryKey: readonly string[];
  readonly columns: readonly ColumnDescription[];
  readonly invariants: readonly InvariantDescription[];
  readonly indexes: readonly IndexDescription[];
  readonly tags: readonly string[];
  readonly cacheTag: string;
  readonly softDelete: boolean;
  readonly orgScoped: boolean;
  /** `entity({ appendOnly: true })`; absent on every entity that did not say it. `x db gen` reads it. */
  readonly appendOnly?: true;
  /** `entity({ retired: [...] })`; physical names, absent when there are none. `x db gen` reads it. */
  readonly retired?: readonly string[] | undefined;
  /** `entity({ shared: '<why>' })`: why a row referencing a tenant's belongs to no tenant. */
  readonly shared?: string | undefined;
  /** `entity({ global: '<why>' })`: why a row referencing no tenant's is every tenant's alike. */
  readonly global?: string | undefined;
  /** `entity({ scan: '<why>' })`: why the plan sweep may see this table scanned. */
  readonly scan?: string | undefined;
  /** `entity({ readOnly: '<why>' })`: why the app never writes the table; every write refused. */
  readonly readOnly?: string | undefined;
  /**
   * `entity({ view: { sql } })`: a relation Postgres derives. Absent on a table. `x db gen` emits
   * it (`@ultimat3/db`'s `generate-view.ts`), admin lists it read-only.
   */
  readonly view?: { readonly sql: string; readonly materialized?: true } | undefined;
  /** `entity({ history: true })`: where its trigger records. Absent otherwise. `x db gen` reads it. */
  readonly history?: HistoryDescriptionLike;
  /** `countedIn` keys pointing at it: the counters its children's triggers keep. */
  readonly counts?: readonly CounterDescriptionLike[];
  /** `entity({ retain })`: the window and the physical column a purge sweeps by. */
  readonly retain?: RetainDescriptionLike;
  /** On a history entity: its parent's name. */
  readonly historyOf?: string;
  /** `entity({ partitionBy })`, checked (`partition.ts`). Absent otherwise. `x db gen` reads it. */
  readonly partition?: PartitionDescription;
}

/**
 * An index the framework would add unasked (a column's own, from `.references()` or `.tenant()`)
 * that another index already leads with (`coveringIndexOf`, `tenant-index.ts`), so every write
 * would pay for it twice. Not in `EntityDescription`, so `x db gen` drops one a table still holds;
 * listed here so `x doctor` can name what that migration will drop and which index serves instead.
 */
export interface CoveredIndex {
  readonly name: string;
  /** Physical columns, in index order. */
  readonly columns: readonly string[];
  /** The index (or `<table>_pkey`, or the unique invariant's name) that already leads with them. */
  readonly coveredBy: string;
}

export interface RegistryEntry {
  readonly name: string;
  readonly tableName: string;
  /** Implicit indexes another one already serves; absent or empty when there are none. */
  readonly coveredIndexes?: readonly CoveredIndex[];
  /** `entity(name, { persist: true })` — the client keeps this type on disk. Absent = `false`. */
  readonly persist?: boolean;
  /** The entity's client projection — what a changefeed's table maps to on the client. */
  readonly projection?: RecordProjection;
  /** The entity itself, for `entityForTable` — what decodes a raw row of this table. */
  readonly core?: EntityCore<unknown>;
  describe(): EntityDescription;
  /**
   * The foreign keys this entity declares, resolved. This is how a relation reaches query time:
   * a method and not a field because a `references()` thunk may point at an entity declared
   * later in an import cycle, so resolving at registration would read a half-evaluated module.
   */
  references(): readonly ReferenceDescription[];
}

const entities = new Map<string, RegistryEntry>();
let generation = 0;

export const registerEntity = <E extends RegistryEntry>(entry: E): E => {
  const existing = entities.get(entry.name);
  if (existing !== undefined && existing !== entry) {
    throw entityDuplicate(entry.name, existing.tableName);
  }
  entities.set(entry.name, entry);
  generation += 1;
  return entry;
};

export const getEntity = (name: string): RegistryEntry | undefined => entities.get(name);

/**
 * The entity declared on a PHYSICAL table, or `undefined`. What a change feed has in hand is a
 * table name and raw columns; with this and `decodeRow` it gets the row the app declared, money
 * and all — where `@ultimat3/realtime` had to guess money columns from their names.
 */
export const entityForTable = (table: string): EntityCore<unknown> | undefined => {
  for (const entry of entities.values()) if (entry.tableName === table) return entry.core;
  return undefined;
};

export const entityNames = (): readonly string[] => [...entities.keys()].sort();

/**
 * Bumped by every mutation. A projection of the WHOLE registry — the relation map — caches
 * against it, so a module imported late registers one more entity and invalidates that cache
 * instead of being missed by it.
 */
export const registryGeneration = (): number => generation;

/** Deterministic order: every projection of the registry is a build input and must diff cleanly. */
export const registeredEntities = (): readonly RegistryEntry[] =>
  entityNames().map((name) => {
    const entry = entities.get(name);
    if (entry === undefined) throw entityDuplicate(name, 'unknown');
    return entry;
  });

export const describeEntities = (): readonly EntityDescription[] =>
  registeredEntities().map((entry) => entry.describe());

/** Test seam. Production code never unregisters an entity. */
export const clearRegistry = (): void => {
  entities.clear();
  generation += 1;
};

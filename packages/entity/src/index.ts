// The public surface of @ultimat3/entity. Explicit, never `export *`.

// The `entity.*` payloads are core's (the bus is tier 0); re-exported, never a second shape.
export type {
  EntityBulkEvent,
  EntityCrossTenantEvent,
  EntityRowEvent,
  EntityRowOp,
} from '@ultimat3/core';
/** Re-exported so an `entity` file needs one import, not two. Same object as schema's. */
export type { Infer } from '@ultimat3/schema';
export { t } from '@ultimat3/schema';
export type { AggregateFn } from './aggregate';
export { AVG_SCALE } from './aggregate';
export type { AggregateBucket, AggregateBySpec } from './aggregate-by';
// Append-only entities: the same kind of seam, wrapped OUTSIDE `sealedRepo` by both drivers — a
// driver written outside this package returns through `appendOnlyRepo(entity, sealedRepo(…))`.
export type { AppendOnlySource } from './append-only';
export { appendOnlyRepo } from './append-only';
export type { BatchIterator } from './batch';
export type { MoneyColumns } from './column';
export { columnName, moneyColumns, snake } from './column';
export type { MoneyOptions, TextOptions } from './columns';
export {
  boolean,
  enumerated,
  integer,
  locale,
  money,
  newId,
  text,
  timestamp,
  tz,
  url,
  uuid,
} from './columns';
export type { DecimalOptions } from './columns-data';
export { arrayOf, bigint, bytes, date, decimal, json } from './columns-data';
export type { Counter } from './counter';
export { countersOf, countsRow, describeCounter, whereColumns } from './counter';
// `crossTenantReason` stays internal: an app that could read the flag would have a second way to
// reason about tenant scope — branch on it — next to the one way, which is entering the scope.
export { CROSS_TENANT_SCOPE, crossTenant } from './cross-tenant';
// Leaves, so a reader of a row's key (`@ultimat3/jobs`' reindex sweep) skips `./adapter`'s driver kit.
export { kindOf } from './cursor';
export type { Database, DatabaseOptions, Driver, EntitySet } from './database';
export { database, defaultDriver, memoryDriver } from './database';
export type { TenantColumnDescription } from './describe-tenancy';
export { describeTenancy } from './describe-tenancy';
export type { Entity, EntityCore, EntityInit } from './entity';
export { entity, SOFT_DELETE_COLUMN } from './entity';
// The vocabulary an EXISTING schema needs. Separate from the blessed builders on purpose: those
// are decisions this framework made for a table it was going to create, and these are the shapes
// a table already has (`docs`: Entities-And-Migrations, "Adopting an existing database").
export type {
  EntityErrorCode,
  PreloadCandidate,
} from './errors';
// Every error factory this package owns, its three tenancy siblings included: `Driver` is public,
// so a third-party driver has to be able to raise the same refusals the two shipped ones do.
export {
  ENTITY_ERROR_CODES,
  ENTITY_ERROR_TITLES,
  EntityError,
  entityDuplicate,
  invariantViolated,
  notFound,
  patchEmpty,
  preloadUnknownRelation,
  tenancyActorOrgRequired,
  tenancyRowMismatch,
} from './errors';
export type { ColumnExpr, Expr, InvariantColumns, Resolve } from './expr';
export { iff } from './expr';
export { allOf, anyOf } from './expr-connectives';
/** The two DECLARED capabilities' refusals — a third-party driver raises the same ones. */
export type { HistoryColumns, HistoryEntity, HistoryInit } from './history';
export type { HistoryRecord, HistoryVersion } from './history-order';
export { purgingHistory } from './history-purge';
export { history } from './history-read';
export type { IndexInit } from './index-init';
export type { Invariant, InvariantDef, InvariantKind } from './invariants';
export { assertInvariants, invariant, MAX_ASSERTED_ROWS } from './invariants';
export type { LatestByOptions, LatestBySpec, ReadLatest } from './latest-by';
export { MAX_LATEST_GROUPS } from './latest-by';
// The lockKeys ceiling, exported for the same reason the page bounds are: one number, one place.
export { MAX_LOCK_KEYS } from './lock-key';
export type { CountByOptions, Measure, MeasureFn, MeasureMap } from './measures';
export { MAX_MEASURES } from './measures';
// Whether a memory transaction has ended: `@ultimat3/action`'s settle scope asks it, never a probe.
export { memoryJournal } from './memory-journal';
// How Postgres compares two values of one column, decided by the column's declared KIND. Exported
// because `@ultimat3/query`'s matcher and in-memory source ask the same question — and a second
// answer there is how a live window and the database returned one read in two orders.
export { compareByKind, sameValueOfKind } from './memory-match';
export type { MemoryParity } from './memory-parity';
export { setMemoryParity } from './memory-parity';
export { memoryRepo, memoryTransactor } from './memory-repo';
export type { StatementLoop } from './n-plus-one';
export { N_PLUS_ONE_THRESHOLD, nPlusOne, preloadsFor } from './n-plus-one';
export { isOperator, OPERATORS } from './operator';
// The two page bounds, beside `N_PLUS_ONE_THRESHOLD` and for the same reason: an app validating
// its own `pageSize` input against a hardcoded 10_000 is a second declaration of one number.
export { MAX_PAGE_BYTES } from './page-bytes';
// `entity({ partitionBy })`, checked at declaration (`partition.ts`); the SQL is `@ultimat3/db`'s.
export type {
  PartitionContext,
  PartitionDescription,
  PartitionInit,
} from './partition';
export { partitionOf } from './partition';
// The atomic counter patch: `updateAll({ failures: increment(1) })` — one UPDATE on Postgres; one
// conditioned write per row on a `defineDriver` store, written back if a later row refuses.
export type { Increment, RowUpdate } from './patch-increment';
export { increment } from './patch-increment';
export { persistedRecordTypes } from './persisted-types';
// GDPR: the personal-data column marker and its readers (`personal-data.ts`).
export type { PersonalDataColumn, PersonalDataEntity, PersonalDataKind } from './personal-data';
export {
  personalDataEntities,
  personalDataOf,
} from './personal-data';
// For a change feed holding a table name and raw columns: `entityForTable` + `decodeRow` is the row
// the app declared, money and all. Exported for `@ultimat3/realtime` (plan 101, 06 i).
export type { PgArray } from './pg-array-literal';
export { parsePgArray } from './pg-array-literal';
export type { PostgresDriverOptions } from './pg-driver';
export { postgresDriver, postgresRepo } from './pg-driver';
export { decodeRow, decodeRows } from './pg-row';
export { postgresTransactor } from './pg-transactor';
export { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './plan';
export type {
  NodeColumn,
  PredicateAnd,
  PredicateLeaf,
  PredicateNode,
  PredicateOr,
  PredicateTree,
  PredicateVia,
  ScopedNode,
} from './predicate-node';
export { MAX_PREDICATE_DEPTH } from './predicate-node';
export type { RelatedTable, RelatedTables } from './preload';
export type { PreloadOptions } from './preload-ceiling';
export { MAX_PRELOADED_ROWS } from './preload-ceiling';
export type { Preloaded, ReadBuilder, Table } from './query';
export { tableFor } from './query';
export type { ChainWrites, Returned, TableBulkWrites, Unreturned } from './query-write';
export type {
  AggregateByRow,
  ChainMeasure,
  GroupColumn,
  MeasureFilter,
  MeasureInput,
  MeasureValueOf,
  ReadAggregates,
  SeriesOptions,
  SeriesValueOf,
  TimestampKeys,
} from './read-aggregates';
// The client projection of an entity (plan 101): record type, record key, and the brand on
// `$schema` that lets an action or query derive its record envelope from its output schema.
// Value-light — no Postgres driver behind any of them — so a browser store may import them here.
export type { ProjectedEntity, RecordProjection } from './record-projection';
export { ENTITY_BRAND, recordProjection } from './record-projection';
export { recordProjectionForTable, recordTypeForTable } from './record-table';
export type {
  ColumnDescription,
  CoveredIndex,
  EntityDescription,
  IndexDescription,
  InvariantDescription,
  ReferenceDescription,
  RegistryEntry,
  SameTenantKey,
} from './registry';
export {
  clearRegistry,
  describeEntities,
  entityForTable,
  entityNames,
  getEntity,
  registerEntity,
  registeredEntities,
} from './registry';
export type { EntityRelations, Relation, RelationKind, RelationMap } from './relations';
export { relationMap, relationNamed, relationsFor, relationsOf } from './relations';
export type {
  FilteredWriteOptions,
  FindByIdOptions,
  FindManyArgs,
  HoldOptions,
  MemoryRepo,
  Repo,
  RepoOptions,
  Transactor,
  Tx,
  UpdateManyRow,
  UpsertArgs,
} from './repo';
export type { Retain, RetainInit } from './retain';
export { rowKey } from './row-key';
export { observedRepo } from './row-observer';
export { rowSecuritySettings } from './row-security-settings';
export type { RecordsByKey, RecordsByType } from './rows-of';
export { hasEntityRows, projectionsIn, rowsOf } from './rows-of';
// Sealed columns. `sealedFields` is what a manifest or `x doctor` reads to say which columns are
// sealed; `sealedRepo` is the seam a driver written outside this package returns through.
export type { SealedField } from './sealed';
export { sealedFields } from './sealed';
export { sealedRepo } from './sealed-repo';
// Full-text search. The LANGUAGE set and the weights are values an app reads to build a form;
// `SEARCH_PROPERTY` is what a `matches` predicate names, which a hand-built `QueryPlan` needs.
export type { SearchInit, SearchLanguage, SearchSource, SearchVector } from './search';
export {
  SEARCH_LANGUAGES,
  SEARCH_WEIGHTS,
} from './search';
// The searchIndex port: types, the document builder, the installed index, the two shipped ones.
export type {
  SearchDocument,
  SearchHit,
  SearchIndex,
  SearchIndexOptions,
  SearchListEntry,
  SearchListPage,
  SearchListQuery,
  SearchQuery,
  SearchScope,
} from './search-index';
export { searchDocumentOf } from './search-index';
export { searchIndex } from './search-index-installed';
export { memorySearchIndex } from './search-index-memory';
export type { PostgresSearchIndexOptions } from './search-index-postgres';
export { postgresSearchIndex } from './search-index-postgres';
export { searchVersionColumn, searchVersionOf } from './search-index-version';
export type {
  Seed,
  SeedContext,
  SeedInit,
  SeedKey,
  SeedMetrics,
  SeedOptions,
  SeedRun,
  SeedTier,
  SeedWrite,
} from './seed';
export { defineSeed, isSeed, SEED_TIERS, seedId, seedTiersFor } from './seed';
// A state machine over a column. The MECHANISM only: the table, the refusal, the terminal concept.
// The states are the app's `enumerated()` set and nothing here names one.
export type { StateMachine, TransitionTable } from './state-machine';
export {
  canMove,
  isState,
  isTerminal,
  stateMachineOf,
} from './state-machine';
export type { Operator, Predicate, QueryPlan, SortDirection, SortKey } from './tenancy';
export {
  assertRowTenant,
  assertScoped,
  ORG_COLUMN,
  orgScoped,
  scopedPlan,
} from './tenancy';
// The scaffolded handle's driver under test: memory until `setDbClient` installs a client.
export { testDriver } from './test-driver';
export { trigramDeclaration } from './text-contains';
export type { SeriesPoint, SeriesSpec, SeriesUnit, SeriesValue } from './time-bucket';
export { bucketStart, SERIES_UNITS } from './time-bucket';
export type { Move } from './transition';
export type { TransitionObservation } from './transition-pins';
export type {
  AnyColumn,
  Column,
  ColumnDefault,
  ColumnKind,
  ColumnMap,
  ColumnMeta,
  CountedIn,
  EnumeratedColumn,
  IdOf,
  IndexDef,
  Insertable,
  MoneyColumnNames,
  MoneyInput,
  MoneyValue,
  OnDelete,
  ReferenceOptions,
  RowOf,
  RowPatch,
  RowWrite,
  SealedColumn,
  SealedMeta,
  SealedOptions,
  SearchWeight,
  TextColumn,
  TimestampColumn,
  TypeOf,
  UuidColumn,
  WireRow,
} from './types';
export { COLUMN_KINDS } from './types';
// `viewFor` stays internal: a view is reached through the entity, as `posts.$view([...])`.
export type { EntityView } from './view';

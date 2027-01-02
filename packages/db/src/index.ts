// Single responsibility: the public API of @ultimat3/db. Explicit named exports only —
// `@ultimat3/auth`, `@ultimat3/entity`, `@ultimat3/jobs` and the CLI are written against this
// list, so anything not here is an implementation detail and may change.

// The `db.statement` payload is core's (the bus is tier 0); re-exported, never a second shape.
export type { DbStatementEvent, StatementAttribution } from '@ultimat3/core';
export { statementAttribution, withStatementAttribution } from './attribution';
export type { BranchInfo, BranchOptions, DropBranchOptions, ReapOptions } from './branch';
export {
  assertBranchName,
  createBranch,
  currentDatabase,
  dropBranch,
  listBranches,
  reapBranches,
} from './branch';
export { branchNameInvalid } from './branch-errors';
export { checkPlan, columnChecks, declaredChecks } from './check-ddl';
export type {
  DbClient,
  DbConnection,
  PostgresClient,
  PostgresClientOptions,
  ReservableClient,
} from './client';
export {
  ambientClient,
  baseClient,
  db,
  dbClientInstalled,
  isReservable,
  postgresClient,
  setDbClient,
} from './client';
export type { ColumnDefaultLike } from './column-default';
export { defaultExpression } from './column-default';
export {
  concurrentIndexTarget,
  isConcurrentIndexStatement,
  isNonTransactional,
  isPartitionedBuildRefusal,
  NO_TRANSACTION_MARKER,
} from './concurrent-index';
export type { CopyInClient } from './copy-in';
export { canCopyIn } from './copy-in';
export { dbExecutor } from './db-executor';
export type { DbHealthReport } from './db-health';
export { checkDb } from './db-health';
export { REPLICA_URL_ENV } from './default-client';
export type { DestructiveKind, DestructiveStatement } from './destructive';
export {
  DESTRUCTIVE_MARKER,
  destructiveStatements,
  hasDestructiveMarker,
  isDestructiveMigration,
} from './destructive';
export type { DriftDifference, DriftKind, DriftOptions, DriftReport } from './drift';
export {
  appTables,
  assertNoSchemaDrift,
  checkDrift,
  declaredSchema,
  diffSchema,
  driftError,
  expectedSchema,
} from './drift';
export { dbDrift } from './drift-errors';
export type { RowSecurityDifference } from './drift-row-security';
export { rowSecurityDifferences, rowSecurityDrift } from './drift-row-security';
export type {
  ColumnDescriptionLike,
  CounterDescriptionLike,
  CounterWhereLike,
  EntityDescriptionLike,
  HistoryDescriptionLike,
  IndexDescriptionLike,
  InvariantDescriptionLike,
  PartitionDescriptionLike,
  PartitionInterval,
  RetainDescriptionLike,
} from './entity-shape';
export { PARTITION_INTERVALS } from './entity-shape';
export type { DbErrorCode, DbErrorInit } from './errors';
export {
  DB_ERROR_CODES,
  DB_ERROR_RETRY,
  DB_ERROR_TITLES,
  DbError,
  dbUnavailable,
  driverError,
  identifierUnsafe,
  multipleStatements,
  poolAcquireTimeout,
  poolMaxInvalid,
} from './errors';
export {
  expectedQueryLoop,
  expectedQueryLoopReason,
  expectedSeqScan,
  expectedSeqScanReason,
} from './expected-loop';
export type { FailureSummary, PostgresFailureStore } from './failure-store-pg';
export {
  FAILURES_TABLE,
  failurePurgeTarget,
  postgresFailureStore,
  SQL_FAILURES_TABLE,
} from './failure-store-pg';
export type { RecordedStatement, RecordingClient, StubResponse } from './fake';
export { recordingClient } from './fake';
export type { GeneratedMigration, GenerateOptions } from './generate';
export { generateMigration, slugify, snapshotOf } from './generate';
export {
  recountBatchSql,
  recountDriftBatchSql,
  recountLockSql,
  recountWindowSql,
} from './generate-counter';
export { ACTOR_SETTING, PURGE_SETTING, REQUEST_SETTING } from './generate-history';
export type { PartitionMaintenanceOptions } from './generate-partition';
export { partitionMaintenance } from './generate-partition';
export type { PartitionRun, PartitionRunOptions } from './generate-partition-run';
export { maintainPartitions, PARTITION_LOCK_TIMEOUT_MS } from './generate-partition-run';
export type { RowSecurityOption, TenantColumnLike } from './generate-row-security';
export type { IndexKeyParts, IndexOperatorClass } from './index-key-ddl';
export { INDEX_OPERATOR_CLASSES, requiredExtension } from './index-key-ddl';
export type { IndexMethod } from './index-method';
export { declaredMethod, INDEX_METHODS, indexMethodOf, indexMethodSql } from './index-method';
export type {
  CheckDescription,
  ColumnDescription,
  ForeignKeyDescription,
  IndexDescription,
  IntrospectOptions,
  SchemaDescription,
  TableDescription,
  TriggerRecord,
  ViewDescription,
} from './introspect';
export { introspectSchema } from './introspect';
export {
  constraintNameFor,
  declaredIndexes,
  invariantChecks,
  namesConstraint,
  uniqueColumns,
} from './invariant-ddl';
export { constraintNameUnsafe } from './invariant-errors';
export type { Keyset, KeysetKey, KeysetKind, KeysetOptions, KeysetRow } from './keyset';
export { keyset } from './keyset';
export { retainInvalid } from './lifecycle-errors';
export type { DbSubscription, ListeningClient } from './listen';
export { canListen } from './listen';
export type { LocalSettings } from './local-settings';
export { beginBatch, beginWith, setLocal } from './local-settings';
export type {
  AppliedMigration,
  LedgerRow,
  MigrateOptions,
  Migration,
  MigrationReport,
  RollbackOptions,
} from './migrate';
export {
  auditLedger,
  checksumOf,
  ensureLedger,
  isLedgerMissing,
  LEDGER_TABLE,
  MIGRATION_LOCK_KEY,
  MIGRATION_LOCK_POLL_MS,
  MIGRATION_LOCK_WAIT_MS,
  migrate,
  migrationChecksum,
  pendingMigrations,
  readLedger,
  rollback,
  runningAppVersion,
  withMigrationLock,
} from './migrate';
export type { LedgerAhead, LedgerAheadOptions } from './migrate-rollback';
export { ledgerAheadOfBuild, ROLLBACK_ALLOW_DESTRUCTIVE_ENV } from './migrate-rollback';
export {
  migrationConcurrentPartitioned,
  migrationDestructive,
  migrationForked,
  migrationIrreversible,
  migrationSnapshotMissing,
  rollbackStepsInvalid,
} from './migration-errors';
export type { LockHeavyKind, LockHeavyStatement } from './migration-lock-lint';
export {
  LOCK_HEAVY_MARKER,
  LOCK_HEAVY_SINCE,
  lockHeavyJudged,
  lockHeavyStatements,
  migrationLockHeavy,
} from './migration-lock-lint';
export type { ContractedColumn } from './not-null-contract';
export type { PostgresStatsSampler } from './pg-stats-gauges';
export {
  POSTGRES_STATS_INTERVAL_MS,
  postgresStatsSampler,
  startPostgresStatsGauges,
} from './pg-stats-gauges';
export type {
  PgliteClient,
  PgliteDriver,
  PgliteLoader,
  PgliteModule,
  PgliteOptions,
  PgliteResult,
} from './pglite';
export {
  PGLITE_FIX,
  PGLITE_MEMORY,
  PGLITE_MISSING,
  PGLITE_PACKAGE,
  pgliteClient,
  pgliteDataDir,
} from './pglite';
export type { PgliteBranchInfo, PgliteBranchOptions } from './pglite-branch';
export { branchPglite, pgliteBranchDir } from './pglite-branch';
export type { LinkedExtensions, PgliteExtensionLoader } from './pglite-extensions';
export { linkPgliteExtensions } from './pglite-extensions';
export { pgliteVersion } from './pglite-snapshot';
export type { PoolProfile } from './pool-profile';
export {
  POOL_MAX_ENV,
  POOL_PROFILES,
  poolMaxFromEnv,
  poolProfileFor,
  WORKER_POOL_RESERVE,
} from './pool-profile';
export { longestAnswerMs } from './pool-sweep';
export type { PoolShortfall, WorkerPoolOptions } from './pool-worker';
export {
  notePoolShortfall,
  POOL_BELOW_CONCURRENCY,
  poolBelowConcurrency,
  workerPoolFor,
  workerPoolMax,
} from './pool-worker';
export type { PoolerMode, StatementBound } from './pooler';
export {
  lostStatementBound,
  POOLER_ENV,
  POOLER_WAIT_MS,
  poolerFromEnv,
  poolerSessionRequired,
  statementBound,
} from './pooler';
export type { FramedReads } from './prepared-reads';
export type { ReadTransactionOptions } from './read-transaction';
export { withReadTransaction } from './read-transaction';
export type { ReadOnlyQueryOptions, ReadOnlyQueryResult } from './readonly-query';
export { readOnlyQuery } from './readonly-query';
export type { ReadOnlyRoleOptions } from './readonly-role';
export { ensureReadOnlyRole, READONLY_ROLE } from './readonly-role';
export type {
  ReplicaStats,
  ReplicatedClient,
  ReplicatedClientOptions,
} from './replica-client';
export { BREAKER_COOLDOWN_MS, BREAKER_FAILURES, replicatedClient } from './replica-client';
export { formatPosition, parsePosition, primaryPosition } from './replica-position';
export { isPlainRead } from './replica-route';
export type { ReplicaReadsOptions, ReplicaScope } from './replica-scope';
export {
  markScopeWrote,
  readsPrimary,
  withPrimaryReads,
  withReplicaReads,
} from './replica-scope';
export { recordRetired } from './retired';
export type { RollingUnsafeKind, RollingUnsafeStatement } from './rolling';
export {
  hasRollingUnsafeMarker,
  ROLLING_UNSAFE_MARKER,
  retiredColumnsIn,
  rollingUnsafeStatements,
  unretiredColumnsIn,
} from './rolling';
export { migrationRollingUnsafe } from './rolling-errors';
export { rowSecureClient, rowSecureClientWithReach } from './row-secure-client';
export { actsAsSql, CROSS_TENANT_SETTING, enableRowSecuritySql } from './row-security';
export { holdMigratorRole } from './row-security-migrator';
export type { RowSecurityReach } from './row-security-reach';
export { reachesRowSecurity } from './row-security-reach';
export { rowSecurityReachOf } from './row-security-reach-catalog';
export type { RowSecurityReachWatch } from './row-security-reach-live';
export { watchRowSecurityReach } from './row-security-reach-live';
export type { RowSecurityRole } from './row-security-role';
export { assertRowSecurityBinds, assertServingRoleOwnsNothing } from './row-security-role';
export {
  APP_ROLE,
  MIGRATOR_ROLE,
  ROW_SECURITY_ROLES_LOCK,
  rowSecurityRolesSql,
  serveAsAppRole,
} from './row-security-roles';
export { sameTenantKeyName } from './same-tenant';
export { announceSchemaChange, SCHEMA_CHANGED_CHANNEL } from './schema-changed';
export { SIBLING_SCOPE_WAIT_MS } from './sibling-turn';
export type { SlowStatementLogOptions } from './slow-statement-log';
export {
  SLOW_STATEMENT_THRESHOLD_MS,
  SLOW_STATEMENT_WINDOW_MS,
  slowStatementLog,
} from './slow-statement-log';
export type {
  SidecarJson,
  SnapshotChange,
  SnapshotState,
  SnapshotTrouble,
} from './snapshot-change';
export {
  brokenSnapshot,
  SNAPSHOT_NEEDS,
  sidecarHash,
  snapshotChange,
  snapshotStates,
} from './snapshot-change';
export { snapshotJson } from './snapshot-json';
export { parseSnapshot } from './snapshot-parse';
export type { SqlFragment } from './sql';
export { identifier, join, literal, raw, shellInertIdentifier, sql } from './sql';
export { stripSqlNoise, stripSqlNoiseKeepingIdentifiers } from './sql-noise';
export { dollarTagAt, endOfBlockComment } from './sql-scan';
export { statementTables } from './sql-tables';
export type { DbSqlStateCode } from './sqlstate';
export { DB_SQLSTATE_CODES, isRetryableState, SQLSTATE, sqlState } from './sqlstate';
export type { StatementBoundOptions } from './statement-bound';
export { withStatementTimeout } from './statement-bound';
export { statementFingerprint, statementKind, statementVerb } from './statement-shape';
export { statementsOf } from './statement-split';
export type { AutovacuumParameter, TableAutovacuum } from './table-autovacuum';
export type { TableStorage, TableStorageOptions } from './table-storage';
export { storageAlters, tableDdl, tableStorage } from './table-storage';
export type { LiveTableStorage, TableStorageDifference } from './table-storage-drift';
export { readTableStorageDrift, tableStorageDrift } from './table-storage-drift';
export {
  completeTransaction,
  currentTx,
  liveTxConnection,
  outsideTransaction,
  withTransaction,
} from './transaction';
export {
  commitUnknown,
  siblingScopeTimeout,
  transactionAborted,
} from './transaction-errors';
export { ambientScopeGuard, refuseAbandoned } from './transaction-guard';
export type { DbTx, IsolationLevel, TransactionOptions } from './transaction-options';
export { beginStatement } from './transaction-options';
export { transactionLive, transactionRevision } from './transaction-revision';
export { setTransactionSettings, transactionSettings } from './transaction-settings';
export type { GeneratableForm } from './ungeneratable';
export { GENERATABLE_FORMS, ungeneratableStatements } from './ungeneratable';
export type { UnrenderedDeclaration } from './unrendered';
export { unrenderedComment, unrenderedOf } from './unrendered';

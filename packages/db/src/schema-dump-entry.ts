// `@ultimat3/db/schema-dump`: the whole schema as files, and the drift checks over them. Its own
// entry because only three callers ever run it — `x db gen`, `x db migrate` and the gate's `drift`
// step — while `@ultimat3/db` is imported by every role of every app: on the barrel these modules
// were evaluated by every web, worker and scheduler pod to serve nothing. The fork check too.

export type { CalendarPartitionsOptions } from './calendar-partitions';
export { calendarPartitions, databaseClock } from './calendar-partitions';
export type {
  CatalogColumn,
  CatalogConstraint,
  CatalogDescription,
  CatalogDomain,
  CatalogEnum,
  CatalogExtension,
  CatalogForeignKey,
  CatalogFunction,
  CatalogIndex,
  CatalogOwnedSequence,
  CatalogReplicaIdentity,
  CatalogSequence,
  CatalogTable,
  CatalogTrigger,
  CatalogType,
  CatalogUnrendered,
  CatalogView,
} from './catalog';
export { emptyCatalog } from './catalog';
export type { SchemaDumpDifference, SchemaDumpDifferenceKind } from './dump-drift';
export {
  compareSchemaDump,
  reloadDifferences,
  schemaDumpDifferenceOf,
  schemaDumpDrift,
} from './dump-drift';
export type { IntrospectCatalogOptions } from './introspect-catalog';
export { introspectCatalog } from './introspect-catalog';
export type {
  ForkCollision,
  ForkLoss,
  ForkNameKind,
  ForkObjectKind,
  ForkStale,
  ForkStaleIndex,
  ForkUnresolvedIndex,
  MigrationFork,
} from './migration-fork';
export { migrationFork } from './migration-fork';
export { unexpectedObjects } from './object-drift';
export type { RenderSchemaDumpOptions, SchemaDumpFile } from './schema-dump';
export { renderSchemaDump } from './schema-dump';
export type { CalendarPartitions } from './schema-dump-partitions';
export type { LoadSchemaDumpOptions, SchemaLoadReport } from './schema-load';
export { loadSchemaDump } from './schema-load';

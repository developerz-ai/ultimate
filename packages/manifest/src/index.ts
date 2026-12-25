// Public API of @ultimat3/manifest. Explicit — `x verify`, `x manifest`, and the MCP
// `manifest.read` resource are all built from exactly these exports.

export type { HydrateStrategy, OfflineStrategy, RenderMode } from '@ultimat3/core';
export type { AgentsMdCheck, CheckAgentsMdInput } from './agents-md';
export {
  AGENTS_MD_FILENAME,
  AGENTS_MD_MAX_BYTES,
  assertAgentsMd,
  checkAgentsMd,
} from './agents-md';
export type { ManifestSources } from './build';
export { buildManifest } from './build';
export type { ChangeKind, ManifestChange, ManifestDiff, PageExposure } from './diff';
export { diffManifest } from './diff';
export type { DocEntry, DocEntryKind } from './docs-scan';
export { headerComment, scanInstalledDocs, shortName } from './docs-scan';
export type { DocHit } from './docs-search';
export { nearestTopics, searchDocs } from './docs-search';
export { tokenize } from './docs-tokens';
export type { WikiHeading, WikiOrigin } from './docs-wiki';
export {
  githubSlug,
  isErrorCodesPage,
  scanWikiDocs,
  wikiHeadings,
  wikiSection,
} from './docs-wiki';
export type { EmitInput, EmitResult } from './emit';
export {
  assertNoDrift,
  emitManifest,
  MANIFEST_FILENAME,
  parseManifest,
  readManifest,
  verifyBuildId,
} from './emit';
export type { ManifestErrorCode } from './errors';
export { ManifestFactInvalidError } from './errors';
export type { ModuleFacts, ObservedEdge } from './graph';
export { buildGraph, findNode, impactOf, nodeId, pathBetween } from './graph';
export type {
  AppGraph,
  EdgeProvenance,
  GraphEdge,
  GraphNode,
  GraphNodeKind,
  GraphPath,
  Impact,
  ImpactEntry,
} from './graph-schema';
export { GRAPH_NODE_KINDS, GRAPH_VERSION } from './graph-schema';
export type {
  ActionFact,
  AdminFact,
  AdminResourceFact,
  AdminRouteFact,
  AdminScopeFact,
  ChannelFact,
  ColumnFact,
  ConsumerFact,
  EntityFact,
  ErrorCodeFact,
  JobFact,
  JsonValue,
  Manifest,
  MountFact,
  PolicyFact,
  QueryFact,
  RouteFact,
  TaskFact,
} from './schema';
export { isManifest, MANIFEST_VERSION } from './schema';
export type { MeterFact, RateLimitFact } from './schema-limits';
export type {
  SubjectFact,
  SubjectTableFact,
  SubjectTargetFact,
  SubjectTreatmentFact,
} from './schema-subjects';
export type { FrameworkSourcesInput } from './sources';
export { frameworkSources } from './sources';
export type { VerifyContractInput, VerifyContractResult } from './verify';
export { verifyContract } from './verify';

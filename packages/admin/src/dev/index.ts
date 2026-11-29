// The `/_x` dev dashboard's own door, reached as `@ultimat3/admin/dev`.
//
// A separate door from the package root on purpose: the CLI's only job here is to MOUNT `/_x`,
// so it must never pull `src/*`'s production Solid component tree into every `x dev` process.

export { type DevSourceOptions, defaultDevSources, staticDevSources } from './data';
export type {
  BackfillFact,
  CacheEdgeFact,
  ColumnFact,
  DevSources,
  DriftFact,
  InvalidationFact,
  JobDefFact,
  JobRunFact,
  JobStepFact,
  LiveQueryFact,
  LiveSubscriberFact,
  MailFact,
  MailTemplateFact,
  MailTemplatePreviewFact,
  ManifestFact,
  PolicyFact,
  QueueFact,
  RequestTrace,
  RouteFact,
  SpanKind,
  SqlResult,
  StatementLoopFact,
  TableFact,
  TaskFact,
  TimelineSpan,
} from './facts';
export { type DevPanel, type PanelPayload, panelPayload } from './panel';
export type { CachePanelData } from './panel-cache';
export { assertReadOnly, type DbPanelData, type ReadOnlyVerdict } from './panel-db';
export type { JobsPanelData } from './panel-jobs';
export type { LivePanelData } from './panel-live';
export type { MailPanelData } from './panel-mail';
export type { ManifestPanelData } from './panel-manifest';
export type { PolicyPanelData } from './panel-policy';
export type { RoutesPanelData } from './panel-routes';
export type { TimelinePanelData } from './panel-timeline';
export {
  assertDevOnly,
  DEV_BASE_PATH,
  DEV_PANELS,
  type DevDashboard,
  type DevDashboardOptions,
  devDashboard,
  devShellStyle,
} from './server';
export { DEV_SQL_MAX_ROWS, readOnlySql } from './sql-runner';

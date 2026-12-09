// The chart's rules past the request path: latency, the Postgres server (connections, long
// transactions, autovacuum, replication-slot WAL), the framework schema a rollout must apply first,
// and the volumes a namespace's claims fill. Joined into `CHART_ALERTS`; type-only imports, so no cycle.

import type { AlertScope, ChartAlert } from './scaffold-helm-alert-rules';

type Rule = Omit<ChartAlert, 'anchor'>;

/** `docs/ops/06-runbooks.md`'s heading for the rule: its name, lower-cased. */
const rule = (alert: Rule): ChartAlert => ({ ...alert, anchor: alert.alert.toLowerCase() });

/** 1 GiB of WAL held for one slot: minutes of a busy primary, hours of a quiet one. */
const SLOT_RETAINED_BYTES = 1_073_741_824;

const max = (s: AlertScope, series: string, extra = ''): string =>
  `max by (${s.by}${extra}) (${s.series(series)})`;

export const DEPLOY_ALERTS: readonly ChartAlert[] = [
  rule({
    alert: 'UltimateRequestLatency',
    threshold: 1,
    // Release-wide, never per route: a mechanism's floor, not the app's latency objective — an app
    // with one sets its own threshold, or a per-route rule of its own.
    expr: (s) =>
      `histogram_quantile(0.95, sum by (${s.by}, le) ` +
      `(rate(${s.series('http_request_duration_seconds_bucket')}[5m]))) > ${s.threshold(1)}`,
    for: '10m',
    severity: 'warning',
    summary: 'The p95 of request duration is above the threshold, in seconds',
    description:
      'The release-wide p95 of request duration is above the threshold. First check: which route moved on the chart dashboard, then x db diagnostics --json for slow statements; when every route is slow, read the pool and event loop alerts first, and roll back if it followed a rollout.',
  }),
  rule({
    alert: 'UltimateConnectionsNearMax',
    threshold: 0.8,
    expr: (s) =>
      `max by (${s.by}) (${s.series('db_server_connections')} / ` +
      `${s.series('db_server_max_connections')}) > ${s.threshold(0.8)}`,
    for: '10m',
    severity: 'warning',
    summary: "The Postgres server's open connections are near its max_connections",
    description:
      "The Postgres server's open connections are near max_connections, so the next pod to start is refused (53300). First check: pods times DATABASE_POOL_MAX against max_connections; lower the pool, cap the HPA maxReplicas or put a pooler in front.",
  }),
  rule({
    alert: 'UltimateLongTransaction',
    threshold: 300,
    expr: (s) => `${max(s, 'db_longest_transaction_seconds')} > ${s.threshold(300)}`,
    for: '5m',
    severity: 'warning',
    summary: 'A transaction has been open longer than the threshold, holding back vacuum and locks',
    description:
      'A transaction has been open longer than the threshold, holding locks that block migrations and stopping vacuum. First check: x db diagnostics --json (data.activity.rows, data.blockers.rows), end it with pg_terminate_backend(<pid>), then find the code that left it open.',
  }),
  rule({
    alert: 'UltimateAutovacuumLag',
    threshold: 2,
    expr: (s) => `${max(s, 'db_autovacuum_backlog_ratio')} > ${s.threshold(2)}`,
    for: '30m',
    severity: 'warning',
    summary:
      'A table holds more dead tuples than its autovacuum trigger, and is not being vacuumed',
    description:
      'A table has more dead tuples than twice its autovacuum trigger: autovacuum ran and is not keeping up, or cannot reclaim. First check: x db diagnostics --json (data.deadTuples.rows) for the table, and a long transaction pinning vacuum.',
  }),
  rule({
    alert: 'UltimateReplicationSlotRetention',
    threshold: SLOT_RETAINED_BYTES,
    expr: (s) =>
      `${max(s, 'db_replication_slot_retained_bytes', ', slot')} > ${s.threshold(SLOT_RETAINED_BYTES)}`,
    for: '15m',
    severity: 'warning',
    summary: 'A replication slot holds more WAL on the primary than the threshold, in bytes',
    description:
      "A replication slot holds more WAL on the primary than the threshold: its consumer is down, crash-looping or pointed elsewhere, and the volume fills behind it. First check: the consumer of that slot (select * from pg_replication_slots), then the runbook's replication-slot steps.",
  }),
  rule({
    alert: 'UltimateDbStatsStale',
    // The four rules above read gauges a failed round leaves at their last value: without this, a
    // dead sampler keeps every one of them quiet.
    expr: (s) => `count by (${s.by}) (${s.series('db_stats_sample_ok')} == 0) > 0`,
    for: '15m',
    severity: 'warning',
    summary:
      'The Postgres stats sampler is failing: the connection, transaction, autovacuum and slot values are stale',
    description:
      "The scheduler's Postgres stats sample keeps failing, so the connection, long-transaction, autovacuum and slot alerts read stale values and stay quiet. First check: kubectl logs -l app.kubernetes.io/component=scheduler for db.stats.sample-failed and its cause (a missing grant or a timeout).",
  }),
  rule({
    alert: 'UltimateSchemaUnapplied',
    expr: (s) =>
      `count by (${s.by}, ${s.component}) (${s.series('framework_schema_applied')} == 0) > 0`,
    for: '10m',
    severity: 'critical',
    summary:
      "A role is waiting: its build's framework schema or app migrations are not applied (x db migrate)",
    description:
      "A role is refusing traffic: its build's framework schema or app migrations are not applied to the database (X_FRAMEWORK_SCHEMA_UNAPPLIED, X_APP_MIGRATIONS_UNAPPLIED). First check: run x db migrate --json against that database.",
  }),
  rule({
    alert: 'UltimateVersionSkew',
    expr: (s) => `${max(s, 'framework_schema_major_skew')} > 0`,
    for: '30m',
    severity: 'warning',
    summary: 'Roles run a different major than the newest applied framework schema',
    description:
      "A role serves a build whose major differs from the newest build that applied the framework schema. Mid-rollout it clears on its own; past the duration the rollout stalled or a rollback is half done. First check: kubectl rollout status for each role's deployment, then finish the rollout or roll every role back to one build.",
  }),
  rule({
    alert: 'UltimateVolumeNearFull',
    threshold: 0.85,
    // The kubelet's series, per claim in the release's namespace: the chart mounts no claim, so the
    // volumes this reads are its neighbours' — the database's, most often.
    expr: (s) =>
      `max by (namespace, persistentvolumeclaim) (${s.namespaced('kubelet_volume_stats_used_bytes')} / ` +
      `${s.namespaced('kubelet_volume_stats_capacity_bytes')}) > ${s.threshold(0.85)}`,
    for: '15m',
    severity: 'warning',
    summary: "A persistent volume in the release's namespace is fuller than the threshold",
    description:
      "A PersistentVolumeClaim in the release's namespace is fuller than the threshold, and a full Postgres volume stops every write. First check: df on the database volume, WAL retained by replication slots, then table bloat; grow the claim before it fills.",
  }),
];

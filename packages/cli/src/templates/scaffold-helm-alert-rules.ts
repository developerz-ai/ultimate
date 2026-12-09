// The rule table every Ultimate chart's alerts are written from, renderer-neutral. Only mechanism
// ships (axiom 8): a stalled queue, a dead letter, a lost lease, a dropped frame, error-budget burn,
// job failures, pool, loop and memory saturation, a dead target — and `DEPLOY_ALERTS`' rest. A
// latency OBJECTIVE is the app's: the shipped latency rule is a generous floor it overrides.

import { DEPLOY_ALERTS } from './scaffold-helm-alert-deploy';

/** How an expression names a series and groups its result, per renderer. */
export interface AlertScope {
  /** `name{matchers}` — the scope's own matchers, then `extra`. */
  readonly series: (name: string, extra?: string) => string;
  /** `name{namespace}` — a series the release does not emit (the kubelet's), scoped to its namespace. */
  readonly namespaced: (name: string) => string;
  /** The labels every rule groups by, so one release (or one job) fires one alert. */
  readonly by: string;
  /** The label naming a scrape target's role. */
  readonly component: string;
  /** The label naming one scrape target — a pod, or a plain `instance`. */
  readonly target: string;
  /** The rule's threshold, as the renderer spells it: a value lookup or the default. */
  readonly threshold: (fallback: number) => string;
  /** The error budget as a PromQL scalar: `(1 - <objective> / 100)`. */
  readonly budget: string;
}

export interface ChartAlert {
  readonly alert: string;
  readonly expr: (scope: AlertScope) => string;
  /** The default `alerts.rules.<alert>.threshold`, for a rule whose comparison is a number. */
  readonly threshold?: number;
  readonly for: string;
  readonly severity: 'warning' | 'critical';
  readonly summary: string;
  /** What is wrong and the first check or command, as the operator reads it in the page. */
  readonly description: string;
  /** The heading in `docs/ops/06-runbooks.md` the rule's `runbook_url` lands on. */
  readonly anchor: string;
}

/** `alerts.objective`'s default: the share of requests, in percent, answered without a 5xx. */
export const DEFAULT_OBJECTIVE = 99.9;

/** The PromQL error budget for an objective in percent. */
export const budgetOf = (objective: string): string => `(1 - ${objective} / 100)`;

const rule = (alert: Omit<ChartAlert, 'anchor'>): ChartAlert => ({
  ...alert,
  anchor: alert.alert.toLowerCase(),
});

/** The share of requests answered 5xx over `window`, per release. */
const errorRatio = (s: AlertScope, window: string): string =>
  `(sum by (${s.by}) (rate(${s.series('http_requests_total', 'status="5xx"')}[${window}])) / ` +
  `sum by (${s.by}) (rate(${s.series('http_requests_total')}[${window}])))`;

/**
 * Multi-window burn rate (the SRE workbook's): the long window says the budget is really going,
 * the short one that it still is, so the alert resets minutes after the fault does.
 */
const burn = (s: AlertScope, long: string, short: string, factor: number): string =>
  `${errorRatio(s, long)} > ${s.threshold(factor)} * ${s.budget} and ` +
  `${errorRatio(s, short)} > ${s.threshold(factor)} * ${s.budget}`;

export const CHART_ALERTS: readonly ChartAlert[] = [
  rule({
    alert: 'UltimateQueueStalled',
    threshold: 300,
    expr: (s) =>
      `max by (${s.by}, queue) (${s.series('queue_oldest_ready_seconds')}) > ${s.threshold(300)}`,
    for: '5m',
    severity: 'warning',
    summary: 'A queue has a due job nothing has claimed for longer than the threshold',
    description:
      'A queue has had a due job unclaimed past the threshold: no worker is claiming that queue. First check: a worker Ready and serving it (WORKER_QUEUES; kubectl get pods -l app.kubernetes.io/component=worker), and queue_demand not pinned at the HPA maxReplicas.',
  }),
  rule({
    alert: 'UltimateDeadLetters',
    expr: (s) => `max by (${s.by}, queue) (${s.series('queue_dead_jobs')}) > 0`,
    for: '5m',
    severity: 'warning',
    summary: 'A queue holds dead-lettered jobs',
    description:
      "A queue holds dead-lettered jobs, runs that exhausted their retries and will not run again by themselves. First check: the worker logs for the job's X_* code, then follow the runbook's dead-letter steps to fix and replay them.",
  }),
  rule({
    alert: 'UltimateLeaseLost',
    expr: (s) => `sum by (${s.by}, queue) (rate(${s.series('job_leases_lost_total')}[5m])) > 0`,
    for: '5m',
    severity: 'warning',
    summary: 'Job leases are lapsing while their jobs still run, so jobs run twice',
    description:
      "A queue re-delivered a job its first worker was still running, so the job's side effects may run twice. First check: process_event_loop_lag_seconds and the worker's CPU limits (a blocked loop or throttled pod cannot renew its lease), and that the job's writes are idempotent.",
  }),
  rule({
    alert: 'UltimateFramesDropped',
    expr: (s) => `sum by (${s.by}) (rate(${s.series('channel_frames_dropped_total')}[5m])) > 0`,
    for: '5m',
    severity: 'warning',
    summary: 'Sync nodes are dropping channel frames to socket backpressure',
    description:
      "Sync nodes are dropping channel frames to clients whose sockets cannot keep up; those clients must re-read. First check: connections per sync pod against its ceiling and the pods' CPU, and scale roles.sync out before raising anything per pod.",
  }),
  rule({
    alert: 'UltimateServerErrors',
    threshold: 0.05,
    expr: (s) =>
      `sum by (${s.by}) (rate(${s.series('http_requests_total', 'status="5xx"')}[5m])) / ` +
      `sum by (${s.by}) (rate(${s.series('http_requests_total')}[5m])) > ${s.threshold(0.05)}`,
    for: '10m',
    severity: 'critical',
    summary: 'The share of requests answered 5xx is above the threshold',
    description:
      'More than the threshold of HTTP requests are answered 5xx. First check: group the application logs by X_* code; if the rise followed a rollout, roll back the image (kubectl rollout undo deployment/<role>).',
  }),
  rule({
    alert: 'UltimateErrorBudgetFastBurn',
    threshold: 14.4,
    expr: (s) => burn(s, '1h', '5m', 14.4),
    for: '2m',
    severity: 'critical',
    summary: 'The error budget is burning fast enough to spend 2% of a 30-day budget in an hour',
    description:
      'The 5xx share is above the fast-burn factor times the error budget over the last hour and the last 5 minutes: at this rate 2% of a 30-day budget is gone in an hour. First check: a rollout in the last hour (roll back the image), otherwise group the logs by X_* code.',
  }),
  rule({
    alert: 'UltimateErrorBudgetSlowBurn',
    threshold: 6,
    expr: (s) => burn(s, '6h', '30m', 6),
    for: '15m',
    severity: 'warning',
    summary: 'The error budget is burning fast enough to spend 5% of a 30-day budget in six hours',
    description:
      'The 5xx share is above the slow-burn factor times the error budget over six hours and 30 minutes: 5% of a 30-day budget is going in six hours. A slow leak, not a page-now fault. First check: break http_requests_total down by route to find the one route or dependency, and set alerts.objective to the real target rather than raising the factor.',
  }),
  rule({
    alert: 'UltimateJobFailures',
    threshold: 0.1,
    expr: (s) =>
      `sum by (${s.by}, queue) (rate(${s.series('jobs_total', 'outcome=~"failed|dead"')}[15m])) / ` +
      `sum by (${s.by}, queue) (rate(${s.series('jobs_total')}[15m])) > ${s.threshold(0.1)}`,
    for: '15m',
    severity: 'warning',
    summary: "The share of a queue's job runs that fail is above the threshold",
    description:
      "More than the threshold of a queue's job runs end failed or dead. First check: the worker logs for the job's X_* code; a dependency outage shows on every queue at once.",
  }),
  rule({
    alert: 'UltimatePoolSaturated',
    threshold: 0,
    expr: (s) =>
      `max by (${s.by}, ${s.target}) (${s.series('db_pool_waiting')}) > ${s.threshold(0)}`,
    for: '5m',
    severity: 'warning',
    summary: 'Statements are queuing for a database connection: the pool is at its ceiling',
    description:
      "A pod has statements queuing for a database connection: its pool is at DATABASE_POOL_MAX. First check: db_client_operation_duration_seconds for a slow statement holding connections; raise the pool only if Postgres max_connections has room for every pod's pool.",
  }),
  rule({
    alert: 'UltimateEventLoopLag',
    threshold: 0.5,
    expr: (s) =>
      `histogram_quantile(0.99, sum by (${s.by}, ${s.target}, le) ` +
      `(rate(${s.series('process_event_loop_lag_seconds_bucket')}[5m]))) > ${s.threshold(0.5)}`,
    for: '10m',
    severity: 'warning',
    summary: 'A process runs its timers late: the event loop is blocked or the pod is starved',
    description:
      "A pod's p99 event loop lag is above the threshold, so its timers, lease renewals, heartbeats and probes run late. First check: a long synchronous step, or a CPU limit throttling the pod (compare process_cpu_seconds_total with the limit).",
  }),
  rule({
    alert: 'UltimateMemoryNearLimit',
    threshold: 0.9,
    expr: (s) =>
      `max by (${s.by}, ${s.target}) (${s.series('process_resident_memory_bytes')} / ` +
      `${s.series('process_memory_limit_bytes')}) > ${s.threshold(0.9)}`,
    for: '10m',
    severity: 'warning',
    summary: "A process holds more of its container's memory limit than the threshold",
    description:
      "A pod holds more of its container's memory limit than the threshold; the next growth is an OOMKill. First check: whether usage grew after a deploy (a leak to bisect) or sits flat and high (raise roles.<role>.resources.limits.memory).",
  }),
  rule({
    alert: 'UltimateTargetDown',
    expr: (s) => `count by (${s.by}, ${s.component}) (${s.series('up')} == 0) > 0`,
    for: '5m',
    severity: 'critical',
    summary: 'A role has a scrape target that is down',
    description:
      'A scrape target of one role reads up == 0: the pod is gone, crash-looping, or its metrics port is fenced off. First check: kubectl get pods -l app.kubernetes.io/component=<role>; a Running pod still down is networkPolicy.metricsFrom not admitting the Prometheus namespace.',
  }),
  ...DEPLOY_ALERTS,
];

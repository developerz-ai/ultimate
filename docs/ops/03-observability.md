# Observability

Alert on what a user feels. Page only on what a human must act on **now**. Everything else is a
dashboard.

## What Ultimate emits today

`As of 2026-12`, verified against this repo — not assumed.

| Signal | State | Consequence |
|---|---|---|
| Structured JSON logs, one line per event | **shipped** — [`packages/core/src/logger.ts`](../../packages/core/src/logger.ts) | works today: collect stdout, no app change |
| `/healthz` and `/readyz`, both returning a JSON body — the verdict for everyone, the named checks for a peer in `healthDetailPeers` (default `['loopback']`) | **shipped** — `registerReadinessCheck(name, check)`, and `/readyz` is ready only when the state is ready **and** every check passes — and `every` over an EMPTY registry is vacuously true, so a process that registered no check answers **200** while checking nothing. `HealthReport.registered` is the field that tells those apart; read it, not just `ok`. Today the boot registers `database`, and `transport` where the transport can be disconnected ([`packages/core/src/lifecycle.ts`](../../packages/core/src/lifecycle.ts)) | works today: probes and blackbox checks. **`ReadinessCheck` is `() => boolean` — synchronous by design.** A probe that awaits a dependency turns a slow dependency into a wedged endpoint and then a restart loop, so whoever owns the dependency keeps a boolean fresh and the check just reads it. `/healthz` deliberately ignores the checks: a database outage that failed liveness everywhere would restart the whole fleet |
| OTel-shaped spans, trace context propagated as `traceparent` | **shipped** — [`packages/core/src/telemetry.ts`](../../packages/core/src/telemetry.ts) | nothing leaves the process until an OTLP endpoint is set, next row |
| OTLP export of spans, metrics and logs | **shipped** — OTLP/HTTP JSON over `fetch`, no new dependency; the boot installs one exporter per signal ([`packages/cli/src/otlp-export.ts`](../../packages/cli/src/otlp-export.ts)) | set `OTEL_EXPORTER_OTLP_ENDPOINT` to a collector's HTTP receiver, nothing to register. One signal alone: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `_METRICS_ENDPOINT` or `_LOGS_ENDPOINT`. The log lines still go to stdout, so a shipper that also collects stdout stores each twice: pick one path. Spans go in batches, one batch at a time, in the order the spans ended: a child ends first and is sent before its parent, and a backend joins the two by id |
| Head-based sampling | **shipped** — `parentBasedRatioSampler`, `OTEL_TRACES_SAMPLER_ARG` | `span.end()` honours `traceFlags`, so an upstream's do-not-sample decision is respected instead of propagated and ignored |
| Retry of a transient OTLP export | **shipped** — `postOtlp` ([`packages/core/src/otlp-post.ts`](../../packages/core/src/otlp-post.ts)) sends a batch again on 429, 502, 503, 504 or a transport failure: 3 attempts, full jitter, `Retry-After` honoured, all inside the exporter's `timeoutMs` (default 10 s, the whole export) | nothing to wire. A collector rolling restart no longer drops a window. Any other status is one POST; the last outcome is one `otlp export rejected`/`failed` line per batch with `attempts`. A collector that accepted then answered 503 gets the batch twice: span ids dedupe at the backend |
| `/metrics` in the Prometheus text format, on every role | **shipped** — [`packages/cli/src/metrics-endpoint.ts`](../../packages/cli/src/metrics-endpoint.ts), served on `METRICS_PORT` (9090), **not** the app's port | scrape it; see [Scrape config](#scrape-config) |
| Error reporting: caught server faults, with code, cause and `fix:` | **shipped as a seam** — [`packages/core/src/error-reporter.ts`](../../packages/core/src/error-reporter.ts), wired for HTTP, jobs and realtime | the default reporter is a no-op; set `SENTRY_DSN` to switch the shipped transport on |
| `x logs tail [--role <role>]` | **shipped**, for the DEV log only (`.x/logs/`) | a deployed role's logs are the platform's: `kubectl logs`, `docker compose logs`, or the log store of row 1 |

These are the series the framework emits, and `scripts/ops-metric-series.test.ts` is red on one a
package declares and this page does not name. The request, connection, queue and job counters are
declared in [`packages/core/src/runtime-metrics.ts`](../../packages/core/src/runtime-metrics.ts); each
has exactly one emitter:

| Series | Type | Labels | Emitted by |
|---|---|---|---|
| `http_requests_total` | counter | `method`, `route` (PATTERN), `status` (CLASS) | the HTTP pipeline, once per request, error paths included |
| `http_request_duration_seconds` | histogram | same three | same call |
| `connections` | gauge | none | the sync node's socket table, `+1`/`-1` |
| `queue_depth` | gauge | `queue` | the worker, throttled to one read per 15s. The queue's GLOBAL backlog: every worker publishes the same number, so aggregate with `max`, never `sum`. The backlog alert's series; the worker no longer scales on it |
| `queue_demand` | gauge | `queue` | the worker, beside `queue_depth`, and only when `stats()` shows work: running on a serving worker plus due rows on an unpaused queue. What the worker HPA reads. Every serving worker publishes the same number and a draining one 0, so aggregate with `max by (queue)`, never `sum` |
| `jobs_total` | counter | `queue`, `outcome` (`ok`\|`failed`\|`dead`) | the worker's outcome path |
| `jobs_retried_total` | counter | `job`, `code` (the thrown `X_*`, or `uncoded`) | `executeJob`, once per attempt that failed and went back to the queue (`packages/jobs/src/execute-report.ts`). Where a retry is counted: it never reaches the error tracker unless its job opts in |
| `job_leases_lost_total` | counter | `queue` | the worker's lease heartbeat, once per job whose window lapsed |
| `breaker_transitions_total` | counter | `name`, `to` (`closed`\|`open`\|`half-open`) | `@ultimat3/core`'s `breaker()`, once per state change — the AI gateway's per-provider breakers (`ai.<provider>`) and the replica router's (`db.replica`) included. A rising `to="open"` is a dependency down |
| `queue_oldest_ready_seconds` | gauge | `queue` | the worker, beside `queue_depth` — how long the oldest waiting job has waited (`packages/jobs/src/metrics.ts`) |
| `queue_dead_jobs` | gauge | `queue` | the worker, beside `queue_depth` — dead-lettered jobs still on the table |
| `channel_frames_dropped_total` | counter | none | the sync node, per channel frame a socket's backpressure dropped (`packages/realtime/src/socket.ts`) |
| `channel_replay_gaps_total` | counter | none | the sync node, per `replay-gap` a socket took (`packages/realtime/src/channel-gaps.ts`) |
| `channel_removals_skipped_total` | counter | none | the sync node, per channel record removal it could not route: the old row image lacked the channel's params, i.e. the table is not `REPLICA IDENTITY FULL` (`packages/realtime/src/channel-records.ts`). Logged as `channel.removal_skipped` with the channel and table |
| `deprecated_calls_total` | counter | primitive, `name` | a call served by a declaration marked deprecated (`packages/core/src/deprecation.ts`) |
| `process_resident_memory_bytes`, `process_heap_used_bytes`, `process_heap_total_bytes`, `process_external_memory_bytes` | gauge | none | every role, read at scrape time (`packages/core/src/process-metrics.ts`) |
| `process_cpu_seconds_total` | counter | none | every role, fed once a second; the boot's CPU is counted at start |
| `process_event_loop_lag_seconds` | histogram | none | every role: how late a 1,000 ms timer fired, one sample a second |
| `process_start_time_seconds` | gauge | none | every role |
| `process_memory_limit_bytes` | gauge | none | every role whose container has a limit, read once at start (cgroup `memory.max`) |
| `process_info` | gauge | `role` | every role; always 1 — join on it to split any `process_*` series by role |
| `db_pool_max`, `db_pool_in_use`, `db_pool_waiting` | gauge | none | every role that opened a pool, derived from demand (`packages/db/src/pool-gauge.ts`) |
| `db_server_connections`, `db_server_max_connections`, `db_longest_transaction_seconds`, `db_autovacuum_backlog_ratio` | gauge | none | the scheduler alone, every 15 s, over an external database (`packages/db/src/pg-stats-gauges.ts`) |
| `db_replication_slot_retained_bytes` | gauge | `slot` | the same round: WAL the primary keeps for one logical slot |
| `db_stats_sample_ok` | gauge | none | the same round: 0 when it failed, and the five series above hold their last good value |
| `framework_schema_applied`, `framework_schema_major_skew` | gauge | none | every serving role, once per check of its schema (`packages/core/src/schema-metrics.ts`) |
| `job_worker_in_flight`, `job_worker_capacity` | gauge | none | the worker: jobs this process runs now, and the most it may. Per process, so `sum` across pods is the fleet — unlike `queue_depth` (`packages/jobs/src/metrics.ts`) |
| `job_duration_seconds` | histogram | `queue`, `outcome` (`ok`\|`error`) | the worker, once per run (`packages/core/src/metrics-semconv.ts`) |
| `db_client_operation_duration_seconds` | histogram | `db_system_name`, `db_operation_name` (the leading keyword, else `other`), `error_type` on a failure | every role that queries Postgres, once per statement (same file) |
| `gen_ai_client_token_usage` | histogram | `gen_ai_provider_name`, `gen_ai_request_model`, `gen_ai_token_type`, `gen_ai_operation_name` | an `llm()` call that reached a model, input and output tokens apart (same file) |
| `http_refusals_total` | counter | `code` | the HTTP pipeline, per 4xx (or a 503 marked routine): what the error monitor does not get (`packages/http/src/refusal-log.ts`) |
| `undeclared_errors_total` | counter | `primitive`, `name`, `code` | a handler that threw a 4xx outside its `errors:` list, in production; elsewhere it throws `X_ERROR_UNDECLARED` (`packages/core/src/declared-errors.ts`) |
| `otlp_dropped_total` | counter | `signal` | the OTLP exporter, per span or log record dropped from a full queue (`packages/core/src/otlp-batch.ts`) |
| `web_vital_seconds`, `web_vital_cls` | histogram | `route` (PATTERN); the first also `metric` | the web role, per beacon a real browser sent ([Observability](../../wiki/Observability.md)) |
| `queue_wake_live` | gauge | none | the worker: 1 while its `LISTEN` session is proven, 0 while jobs start on the poll alone (`packages/cli/src/role-wake.ts`) |

**What a pod costs, and what is growing.** `As of 2026-10` every role answers the `process_*`
series, so memory is a query rather than a `kubectl top`:

| Question | Query |
|---|---|
| RSS per role | `process_resident_memory_bytes * on (pod) group_left (role) process_info` |
| is it the JS heap? | `process_heap_used_bytes` rising with RSS — a retained structure. Flat while RSS rises: memory outside the heap |
| CPU per role | `rate(process_cpu_seconds_total[5m]) * on (pod) group_left (role) process_info` |
| is the loop stalling? | `histogram_quantile(0.99, rate(process_event_loop_lag_seconds_bucket[5m]))` |
| is the pool saturated? | `db_pool_waiting > 0` for more than a scrape; `db_pool_in_use / db_pool_max` is utilisation |
| how often does it restart? | `changes(process_start_time_seconds[1h])` |

`worker` and `scheduler` import the API index and every app module that brings no component or
stylesheet with it — never the pages. A job the manifest names that such a load did not register
is answered by importing everything and logged as `X_ROLE_LOAD_INCOMPLETE`: the role still runs
every job, and costs what the web role costs until the `fix:` is applied.

Labels are deliberately low-cardinality: the route **pattern** and the status **class**, never a
concrete path or a user id. The one series with a job name is `jobs_retried_total{job,code}`, bounded by the app's job
registry, never by input. A label an attacker chooses is a label that decides how
much memory your monitoring stack allocates.

**Read this before enabling autoscaling.** [`docker/helm/values.yaml`](../../docker/helm/values.yaml)
declares per-role HPAs targeting custom metrics named `rps` and `connections` (type `Pods`) and
`queue_demand` (type `External`: every serving worker publishes the same number, so the adapter
must expose it deduplicated — `max by (queue) (queue_demand)`, never `sum` — and the HPA divides it
by the replica count, so set `targetAverageValue` to one pod's `jobs.maxInFlight`, as `x deploy`
does when it is declared; read as a `Pods` metric it asked for N times the workers the queue needed). Either
type needs an emitter, a scrape **and** a custom metrics adapter that turns the
scraped series into the metric name the HPA asks for. The chart now ships the first two —
container port `metrics` on every serving role, a Service that publishes it, and a `ServiceMonitor`
wherever the cluster serves the operator's kind (`serviceMonitor.enabled: auto`) — but **not** the adapter, and `rps` in particular is a rate the
adapter has to derive (`rate(http_requests_total[1m])`); no process emits a series with that name.
The two adapter rules are that and `max by (queue) (queue_demand)`.
Until prometheus-adapter (or equivalent) is installed and configured, those HPAs still read
`<unknown>`. Either wire the adapter first, or set `roles.<role>.autoscaling.enabled: false` and
pin `replicas`.

## What you get with zero app changes

Cluster-level exporters see everything that matters for the failure modes that actually happen. None
of the alerts in the baseline table below need a line of app instrumentation.

| Source | Gives you |
|---|---|
| kube-state-metrics | pod waiting reasons, deployment replica counts, node readiness, CronJob success times |
| node-exporter | node CPU, memory, disk, load |
| kubelet volume stats | PVC fullness |
| your ingress controller | request rate and status-code ratios per service |
| cert-manager | certificate expiry timestamps |
| a log shipper (DaemonSet) | every pod's stdout, labelled with namespace, pod, container |

Ultimate's logs are already JSON, so the log store parses them into queryable fields without a
parsing stage.

## Signal paths

| Signal | Path | Retention (real production values) |
|---|---|---|
| Metrics | pod → `ServiceMonitor` → Prometheus scrape | 15d, size-capped at 15GiB on a 20Gi volume |
| Logs | pod stdout → shipper DaemonSet → log store | 30d, in S3-compatible object storage |
| Traces | app OTLP → collector `:4318` / `:4317` → trace store | 7d, same object store, different prefix |
| Alerts | Prometheus evaluates a rule → Alertmanager routes → chat/pager | n/a |

Size the metrics volume **above** the retention cap. A busy period fills the disk before the
time-based GC ever runs; `retentionSize` below the volume size is what stops that.

The OTLP port confusion that costs people an afternoon does not apply here, because there is
nothing to choose: this framework speaks **OTLP/HTTP JSON and nothing else**. Point
`OTEL_EXPORTER_OTLP_ENDPOINT` at the collector's HTTP receiver — `:4318`, not `:4317`. A gRPC
endpoint or `OTEL_EXPORTER_OTLP_PROTOCOL=grpc` is refused at construction with
`X_OTLP_PROTOCOL_UNSUPPORTED` rather than failing later on the wire, and it will stay refused:
gRPC needs HTTP/2 plus protobuf, which is a dependency and a second wire format
([`../idea/18-build-vs-wrap.md`](../idea/18-build-vs-wrap.md)).

## Scrape config

The chart ships it, and renders it by capability: `serviceMonitor.enabled` is `auto`, so the object
appears on any cluster that serves `monitoring.coreos.com/v1/ServiceMonitor` and is skipped where
nothing does. `true` forces it (and `helm install` fails without the CRD), `false` declines it.

That renders one `ServiceMonitor` for the release —
[`docker/helm/templates/servicemonitor.yaml`](../../docker/helm/templates/servicemonitor.yaml) —
selecting every role's Service by `app.kubernetes.io/name` + `instance`, scraping the port **named**
`metrics` at `/metrics`. `targetLabels` carries the role (`app.kubernetes.io/component`) and the
release (`app.kubernetes.io/instance`) onto every series, which is what the chart's alert rules and a
metric adapter key on.

| Decision | Why |
|---|---|
| `auto`, not on | a cluster with no Prometheus operator has no `ServiceMonitor` CRD, and `helm install` fails on an unknown kind rather than skipping it — so the chart asks `.Capabilities` first. `helm template` answers from `--api-versions`: an offline render (GitOps) gets the object only with `--api-versions monitoring.coreos.com/v1/ServiceMonitor` |
| A value already `false` stays off | a deliberate value is honoured; only a missing key or `auto` asks the cluster |
| Its own port (`metricsPort`, 9090), not the app's | `ingress.yaml` routes `/` to web, so `/metrics` on 3000 would be your route patterns and error rates on the internet |
| A Service for **every** role, headless for the ones that take no traffic | `worker`, `scheduler` and `replicator` open no HTTP socket, and `queue_depth` belongs to one of them — a ServiceMonitor needs a Service to select |
| The port **by name**, never the integer | an operator who moves `metricsPort` must not have to remember a second place; the ingress selects `http` by name for the same reason, which is what keeps `/metrics` off the internet |

Discover `ServiceMonitor` objects cluster-wide rather than by a release label; a monitor that
silently does not match its operator's selector looks identical to one that works. If your operator
uses a `serviceMonitorSelector`, put the labels it matches in `serviceMonitor.labels`.

Verify before believing it:

```bash
helm template <release> docker/helm --api-versions monitoring.coreos.com/v1/ServiceMonitor | grep -A3 'name: metrics'
kubectl port-forward deploy/<release>-ultimate-worker 9090:9090 && curl -s localhost:9090/metrics
```

## Error reporting

Every server fault the framework catches goes through one `ErrorReporter`
([`packages/core/src/error-reporter.ts`](../../packages/core/src/error-reporter.ts)), carrying the
error contract intact: stable `X_*` code, cause, and the runnable `fix:` — so whoever is paged
reads the command next to the failure instead of a stack trace.

| Surface | Call site | Reported |
|---|---|---|
| HTTP | the `error-map` stage of the pipeline | `status >= 500` only. A 404 or a 422 is the caller's mistake and the problem document already said so |
| jobs | `executeJob`'s failure path | a dead letter (or a drop) once, as `error`. A retry is **not** reported — the queue recovers from it, and a tracker opens an issue per event (`As of 2026-11-14`): it is counted on `jobs_retried_total{job,code}` instead. A job whose first failure is worth a human declares `retry: { report: 'every-attempt' }`, and its retries are reported as `warning`. `x jobs retry <id>` re-enters the same path; `jobs` has no `run` subcommand |
| realtime | the sync node's frame handler and its detached presence writes | everything that is not a client fault (`X_TOPIC_FORBIDDEN`, `X_SUBSCRIPTION_LIMIT`, `X_PROTOCOL_VERSION`, `X_LIVE_QUERY_UNKNOWN`, `X_CURSOR_STALE`, `X_REBASE_CONFLICT`, `X_FORBIDDEN`, `X_UNAUTHENTICATED`) |

A loop that fails every tick — a database restart — logs a streak, not a line per tick (core's
`failureStreak`): one `error` line (`warn` where the table says so) when it opens, one `info` line with `failures` (the count) when a tick passes again.
A failure with a different cause (another `X_*` code, or another message when uncoded) is logged
again, its line carrying the streak it ends as `previous: { code \| error, failures }`. A restarted
loop starts with no streak.

| Loop | Opens | Closes |
|---|---|---|
| the scheduler's round | `jobs.scheduler.tick-failed` | `jobs.scheduler.tick-recovered` |
| the worker's claim pass | `jobs.worker.tick-failed` | `jobs.worker.tick-recovered` |
| the outbox relay's pass | `jobs.outbox.tick-failed` | `jobs.outbox.tick-recovered` |
| a `LISTEN` session's re-dial | `db.listen.redial_failed` (`warn`) | `db.listen.redialed` |
| the worker wake's subscribe | `jobs.wake.listen-failed` (`warn`) | `jobs.wake.listen-recovered` |
| the worker wake's probe | `jobs.wake.probe-failed` (`warn`) | `jobs.wake.probe-recovered` |
| the worker wake's delivery: a proven session re-proven every 10 s (`reproveEveryMs`) stops delivering — the proof not back within `verifyTimeoutMs` of its send (a pool that has not sent it yet is no verdict: the wake stays proven and the proof is re-sent once the pool answers) | `jobs.wake.lost` (`warn`, `missing` names the silent channels; the loops poll at 2 s) | `jobs.wake.live` |
| publishing the cache busts a bus outage deferred | `cache.broadcast.deferred-failed` (`warn`) | `cache.broadcast.deferred-recovered` |

The default reporter is a **no-op**, so an unconfigured app and every test pay nothing and page
nobody. There is no `x serve` command — a container runs the scaffolded `apps/web/server.ts`,
whose boot (`configureReporting` in
[`packages/cli/src/serve.ts`](../../packages/cli/src/serve.ts)) switches the reporter on when the
environment carries a DSN:

```bash
SENTRY_DSN=https://<publicKey>@<your-monitor-host>/<projectId>
```

The framework ships the *interface* plus one transport that speaks the documented Sentry **envelope**
wire format — the same relationship `metrics-text.ts` has to Prometheus. It names no host, no
organisation and no vendor endpoint: the DSN is your app's typed env, pointing at whatever you run
(the protocol has several self-hostable implementations). A malformed DSN fails the boot with
`X_ERROR_REPORTER_DSN_INVALID`, because a monitor that was never connected looks exactly like an app
that never failed.

Every event is tagged with `release` = the deploy's **build id** — the same value
`x-ultimate-build` carries and the same one `apps/web/server.ts`'s boot computed, never a second
identity — plus `environment`, the `X_*` code, the source (`http`/`job`/`realtime`) and the role.
Group on the envelope's `fingerprint`, never on the code alone: every unclassified throw is
`X_INTERNAL`, so a code-only group is one issue per app. `errorFingerprint(report)` hashes `code`,
`source` and `scope.operation`, plus the top application frame for `X_INTERNAL` (function and
root-relative path, no line or column), and never the cause, an id or the release: two throws
from one line differing only in a row id are one issue, and the same fault after a deploy is the
same issue. A reporter of your own groups on the same call.

To send somewhere else, implement `ErrorReporter` (from `@ultimat3/core/adapter`) and set it as
`errorReporter:` in `export const runtime = { … }`, `apps/web/runtime.ts` — the `errorReporter`
adapter port ([`wiki/Adapters.md`](../../wiki/Adapters.md#errorreporter)); `SENTRY_DSN` still
chains the boot's transport beside it. `configureErrorReporting` takes no `reporter` (31.0.0). In a
test, `await swapAdapter('errorReporter', memoryErrorReporter())` from `@ultimat3/testing`.

### Failure bundles (`failureCapture`)

Off by default — storing what a user sent is the app's decision. `failureCapture: { enabled: true }`
in `app.config.ts` (`x dev`: always on) keeps, for a 5xx at `invoke`/`runQuery`, a bundle in
`x_failures`: the parsed input (`.sensitive()` and secret-named keys masked, and listed), the actor
without its facts, the flags evaluated, the rows repositories answered (sealed columns never), the
failure's instant and build. Written at `reportError`, keyed by the report's own `errorFingerprint`
— the key `x_error_groups` counts under — on its own connection outside the request's rolled-back
transaction; a store that refuses is a `warn` line, never a changed response.

| Bound | Default | Key |
|---|---|---|
| bundles per fingerprint per hour, per process | 5 | `failureCapture.perHour` |
| rows per bundle (past it: `truncated: true`) | 50 | `failureCapture.maxRows` |
| bytes per bundle (rows dropped first, never the input) | 65,536 | `failureCapture.maxBytes` |

Retention is the app's, with no default window: `failurePurgeTarget(postgresFailureStore(), {
keepMs })` in a `purge()` sweep. Who reads: whoever holds `DATABASE_URL` — `x repro --list`,
`x repro <requestId> --write --verify`, `x errors explain <CODE> --recent`.

## The baseline alert set

Every expression below is running in production. The `for:` durations are the ones that survived
contact with real deploys — they are not round numbers picked for looks.

| Alert | Expression | For | Severity |
|---|---|---|---|
| NodeNotReady | `kube_node_status_condition{condition="Ready",status!="true"} == 1` | 5m | critical |
| NodeReadinessMetricsMissing | `absent(kube_node_status_condition{condition="Ready"})` | 15m | critical |
| PodCrashLoopBackOff | `max_over_time(kube_pod_container_status_waiting_reason{reason="CrashLoopBackOff"}[5m]) == 1` | 10m | warning |
| PodImagePullFailing | `max_over_time(kube_pod_container_status_waiting_reason{reason=~"ImagePullBackOff\|ErrImagePull"}[5m]) == 1` | 10m | critical |
| DeploymentNoAvailableReplicas | `(kube_deployment_status_replicas_available == 0) and (kube_deployment_spec_replicas > 0)` | 10m | critical |
| PVCFillingUp | `kubelet_volume_stats_available_bytes / kubelet_volume_stats_capacity_bytes < 0.15` | 10m | warning |
| ScrapeTargetDown | `up == 0` | 30m | warning |
| CertificateExpiringSoon | `cert_expiry_seconds > 0 and cert_expiry_seconds - time() < 7*24*3600` | 1h | warning |
| Ingress5xxSpike | `sum(rate(<ingress>_requests_total{code=~"5.."}[5m])) / sum(rate(<ingress>_requests_total[5m])) > 0.01` | 5m | warning |
| BackupCronJobStale | `time() - kube_cronjob_status_last_successful_time{cronjob=~"..."} > 26*3600` | — | warning |
| BackupCronJobNeverSucceeded | `(kube_cronjob_created{...} < time() - 26*3600) unless on (namespace, cronjob) kube_cronjob_status_last_successful_time{...}` | 1h | critical |
| AlertsSuppressedTooLong | `max(alertmanager_alerts{state="suppressed"}) > 0` | 2h | critical |
| AlertmanagerFailedNotifications | `rate(alertmanager_notifications_failed_total[5m]) > 0` | 10m | critical |

### Why each of those is shaped the way it is

Each row below is a rule that used to be simpler and cost an outage.

**Name the thing you actually measure.** "Node down" sourced from `up{job="node-exporter"} == 0`
proves only *"Prometheus failed to scrape node-exporter"*. A default-deny network policy blocked
Prometheus egress; no node was ever down, but the alert fired, **could not self-clear**, and its
cluster-wide inhibition rule silently muted a critical zero-replicas alert for **seven days**. Source
node readiness from kube-state-metrics, which is scraped over the API server — a genuinely
independent path. The kubelet's own metrics are not independent: same egress, same policy, same
blindness.

**Smooth flickering series or the `for` clock never advances.** The kubelet's restart backoff gives a
crash-looping pod a brief `Running` window every few minutes, and a 30s scrape catches the
`CrashLoopBackOff` reason only about a tenth of the time. Each missed scrape drops the series and
**resets the `for` clock from zero**. Observed: a real crashloop, ten replicas, forty-five minutes,
never fired. `max_over_time(...[5m])` holds the series true across the flicker.

**Then double the `for`.** The `[5m]` smoothing holds the series true for five minutes *past* the last
bad sample. At `for: 5m` the effective grace collapses to about one scrape interval, which pages on a
pod that has already been healthy for four minutes. `for: 10m` is what represents five minutes of
real sustained fault.

**Guard the trivially-true case.** Zero available replicas pages forever on a deployment deliberately
scaled to zero — hence `and kube_deployment_spec_replicas > 0`. A never-issued certificate exports an
expiry timestamp of `0`, and `0 - time()` is enormously negative, so it false-fires until it first
issues — hence `> 0`.

**Aggregate churning labels out of the alert's identity.** If a rule's output labels include something
that flips during the incident — `health_status` cycling Degraded → Progressing → Degraded on each
retry — the series *fingerprint* changes, the pending alert resolves, and the `for` clock restarts.
The alert can run indefinitely on an actively-failing app without ever firing. `max_over_time` does
not help: it is evaluated per series, so a churned-away series still resets. `max by (name, namespace)`
collapses the variants into one stable series.

**Add an `absent()` companion to any alert whose source metric can vanish.** If kube-state-metrics
stops being scraped, the node-readiness series goes absent and the node alert cannot fire *at all* —
a real outage would page nobody. Make the blind spot explicit and page on it. Rate it `critical`,
because a broad node-level inhibition would mute it at `warning`.

**`strategy: Recreate` spends your entire noise budget on every deploy.** Recreate terminates all pods
before starting new ones, so available replicas is zero for the whole rollout and the zero-replicas
alert goes `pending` on every single deploy. It stays silent only because rollouts finish inside the
`for` window — an assumption, not a guarantee, and the margin is thinnest exactly where a migration
runs inside the rollout. Ultimate's chart uses `RollingUpdate` with `maxUnavailable: 0` and runs
migrations in a pre-deploy hook, so this does not bite it. It will bite anything you set to Recreate.

**Verify every metric name against a live scrape.** A wrong metric name is not an error; it is an
alert that silently never fires. Internal collector telemetry in particular may or may not carry a
`_total` suffix depending on a compatibility default, and guessing wrong produces a rule that looks
correct in review and does nothing forever.

## Alerts about alerting

The failure nobody plans for is the alerting path itself.

| Failure | What it looks like | Countermeasure |
|---|---|---|
| The chat relay pod crash-loops | Every webhook delivery fails, silently. Nobody is paged, about anything. | alert on `alertmanager_notifications_failed_total`, and route **that one alert** through an independent delivery path — a native integration rather than the relay |
| A routing config object references a secret that cannot resolve | The operator validates each config object **as a unit** and drops the **whole object** — every receiver in it — leaving only the null receiver. One placeholder in an unused receiver took the main channel down with it. | give any channel you cannot afford to lose its **own** config object; accept that the shared catch-all also matches and the alert posts twice. A duplicate post is cheaper than a silent drop |
| An inhibition rule that cannot clear | A broad "while X fires, suppress all warnings" rule becomes a permanent cluster-wide mute when X is stuck. | alert on suppression itself — `alertmanager_alerts{state="suppressed"}` for 2h. Nothing else watches it; delivery monitoring does not see a mute |
| The whole cluster is down | Nothing in-cluster can page anyone. | an off-cluster dead-man: write a freshness object to shared storage every minute *only while* the alerting brain answers healthy; an off-cluster watcher pages when that object goes stale |
| A dead-man's-switch job whose designed state is "failing" | Reusing a generic backup-freshness rule for it produced a **critical** page reading "backup has never succeeded" for twelve days while every real backup ran fine. | give it its own rule, its own wording, and a severity that matches the actual risk |

## Backup freshness needs two rules, not one

`kube_cronjob_status_last_successful_time` **does not exist until the first success**. A staleness
rule built on it is blind to a job that has never succeeded — never fired, or failing since creation.
The companion rule keys off metric *absence* (`unless on (namespace, cronjob)`) and detects it about
a day later. Slow, but it is the difference between "we have no backups" being noticed and not.

## Alerts on the app's own metrics

**The chart ships the mechanism half.** `templates/alert-rules.yaml` is a `PrometheusRule`, rendered
like the `ServiceMonitor` (`alerts.enabled: auto`), scoped to the release's namespace and instance.
Each rule's `runbook_url` is `alerts.runbookBase` plus its anchor in
[`06-runbooks.md`](./06-runbooks.md), and `alerts.rules.<alert>` overrides `threshold`, `for`,
`severity` or `enabled` per rule. An app whose chart predates them gets both templates from
`x g chart-alerts` (`x doctor` lists them missing); outside Kubernetes, `x g chart-alerts --print`
prints the same rules as plain rule groups for any loader. One table in
`packages/cli/src/templates/scaffold-helm-alert-rules.ts` feeds both, and
`scripts/chart-alerts.test.ts` holds every expression to a series a package declares. The two
burn-rate rules read `alerts.objective` (percent, default 99.9; the chart refuses a value outside
0–100); their factor is the rule's `threshold`.

| Rule | Fires on | Default |
|---|---|---|
| `UltimateQueueStalled` | `queue_oldest_ready_seconds` above the threshold | 300 s, for 5m, warning |
| `UltimateDeadLetters` | `queue_dead_jobs` above zero | for 5m, warning |
| `UltimateLeaseLost` | any `job_leases_lost_total` rate | for 5m, warning |
| `UltimateFramesDropped` | any `channel_frames_dropped_total` rate | for 5m, warning |
| `UltimateServerErrors` | the 5xx share of `http_requests_total` above the threshold | 5%, for 10m, critical |
| `UltimateErrorBudgetFastBurn` | the 5xx share above 14.4 × the budget over 1h AND 5m | for 2m, critical |
| `UltimateErrorBudgetSlowBurn` | the 5xx share above 6 × the budget over 6h AND 30m | for 15m, warning |
| `UltimateJobFailures` | the `failed`/`dead` share of a queue's `jobs_total` over 15m | 10%, for 15m, warning |
| `UltimatePoolSaturated` | `db_pool_waiting` above zero on a pod | for 5m, warning |
| `UltimateEventLoopLag` | p99 `process_event_loop_lag_seconds` on a pod | 0.5 s, for 10m, warning |
| `UltimateMemoryNearLimit` | `process_resident_memory_bytes` ÷ `process_memory_limit_bytes` on a pod | 90%, for 10m, warning |
| `UltimateTargetDown` | `up == 0` for any role's scrape target | for 5m, critical |
| `UltimateRequestLatency` | release-wide p95 of `http_request_duration_seconds` — a floor, not a per-route target | 1 s, for 10m, warning |
| `UltimateConnectionsNearMax` | `db_server_connections` ÷ `db_server_max_connections` | 80%, for 10m, warning |
| `UltimateLongTransaction` | `db_longest_transaction_seconds` — another role's transactions only after `GRANT pg_read_all_stats TO <app role>` (or `pg_monitor`); without it a DBA or migrate-role session reads 0 | 300 s, for 5m, warning |
| `UltimateAutovacuumLag` | `db_autovacuum_backlog_ratio`: the worst table's dead tuples ÷ its autovacuum trigger | 2, for 30m, warning |
| `UltimateReplicationSlotRetention` | `db_replication_slot_retained_bytes`, per `slot` | 1 GiB, for 15m, warning |
| `UltimateDbStatsStale` | `db_stats_sample_ok == 0`: the scheduler's Postgres sample failing, so the four rules above read stale values | for 15m, warning |
| `UltimateSchemaUnapplied` | `framework_schema_applied == 0` on any pod of a role | for 10m, critical |
| `UltimateVersionSkew` | `framework_schema_major_skew` above zero | for 30m, warning |
| `UltimateVolumeNearFull` | `kubelet_volume_stats_used_bytes` ÷ `kubelet_volume_stats_capacity_bytes`, per claim in the release's namespace | 85%, for 15m, warning |

The burn-rate mechanism ships; the objective is the app's value. A latency target is business:
`UltimateRequestLatency` is a release-wide floor that catches a whole build gone slow, and a
per-route objective is the app's rule, written beside the chart's. The `db_server_*`,
`db_longest_transaction_seconds`, `db_autovacuum_backlog_ratio` and
`db_replication_slot_retained_bytes` gauges are sampled by the scheduler role alone, every 15 s, over an external database only
(`packages/cli/src/role-pg-stats.ts`): no scheduler, no series, and those rules never fire. `process_memory_limit_bytes` is the cgroup `memory.max`,
absent on an unbounded pod, so that rule never fires there.

**The chart ships one dashboard**, off by default: `dashboard.enabled: true` renders
`dashboards/ultimate-app.json` as a ConfigMap labelled `grafana_dashboard: "1"` for a Grafana
sidecar. One full-width column (a phone reads it unchanged): requests, latency by route, 5xx share,
statement p95, pool, jobs, queue age, job duration, realtime, memory over limit, CPU, loop lag and
restarts, picked by `namespace` and release from `process_info`. An app chart that predates it gets
the JSON, the ConfigMap and the values block from `x g chart-dashboard` (`x doctor` lists them
missing); without a sidecar, `x g chart-dashboard --print` is the JSON to import.
`scripts/chart-dashboard.test.ts` holds every panel to a declared series. The
table below is the rest of what is worth an alert, the rows above included; `As of 2026-09-23`
every series in it is emitted and scrapable, and a row whose signal comes from outside the app
names that source.
`queue_depth` and `jobs_total` together are what tell a drained queue from a queue nothing is
claiming — depth alone cannot. `job_leases_lost_total` deserves a rule of its own at any non-zero
rate: each point is a job the queue re-delivered while this process was still running it.

| Role | Alert on | Because |
|---|---|---|
| `worker` | `queue_oldest_ready_seconds`, not queue length; `queue_dead_jobs` above zero | length says nothing about whether anything is draining, and a dead-letter table that filled overnight is a rate of zero |
| `sync` | connections per pod against the per-pod ceiling; any `channel_frames_dropped_total` rate | a websocket costs memory while idle; request rate is blind to it. Dropped frames are clients re-reading |
| `replicator` | replication slot lag, and slot inactive — from postgres (`pg_replication_slots`, e.g. postgres_exporter), not from the app | an inactive slot silently accumulates WAL until the database's disk fills |
| `web`, `sync` | `/readyz` check failures by check name | the body names each check — to a peer `configureHttp({ healthDetailPeers })` lists. A blackbox prober in the cluster is not loopback: list `'private'` (or its address) for it, or it reads `{ state, ready, role }` and can alert on the status alone |
| all | build-ID skew across live pods — from kube-state-metrics' pod labels (`app.kubernetes.io/version`, which the chart sets) | a half-finished rollout serving two versions is the shape most version-skew bugs take |

There is **no scheduler-leadership alert**: the app emits no series for who holds the lease (the
lease is a row in `x_scheduler_leader`, readable with SQL). It was listed here and no series backed
it; alerting on an absent series only ever says "no data".

## Routing

| Setting | Value | Why |
|---|---|---|
| Group by | `alertname`, `namespace`, `severity` | one crash-looping deployment collapses into one message, not one per pod |
| Group wait | 30s | let the fan-out arrive before posting |
| Group interval | 5m | — |
| Repeat interval | 12h | long enough not to nag, short enough not to be forgotten |
| The always-firing canary | route to a null receiver | it exists to prove the pipeline, not to notify |

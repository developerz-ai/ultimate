# Observability

One instrumentation bus, OpenTelemetry semantic conventions, and OTLP spans, logs and metrics — all in `@ultimat3/core`, all dependency-free.

`As of 2026-11` (31.0). Stable API — semver from here ([Upgrading](Upgrading)).

Every observer — the OTLP exporters, the semconv histograms, `x dev`'s recorder, the `/_x` panels, an app's own code — is a **subscriber on one bus**. No package keeps a `set*Observer`, `set*Sink`, single-exporter slot or `recent*()` ring buffer of its own: the `boundaries` step refuses one (`X_INSTRUMENT_SLOT_FORBIDDEN`).

## The instrumentation bus

```ts
import { logger, subscribe } from '@ultimat3/core';

// Every slow statement, sampled trace or not — the "subscribe to every slow query" recipe.
const off = subscribe('db.statement', ({ payload }) => {
  if (payload.durationMs > 250) logger.warn('db.slow', { sql: payload.text, ms: payload.durationMs });
});
off(); // the unsubscribe; calling it twice is a no-op
```

| Call | What it does |
|---|---|
| `subscribe(pattern, handler)` | hear an exact name (`'db.statement'`), a dot-SEGMENT prefix (`'entity'` hears `entity.row`, `entity.bulk`, `entity.cross_tenant`; `'ent'` does not compile) or `'*'`. Returns the unsubscribe |
| `subscribed(name)` | whether anything hears `name` — an emitter asks before building a costly payload |
| `instrument(name, payload)` | publish one event |
| `subscriberCount()` / `resetInstrumentation()` | a test's leak check / backstop |

| Rule | |
|---|---|
| Order | handlers run synchronously, on the emitter's stack, in registration order — `tryUseContext()` and `currentSpanContext()` inside one answer for the emitter |
| Sampling | every occurrence is emitted, BEFORE and regardless of trace sampling: a counter sees unsampled traffic. Only `span.end` is sampled spans alone |
| A throwing handler | CONTAINED: the other handlers still run and the emitter never sees it — a subscriber can never break the work it observes (a `mail.deliver` one cannot make a sent message retry; a `policy.decision` one cannot deny). An `async` handler's rejection is contained too. Logged once per handler and event as `instrument.subscriber_failed`; `subscriberFailures()` counts every one |
| Re-entry | a handler may emit other names; one re-emitting its OWN name is not re-delivered (the loop a logging `'*'` subscriber would spin) |
| Cost | no subscriber: one map read per event, no allocation |
| Not on the bus | durable ports — `AuditSink`, `FailureStore` — the error-reporter chain, jobs' internal wake, and `publishEvent`: a domain event is durable data an app consumes, an instrumentation event is a fact about the process that nobody has to hear |

### The events

`INSTRUMENT_EVENTS` is the table as a value. Payload types are exported from `@ultimat3/core`; every timed event carries `durationMs`, and `error` on failure (the value the caller receives). An emitter reports a failed operation too.

| Event | Payload | Span (kind) | Emitted by |
|---|---|---|---|
| `http.request` | `method`, `route` (pattern), `status` | `GET /posts/:id` (server) | `@ultimat3/http` |
| `db.statement` | `text` (parameterised), `values`, `rows`, `attribution?`, `expected?` | `db.<verb>` (client) | `@ultimat3/db` |
| `entity.row` · `entity.bulk` · `entity.cross_tenant` | the row change · the bulk count · the reason | — | `@ultimat3/entity` |
| `policy.decision` | `label`, `allowed`, `code`, `reason`, actor, `surface` | — | `@ultimat3/policy` |
| `action.invoke` · `query.read` | `action` · `query` | `action.<name>` · `query.<name>` (internal) | `@ultimat3/action` · `@ultimat3/query` |
| `job.enqueue` · `job.perform` | `job`, `queue`, `id` (+ `attempt`) | producer · consumer | `@ultimat3/jobs` |
| `ai.llm` | `provider`, `model`, `inputTokens`, `outputTokens`, `cacheHit` | `ai.llm` (client) | `@ultimat3/ai` |
| `render.page` · `render.hole` · `render.isr.regenerate` | `route` (pattern) · + `hole` id · + `path` | internal, `http.route` set | `@ultimat3/render` |
| `outbound.request` | `vendor`, `method`, `host`, `status?` (absent when no answer came) | `outbound.<vendor>` (client) | `outbound()`, `@ultimat3/core/outbound` |
| `mail.deliver` | `transport`, `recipients` (a COUNT — no address rides an event) | client | `@ultimat3/mail` |
| `storage.put` `.get` `.stat` `.copy` `.delete` `.list` | `disk`, `key`, `bytes?` | client | every disk `defineStorage` resolves |
| `storage.multipart` | `disk`, `key`, `op` (`create` · `part` · `complete` · `abort`), `bytes?` (the part's, or the assembled object's) — signing a part URL or listing parts is no event | client | a resolved disk's `multipart` capability |
| `cache.hit` · `cache.miss` · `cache.invalidate` · `cache.tier_failure` | tier + key · tags, busted, errors · the failure | `cache.invalidate` (internal) | `@ultimat3/cache` |
| `span.end` | a `ReadableSpan` — SAMPLED spans only | — | core's tracer |
| `log.record` | `at`, `level`, `message`, `fields` — after redaction | — | core's process logger |
| `process.event_loop_lag` | `lagMs`, `nextInMs` (`null` on a stopped sampler's last reading) — one at start (`lagMs: 0`, the arming), one per `sampleMs` tick (default 1 s), one at stop (`nextInMs: null`); a sampler stopped before its first tick emits the start and stop events only | — | core's process-metrics sampler |

One `render.isr.regenerate` per generation, never per request that joined it. One `outbound.request` per call, retries inside it. A `storage.*` call a driver makes on itself is not counted twice; a driver held directly, never resolved through `defineStorage`, reports nothing.

### Semantic-convention names

Span attribute keys come from `SEMCONV` (no string literal), metric names from `SEMCONV_METRICS`. The legacy `http.method`, `http.status_code`, `http.target`, `db.statement` and `llm.*` attributes are gone (`As of 31.0`). Framework-specific attributes are `ultimate.*`.

| Span | Attributes |
|---|---|
| HTTP server | `http.request.method`, `http.response.status_code`, `http.route`, `url.path`, `url.scheme`, `server.address`, `ultimate.request_id` |
| Database client | `db.system.name` = `postgresql`, `db.query.text` (parameterised, never values), `db.operation.name` |
| Jobs | `messaging.system` = `ultimate`, `messaging.operation.type` (`create` / `process`), `messaging.destination.name` |
| LLM | `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` |
| Outbound | `server.address`, `server.port`, `http.request.method`, `http.response.status_code` — never the path or the query |
| Render | `http.route` |

### An app's own events

Augment the map, then emit with the same `instrument()` — one bus, typed end to end:

```ts
import { counter, instrument, subscribe } from '@ultimat3/core';
import type { Money } from '@ultimat3/money';

declare module '@ultimat3/core' {
  interface InstrumentEventMap {
    'billing.charged': { readonly orgId: string; readonly amount: Money };
  }
}

const charges = counter('billing_charges_total', { unit: '{charge}' });
subscribe('billing', ({ payload }) => charges.add(1, { currency: payload.amount.currency }));
instrument('billing.charged', { orgId: 'org_1', amount: { minor: 1200, currency: 'EUR' } });
```

A name is lowercase dot-segments; the framework's first segments (`INSTRUMENT_EVENTS`) are taken.

## Exporting: OTLP spans, logs and metrics

The container boot (`startOtlpExport`) installs one exporter per signal an endpoint names, each a bus subscriber with its own `close`-phase flush, and releases them on stop:

| Signal | Variable | Subscriber |
|---|---|---|
| traces | `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, else `OTEL_EXPORTER_OTLP_ENDPOINT` + `/v1/traces` | `subscribe('span.end', (e) => otlpSpanExporter().export(e.payload))` |
| logs | `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, else `…_ENDPOINT` + `/v1/logs` | `subscribe('log.record', (e) => otlpLogExporter().export(e.payload))` — the process logger's lines, redacted, joined to the active trace |
| metrics | `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, else `…_ENDPOINT` + `/v1/metrics` | `subscribe('metric.export', (e) => otlpMetricExporter().export(e.payload))`, pushed every 60 s |

Every boot, collector or not, also subscribes `subscribeSemconvMetrics()`: `db_client_operation_duration_seconds` (from `db.statement`), `job_duration_seconds` (from `job.perform`) and `gen_ai_client_token_usage` (from `ai.llm`) — on `/metrics` and over OTLP alike. OTLP/HTTP JSON over `fetch`, no dependency; `_HEADERS` and `_PROTOCOL` are read too. **gRPC on `:4317` is refused** with `X_OTLP_PROTOCOL_UNSUPPORTED` and will stay refused — HTTP/2 plus protobuf is a dependency and a second wire format, so point the collector's HTTP receiver at `:4318`. Scraping `metricsText()` remains equally supported.

Proof, `As of 2026-11-09`: `packages/cli/src/otlp-export.live.test.ts` sends one request through an action that queries Postgres and reads, off the collector's wire, an HTTP server span with the `db.select` client span beneath it in one trace, semconv names only.

**Span cost.** An unsampled span costs 3.3 µs (root) / 2.0 µs (child), against a 1 µs target (`scripts/bench/results/span-overhead.json`, `As of 2026-11-09`): ids and clock reads are still paid before the sampling decision is known. Known gap, pinned by `scripts/bench/span-overhead.bench.test.ts`.

### The service identity

Every span, log record, metric collection, `target_info` line and Sentry event carries one resource. The container boot names it (`serve-boot-telemetry.ts`), env first — before `app.config.ts` loads, so a span the config's own import opens already carries what the deploy said. `As of 2026-11`.

| Attribute | First that is set wins |
|---|---|
| `service.name` | `OTEL_SERVICE_NAME` · `service.name` in `OTEL_RESOURCE_ATTRIBUTES` · `name` in `app.config.ts` |
| `service.version` | `service.version` in `OTEL_RESOURCE_ATTRIBUTES` · the build id (`BUILD_ID`, or the manifest hash an unstamped image computes — the `x-ultimate-build` value) · `APP_VERSION` (`dev` unset) |

- Empty is unset. `OTEL_RESOURCE_ATTRIBUTES` is `key=value,key=value`, values percent-decoded; one malformed pair discards the whole variable with one warn line (the OTel SDK rule), the value never echoed.
- Before the config loads, only the env can answer: a span opened then carries the env's name (or `unknown_service`) and the stamped `BUILD_ID` (else `APP_VERSION`).
- Unbooted — a script, a test — the resource is OTel's own `unknown_service` at `dev`. `configureTelemetry({ serviceName, serviceVersion })` returns its release; `resetTelemetry()` forgets the identity too.
- `x dev` keeps its own recorder and does not name the service.

## Instruments

```ts
import { counter, gauge, histogram } from '@ultimat3/core';

const signups = counter('signups_total', { unit: '{signup}', description: 'completed signups' });
const inflight = gauge('inflight_requests');
const latency = histogram('external_call_seconds', { unit: 's', bounds: [0.1, 0.5, 1, 5] });

signups.add();                            // value defaults to 1
signups.add(3, { plan: 'pro' });
inflight.record(12);
inflight.add(-1);
latency.record(0.42, { host: 'stripe' });
```

| Kind | Methods | Notes |
|---|---|---|
| `counter(name, options?)` | `add(value = 1, attributes = {})` | cumulative and monotonic — a negative delta throws `X_METRIC_VALUE_INVALID` |
| `gauge(name, options?)` | `record(value, attributes = {})`, `add(delta, attributes = {})` | the kind for a number that can fall. `options.observe` supplies a pull callback |
| `histogram(name, options?)` | `record(value, attributes = {})` | `options.bounds` overrides `DEFAULT_HISTOGRAM_BOUNDS` |

`DEFAULT_HISTOGRAM_BOUNDS` is `0.005 0.01 0.025 0.05 0.075 0.1 0.25 0.5 0.75 1 2.5 5 7.5 10` — seconds, so an HTTP or RPC duration needs no bounds of its own.

Defaults when omitted: `unit: '1'`, `description: ''`.

| Failure | Code |
|---|---|
| a name that is not lowercase `snake_case`, or one name declared as two kinds | `X_METRIC_NAME_INVALID` |
| `NaN`, `Infinity`, or a counter decremented | `X_METRIC_VALUE_INVALID` |

Dotted OTel names survive OTLP but not a Prometheus scrape, and the autoscaler reads the scrape — which is why the name rule is `^[a-z_][a-z0-9_]*$` and not a suggestion.

## Attributes

`Readonly<Record<string, string | number | boolean>>`. Every distinct attribute set is its own series, so an attribute carrying an id or a raw path is an unbounded-cardinality bug, not a richer metric.

## Reading them

```ts
import type { MetricExporter } from '@ultimat3/core';
import { collectMetrics, exportMetrics, startMetricExport, subscribe } from '@ultimat3/core';

declare const myExporter: MetricExporter;

collectMetrics(); // a MetricCollection: { at, resource, metrics }
const release = subscribe('metric.export', (event) => myExporter.export(event.payload)); // the seam
exportMetrics(); // one `metric.export` tick; nothing is collected while nobody subscribes
const stop = startMetricExport(60_000); // periodic; the timer is unref'd. Default 60s
```

| Type | Shape |
|---|---|
| `MetricExporter` | **one** method: `export(collection: MetricCollection): void` |
| `MetricCollection` | `{ at, resource, metrics }` — `at` is epoch ms from the configured clock, metrics sorted by name |
| `ReadableMetric` | `{ descriptor, points }` |
| `MetricDescriptor` | `{ name, kind, unit, description }`, `unit` in UCUM |
| `MetricPoint` | `{ attributes, value }` |
| `HistogramPoint` | adds `count`, `min`, `max`, `bounds`, `buckets` — `buckets` is one longer than `bounds`, the last being the `+Inf` overflow |

Temporality is **cumulative**. An exporter is a `metric.export` subscriber on the instrumentation bus, like the span and log exporters, released by its own unsubscribe; `configureMetrics({ clock, enabled })` is configuration only — its `exporter` option left in 31.0.0 ([Upgrading](Upgrading)). `memoryMetricExporter()` is the test double. `resetMetrics()` restores the defaults and clears the series while keeping declarations — test-only.

## The Prometheus body

```ts
import { METRICS_CONTENT_TYPE, METRICS_PATH, metricsText } from '@ultimat3/core';

METRICS_PATH;          // '/metrics'
METRICS_CONTENT_TYPE;  // 'text/plain; version=0.0.4; charset=utf-8'
metricsText();         // the whole scrape body, from a fresh collectMetrics()
```

The body always opens with a `target_info` gauge carrying the service identity, then per metric a `# HELP`, a `# TYPE`, and its points. A non-trivial unit is appended to the help text as `<description> (<unit>)`. Histograms render cumulative `_bucket` series including `le="+Inf"`, then `_sum` and `_count`. Labels are sorted alphabetically; `\`, `"` and newline are escaped; `+Inf` / `-Inf` / `NaN` are spelled out.

`/metrics` is mounted by **every role**, on its own port — `METRICS_PORT`, default `9090` — not on the role's HTTP port. `startMetricsEndpoint` in `packages/cli/src/metrics-endpoint.ts` starts first and stops last, so `x dev` and production behave identically.

| Decision | Why |
|---|---|
| A separate port, not beside `/healthz` | the Helm ingress routes `/` `Prefix` to the web Service with no path exclusion, so `/metrics` on 3000 publishes your route patterns, request volumes and error rates to the internet. Nothing in the chart fronts 9090, so it is cluster-internal by construction rather than by an exclusion somebody has to remember |
| Every role, not just `web` | `worker`, `scheduler` and `replicator` open no HTTP socket at all — a separate listener is the only thing they can ever be scraped on, and `queue_depth` belongs to `worker` |
| Its own env var, not `PORT + n` | moving the app port must not silently move the port Prometheus is configured against, and the roles that set no `PORT` still need one |
| `x dev` with no `METRICS_PORT` moves off a taken port | two apps on one laptop both default to 9090: the second binds a free port, logs `ultimate metrics port taken`, and reports the real URL in `x dev --json`'s `metrics`. A declared `METRICS_PORT`, and every container, refuses with `X_PORT_IN_USE` — a scraper was told that port |
| Answered outside the request pipeline | no auth stage, no rate limit, no locale — a saturated or draining process must still be able to say how saturated it is. Same shape as `/healthz` |

### A container running N processes

`As of 2026-11`, a production container with a CPU budget runs one process per CPU ([Processes per container](Deployment#processes-per-container)). The scrape stays one target:

| Signal | Shape |
|---|---|
| `/metrics` on `METRICS_PORT` | the supervisor's: each child's own scrape (loopback, an ephemeral port), merged under one `# HELP` / `# TYPE` per family, every sample labelled `child="<i>"`. A child that does not answer within 2 s is left out of that scrape |
| counters and histograms | per child: `sum by (…)` over `child` is the container's total, as it is over pods |
| **process-global gauges** | appear **N times**, once per child — `queue_demand`, `queue_depth`, `queue_oldest_ready_seconds` and the `db_server_*` gauges are each child's reading of one shared fact. **Use `max`, never `sum`**: a sum reads N× the backlog and scales the fleet N× |
| log lines | every line a child writes carries `"child": <i>`; the supervisor's carry `"child": "supervisor"`. A caller's own `child` field moves to `field.child`. A child whose boot throws says so first as `ultimate child refused to boot` (`error`, with the code, cause and fix) — the line `X_PROCESS_CRASH_LOOP` sends you to |
| `/healthz`, `/readyz` | the supervisor's: alive and not in a crash loop; at least one child ready, every other one ready or draining, the container not stopping |

## The series autoscaling reads

Declared in `runtime-metrics.ts`, so the role table, the Helm chart and the scrape cannot drift apart.

| Instrument | Name | Kind | Unit | Labels |
|---|---|---|---|---|
| `requests` | `http_requests_total` | counter | `{request}` | `method`, `route`, `status` — the status **class**, e.g. `2xx` |
| `requestDuration` | `http_request_duration_seconds` | histogram | `s` | same three |
| `connections` | `connections` | gauge | `{connection}` | none |
| `queueDepth` | `queue_depth` | gauge | `{job}` | `queue` |
| `queueDemand` | `queue_demand` | gauge | `{job}` | `queue` |
| `jobs` | `jobs_total` | counter | `{job}` | `queue`, `outcome` (`ok \| failed \| dead`) |
| `leasesLost` | `job_leases_lost_total` | counter | `{job}` | `queue` |

`SCALING_METRICS` maps each `ScalingSignal` to its series: `rps` → `http_requests_total`, `ws-connections` → `connections`, `queue-demand` → `queue_demand`; `singleton`, `run-once` and `per-database` map to `null`, because a role pinned at one replica has nothing to scale on. **`rps` is derived from the monotonic counter** — a rate is not a series, so nothing exports one. **`queue_demand` is what the worker must hold**: running on a serving worker, plus due rows on an unpaused queue. `queue_depth` is what waits, and stays for the backlog alert: 10 jobs held read `queue_depth` 0 and `queue_demand` 10, and an HPA on the first shrank the fleet mid-job. Every serving worker publishes the same `queue_demand`, so the adapter rule is `max by (queue) (queue_demand)`, never `sum`; a draining worker publishes 0, since its loop has stopped and a frozen value would win that `max` for its whole retire. `JobDriver.demand()` is required of every driver; Redis keeps no worker registry, so it counts every running row.

Recorders: `recordRequest({ method, route, status, durationMs })`, `recordConnection(delta)`, `recordQueueDepth(queue, depth)`, `recordJob(queue, outcome)`, `recordLeaseLost(queue)`.

`@ultimat3/admin` declares `admin_audit_ends_lost_total{outcome}` (counter, `{entry}`, `As of 2027-01`): admin writes whose end could not be written to the audit trail. The write, or its refusal, was answered as usual; `admin.audit.end_lost` at `error` names the call. Alert on any.

Beside them, `@ultimat3/jobs` declares its own: `jobs_retried_total{job,code}` (counter, `{attempt}`) — one per attempt that failed and went back to the queue, `code` the thrown `X_*` or `uncoded`. A retry is counted there and **not** sent to the `ErrorReporter`; a dead letter is, once, as `error`. A job opts its retries into the reporter, as `warning`, with `retry: { report: 'every-attempt' }` ([Jobs](Jobs-And-Workflows#concurrency-rate-limits-queues-retry)). A polling loop that fails every tick logs one line when the streak opens and one with the count when it closes: `jobs.{scheduler,worker,outbox}.tick-failed` / `.tick-recovered`, `db.listen.redial_failed` / `db.listen.redialed`, `jobs.wake.{listen,probe}-failed` / `-recovered`, and `cache.broadcast.deferred-failed` / `-recovered` — core's `failureStreak` (`@ultimat3/core`), one line per cause, for a loop of your own.

All five recorders are wired `As of 2026-08`, each in the package that owns the event:

| Recorder | Called from | Note |
|---|---|---|
| `recordRequest` | `packages/http/src/pipeline.ts` — a `finally` around `execute` | counts every request exactly once, including a finalize stage that throws on its own. The label is the route **pattern** (`/posts/:id`), never the concrete path; unmatched paths collapse to one `unmatched` series, so a scanner hitting `/wp-admin` and `/.env` cannot mint series |
| `recordConnection` | `packages/realtime/src/socket.ts` — `SocketRegistry.add` / `remove` | the only definition of a live connection on a node. Decrements only on a real delete, so a double close cannot drive the gauge negative. Every eviction — a closed socket, the idle sweep, a drain — goes through `sync-node`'s `teardown`, which releases the live subscriptions and the channel topics, **then** calls `remove()`, and **then** starts `presence.leave()`. The leave is last and is deliberately not awaited: the write is on the bus and the close callback is synchronous, so the gauge is already correct while the leave is still in flight. Until 2.0.0 `drain()` called `remove()` directly and released none of the three, so a rolling restart left every drained socket in the shared presence set until TTL — every room rendered each user twice |
| `recordQueueDepth` | `packages/jobs/src/worker.ts` — top of `tick()` | throttled to 15s, not per poll: `driver.stats()` aggregates the whole jobs table, and a scrape reads it every ~15s anyway. Records `ready` only — a job parked until Tuesday is not backlog. A `stats()` failure is logged and never costs a tick |
| `recordJob` | `packages/jobs/src/worker.ts` — the outcome branch of a finished job | labelled by queue and outcome only; a label per job name is unbounded in the app's own vocabulary. `suspended` is deliberately unmapped — parking a run with `step.sleep` is control flow, and counting it would make the failure ratio meaningless |
| `recordLeaseLost` | `packages/jobs/src/heartbeat.ts` — once per job whose lease lapsed | the worker could not renew the visibility window for longer than the window itself, so the queue is free to hand that job to another worker while this one still runs it. One point = one job that ran twice. Alert on any non-zero rate |

### What every process reports about itself

Declared in `process-metrics.ts` and `packages/db/src/pool-gauge.ts`, started by the scrape listener — so every role that can be scraped answers them, `worker` and `scheduler` included. `As of 2026-10`.

| Name | Kind | Unit | Labels | Reads |
|---|---|---|---|---|
| `process_resident_memory_bytes` | gauge | `By` | none | RSS — what the container is charged for |
| `process_heap_used_bytes` | gauge | `By` | none | JavaScript heap in use, uncollected garbage included; Bun may report it a few percent above `process_heap_total_bytes` |
| `process_heap_total_bytes` | gauge | `By` | none | heap the engine has reserved |
| `process_external_memory_bytes` | gauge | `By` | none | buffers, strings and compiled code held outside the heap |
| `process_cpu_seconds_total` | counter | `s` | none | user + system CPU; the boot's share is counted at start |
| `process_event_loop_lag_seconds` | histogram | `s` | none | how late a `sampleMs` timer fired (default 1,000 ms: one sample a second). Each sample is also the `process.event_loop_lag` event; a NATS drop reports the larger of their p99 over the last 10 s and how late the next sample already is — a correlation, not the drop's cause (`As of 2026-12`, [Realtime](Realtime#what-an-outage-logs)) |
| `process_start_time_seconds` | gauge | `s` | none | Unix time the process started |
| `process_info` | gauge | `1` | `role` | always 1; `role` is `ROLE`, or `x dev`'s roles joined by `+` |
| `process_memory_limit_bytes` | gauge | `By` | none | the container's memory limit, cgroup v2 `memory.max`, read once per start (`As of 2026-11`). **Absent** where there is none: `max`, no cgroup v2 file, not Linux. `process_resident_memory_bytes / process_memory_limit_bytes` is how near the pod is to its OOMKill |
| `db_pool_max` | gauge | `{connection}` | none | connections this process may open, summed over its pools |
| `db_pool_in_use` | gauge | `{connection}` | none | connections running a statement or pinned by a transaction |
| `db_pool_waiting` | gauge | `{statement}` | none | statements and pins queued because the pool is at `max` |

- **Cost**: one unref'd timer wake a second — 0.12 millicore measured, on top of the 1.8 an idle Bun process spends — and ~12 µs per reading (`process.memoryUsage()` + `process.cpuUsage()`); a scrape reads the gauges at collection time.
- **No GC count, no heap object count.** Bun exposes neither cheaply: `bun:jsc`'s `heapStats()` runs a full collection to answer — 9 ms on a process holding only the framework.
- **The pool series are derived from demand.** `Bun.SQL` publishes no occupancy, so `client.ts` counts every statement from send to settle and every pin from ask to release: demand up to `max` is in use, the rest is waiting. `db_pool_max - db_pool_in_use` is the headroom; there is no idle count.
- **`queue_wake_live`** (gauge, `worker` only): 1 once a notification has crossed the worker's `LISTEN` session, 0 while jobs start on the poll alone — a transaction-pooling proxy disables the wake without an error.
- **What grows?** `process_resident_memory_bytes` rising with `process_heap_used_bytes` flat is memory outside the heap (`process_external_memory_bytes`, or the allocator); both rising is a retained structure.

### Alerts and the dashboard the chart ships

`As of 2026-11`. The Helm chart's `alert-rules.yaml` holds the mechanism alerts, now with multi-window error-budget burn: `UltimateErrorBudgetFastBurn` (the 5xx share above 14.4 × the budget over 1h and 5m) and `UltimateErrorBudgetSlowBurn` (6 × over 6h and 30m). Both are measured against `alerts.objective`, in percent, default 99.9. Saturation rules sit beside them: `UltimateJobFailures`, `UltimatePoolSaturated`, `UltimateEventLoopLag` and `UltimateMemoryNearLimit`. The chart also ships one Grafana dashboard, off by default (`dashboard.enabled`), as a ConfigMap for a Grafana sidecar. `x g chart-alerts` / `x g chart-dashboard` backfill an older chart, and `--print` serves a loader outside Kubernetes. Every rule and panel is held to a declared series (`scripts/chart-alerts.test.ts`, `scripts/chart-dashboard.test.ts`). The full table and the runbooks: [`docs/ops/03-observability.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/ops/03-observability.md#alerts-on-the-apps-own-metrics).

### The one series a `sync` node adds

| Instrument | Name | Kind | Unit | Labels |
|---|---|---|---|---|
| `channelFramesDropped` | `channel_frames_dropped_total` | counter | `{frame}` | **none** |

Declared in `packages/realtime/src/socket.ts`, not in `runtime-metrics.ts`: that file is the series every Ultimate process emits and the chart scales on, and this one exists only where channels do.

**No labels, on purpose.** A topic is client-chosen — `topic()` admits any `[A-Za-z0-9_-]+` segment — so a per-topic label is unbounded series one socket can mint. The topic goes in the log line instead: `channel.frames_dropped` at `warn`, with `{ topic, dropped, total }`.

**It is a data-loss counter, not a saturation one.** Nothing replays a channel frame: a topic has no cursor and no re-snapshot, so a frame backpressure refused is gone → [Realtime](Realtime). Alert on any non-zero rate. The live-query path is the one that repairs, and its drops are invisible here by design. `SocketRegistry.droppedChannelFrames` is the same number in process, for a test or a benchmark that cannot scrape.

CPU autoscaling is wrong for `sync` and `worker`: a node holding 80k idle sockets is near-zero CPU and near-capacity, and a worker blocked on a slow HTTP call is idle CPU with a growing backlog. That is why the two custom series exist → [Deployment](Deployment).

## The database, on demand

`x db diagnostics --json` (`As of 2026-11`) answers what the series cannot: who blocks whom (`data.blockers.rows[].blockedBy`), what each session is doing, the slowest statements (`pg_stat_statements`, when an operator installed it), unused and invalid indexes, `NOT VALID` constraints, dead tuples and the last autovacuum. Facts only, exit 0; `/readyz` stays the one-`select 1` probe. Read-only, 2 s per statement, no user table read, literals printed as `?`; whoever runs it sees the redacted SQL of every session on the app's database role → [CLI reference](CLI-Reference-Data#x-db). The same report is `dbDiagnostics()` from `@ultimat3/db`.

## Spans and logs, in detail

| Concern | Where |
|---|---|
| Tracing | always on, not a flag. No `span.end` subscriber means a span is still opened, propagated and sampled, and built into no record → [Configuration](Configuration) |
| Head sampling | `otel.sampling`, default `0.1`; errors are always sampled |
| OTLP backpressure | spans and logs each hold 2,048 items and one batch of 512 in flight; past it the OLDEST are dropped. `otlp_dropped_total{signal}` counts them (`traces`, `logs`) and one `otlp queue overflow` warn line says so on flushes 1, 2, 4, 8, … with `dropped`, then `otlp queue overflow recovered` once the queue has room (`As of 2026-12`; it was silent while every POST answered 200). Sample fewer traces (`OTEL_TRACES_SAMPLER=parentbased_traceidratio`, `OTEL_TRACES_SAMPLER_ARG=0.1`) or raise `LOG_LEVEL` |
| OTLP delivery | a 429, 502, 503, 504 or a transport failure is retried, 3 attempts with full jitter and `Retry-After` honoured, inside the exporter's `timeoutMs` (default 10 s, the whole export); any other status is one POST. One `otlp export rejected`/`failed` line per batch, with `attempts`. A collector that accepted and then answered 503 receives that batch twice; span ids dedupe it |
| Error grouping | `errorFingerprint(report)`: 16 hex over `code`, `source`, `scope.operation`, plus the top application frame (function and root-relative path, no line) for `X_INTERNAL`. Never the cause or an id, so two throws differing in a row id are one group, and a deploy is not a new one. The Sentry envelope sends it as `fingerprint` |
| Monitor delivery | the `SENTRY_DSN` transport (`sentryErrorReporter`) reads each answer, `As of 2026-11-19`: one `warn` line per refused status (`error reporter delivery refused; events are being dropped`, with `status`), a 429 pauses sends for its `Retry-After` — 60 s when it states none — and reports in the pause are dropped, every answer's body is cancelled, and a throw while reading is logged, never an unhandled rejection. `X_ERROR_REPORTER_DSN_INVALID` names the DSN with its userinfo removed |
| Log level | `LOG_LEVEL`, default `info`. The framework's own policy (`As of 2026-11`): a routine per-unit event (one per request, job, fire or message) is `debug`; `info` is lifecycle and rare outcomes; `warn` asks an operator to act. `scripts/log-levels.ts` refuses an unstated per-unit `info` line in the framework (`X_LOG_LEVEL_UNSTATED`) |
| Secret redaction | a `Secret` is redacted by value before every other branch, at any depth → [Configuration](Configuration) |
| Value redaction | Register `redactValues([{ pattern, replace, when, kind }])` once at boot (`As of 2026-12`). Patterns rewrite log messages and fields, an `Error`'s message, monitor exception text, `fix`, `stack`, extras and `meta`, span exception and status messages, and failure captures. Optional `when(text, path)` is synchronous and pure. It sees the original text, including numbers converted to text, and a readonly array of literal keys and zero-based numeric array indices from the input record root. Optional `kind` keeps a matcher to one kind of value: `'number'` is a number or a bigint, `'text'` everything else, a date and a message among them; absent, both (`As of 2027-01`). Standalone text uses `[]`; unmatched numbers stay numbers. A throwing selector falls back to applying its pattern. The `g` flag is required; a sticky pattern, one matching the empty string, or a repeated group holding a repeating quantifier (`(a+)+`, `(a+){2,40}`; only `?`/`{0,1}` do not repeat) is refused with `X_REDACT_PATTERN_UNSAFE`, and the whole list with it. Appends, like `redactKeys`; the framework registers no pattern |
| Request context | the ALS context carries the request id every log line and span inherits |
| Live queries | the realtime client puts a `traceparent` on the `subscribe` frame (`LiveClient({ traceparent })`); the snapshot that subscribe causes is the span `live.snapshot <query>`, a CHILD of it, and a re-read a change forces is `live.rerun <query>`, which LINKS to it and parents on the change. A value that is not a valid W3C header is ignored, never refused: telemetry never fails a subscribe. The page boot sends none (`As of 2026-11`): a browser holds no trace |
| Request span name | `GET /r/:token` — the route PATTERN, never the concrete URL (a token in a path would reach every collector); `http.route` carries the same pattern, and an unmatched request is named by its method alone with `http.route: unmatched` (`As of 22.6.0`) |

To hide a six-digit `verification.code` without hiding the same number under `record.id`:

```ts
import { redactValues } from '@ultimat3/core';

redactValues([
  {
    pattern: /^\d{6}$/g,
    replace: '[code]',
    when: (_text, path) => path.length === 2 && path[0] === 'verification' && path[1] === 'code',
  },
]);
```

To hide a short answer somebody typed, and not every duration and count that has its digits:

```ts
import { redactValues } from '@ultimat3/core';

redactValues([{ pattern: /^\d{2,4}$/g, replace: '[answer]', kind: 'text' }]);
```

An answer your code turned into a number is a number here: name its key with `redactKeys`, or its path in
a matcher with a `when`.

Use key redaction for fields that should always be masked. Use a value pattern without `when` when
the same credential can also appear in a free-text message.

## Browser failures

`app.config.ts` `clientErrors: { enabled: true }` (`As of 30.0`, off by default) sends a failure on an `app/` page to the same `ErrorReporter` a server failure reaches, as `source: 'browser'` and code `X_CLIENT_ERROR`. `site/` documents never carry it; the admin ships no script.

| Concern | Rule |
|---|---|
| Doors | window `error` (only a `filename` on this origin; `Script error.` with no stack dropped), `unhandledrejection` (dropped when its stack names only other origins), an island whose `mount()` rejected or whose chunk never arrived (the `data-x-failed` marker, watched by a `MutationObserver` — the hydration runtime swallows that rejection, so no window event fires) |
| Script | `/x-client-errors.js`, 1,961 B (962 B gzip) `As of 2026-11-03`, in `<head>` with `defer`. Served `app/` documents only: the static export `budget.js` is weighed on never names it, so no route figure moves. The build is the document's `x-ultimate-build` meta (else the tag's `data-build`), read at send time. Never throws, never reports its own failure |
| Caps | 5 reports per document, one per distinct path and message — reset when the client router swaps a page in (`ultimate:navigated`); one report per failed island element, so one carried across a swap is not re-reported; message 1,000, stack 8,000, path 2,048 characters; body 32 KiB |
| Route | `POST /_client-errors`, `204` on acceptance. `403 X_CSRF_BLOCKED` without proof of same origin (`sec-fetch-site`, then `Origin` — a request with neither is refused too); a path with a query, a fragment, whitespace or a control character is refused; `401` anonymous unless `clientErrors.anonymous: true`; `422 X_BODY_INVALID` for a body over the cap, an unknown key or a field out of shape; `429` past `clientErrors.perMinute` per actor or address, on the app's rate-limit store. A refusal is never reported |
| Report | `cause` = the browser's message; `stack` = the browser's stack, as sent (no source maps); `meta.clientBuild` beside the server's `release` tells a stale tab from a bug; `meta.kind`, `meta.island`; `scope.operation` = the matched `app/` route pattern, plus the island id when a page of this build declares that island — any other id is filed with no operation, so an invented id makes no new group; `scope.extra.path` = the path, never the query string. `errorFingerprint` groups on these: one island's fault on every `/posts/:id` is one group |
| Credential | none in the browser: the tab posts to its own origin and the server forwards through the configured reporter |
| Static export | no route to receive a report, so no exported document names the script and `x build` warns |
| Not on this route | source maps, a filter DSL — an app's own rules belong in its wrapped `ErrorReporter`. Timings are their own door, below |

## Real-user timings

`clientErrors.vitals: { enabled: true }` (`As of 2026-11`, off by default) measures what a user waited for, with no library: `PerformanceObserver` in the browser, one beacon per page view.

| Concern | Rule |
|---|---|
| Config | `enabled` (default `false`), `sampleRate` (share of page views, 0–1, default `0.1`, decided once per view), `surfaces` (default `['app']`; `'site'` opts the static path in by name). A rate out of range or an unlisted surface refuses the config |
| Timings | `lcp`, `fcp`, `inp`, `ttfb` (ms from navigation start) and `cls` (largest session window). CLOSED: any other name is dropped |
| Script | `/x-client-vitals.js`, 1,202 B (633 B gzip) `As of 2026-11-06`, `defer` in `<head>`, on documents of a listed surface only |
| Beacon | `navigator.sendBeacon('/_client-vitals')` on the first hide (`visibilitychange` → hidden, or `pagehide`), naming the path the view LOADED at |
| Route | `POST /_client-vitals`. Same origin or dropped; body ≤ 4 KiB; 60 beacons a minute per address; anonymous — no actor on a timing. EVERY outcome is `204`, so a probe learns nothing |
| Metrics | `web_vital_seconds{route, metric}` (histogram, seconds) and `web_vital_cls{route}`. `route` is the matched route PATTERN on a listed surface, never the URL; an unmatched path records nothing. A timing past 60 s, a CLS past 10 or a negative value is dropped |
| Budgets | charged, never exempted: an `app/` route is weighed as served and pays the script; a `site/` page is exported carrying it when `site` is listed. On a static host its beacons go nowhere, and `x build` warns |
| Storage | none. The metric is the record |

## Error groups

`errorGroupsSink` (`@ultimat3/admin/error-groups`, `As of 2026-11`) is an `ErrorReporter` that folds every report into its `errorFingerprint` group in `x_error_groups` — first seen, last seen, count, a redacted sample — and `/admin/errors` lists them (`errorGroupsPages`, permission `errors:read`). A group records no tenant: whoever holds `errors:read` sees every org's errors.

```ts
// apps/web/runtime.ts
import { errorGroupsSink, postgresErrorGroupsStore } from '@ultimat3/admin/error-groups';
import type { RuntimeOverrides } from '@ultimat3/cli/serve';
import { job, t } from '@ultimat3/jobs';

// The app's own: which tracker, which title. Enqueued once per NEW group, fleet-wide.
export const openErrorIssue = job({
  input: t.object({
    fingerprint: t.string,
    code: t.string,
    source: t.string,
    operation: t.nullable(t.string),
    message: t.string,
    firstSeen: t.string,
  }),
  idempotencyKey: ({ fingerprint }) => `error-issue:${fingerprint}`,
  tenant: 'none',
  retry: { attempts: 3, backoff: 'exponential' },
  async run({ input }) {
    console.log('new error group', input.fingerprint);
  },
});

export const errorGroups = postgresErrorGroupsStore();
export const runtime = {
  errorReporter: errorGroupsSink({ store: errorGroups, onNewGroup: openErrorIssue }),
} satisfies RuntimeOverrides;
```

| Concern | Rule |
|---|---|
| Composing | the reporter is the `errorReporter` adapter port — one field of `apps/web/runtime.ts` ([Adapters](Adapters#errorreporter)); `configureErrorReporting` takes no `reporter` (31.0.0). Several are `chainErrorReporters(...)` from `@ultimat3/core`: every member gets every report, one that throws costs only itself, chains flatten. The container chains its `SENTRY_DSN` transport AFTER whatever the app installed — never over it |
| "New", once | the upsert's `xmax = 0` decides, so N replicas reporting one new fault enqueue `onNewGroup` once. Which tracker, title and assignee are the app's job |
| Transactions | written outside the request's transaction: a rollback never erases its own error |
| Load | `perMinute` store writes per process (default 120); past it, reports are counted and written as one later. A failed write is logged and never re-enters the reporter |
| Table | `x_error_groups`, applied at boot with every framework table (`@ultimat3/admin/schema`). Retention is the app's: `errorGroupsPurgeTarget(store, { olderThanMs })`, no default |
| Stores | `postgresErrorGroupsStore()` for a fleet; `memoryErrorGroupsStore()` for tests — it forgets at restart and counts per replica |

Running an app for real — the PaaS → Compose → Kubernetes ladder, secrets, dashboards, datastore sizing, DR and runbooks — is the operations manual: [`docs/ops/`](https://github.com/developerz-ai/ultimate/tree/main/docs/ops), and specifically [`docs/ops/03-observability.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/ops/03-observability.md). Recommendations only; the framework depends on none of it.

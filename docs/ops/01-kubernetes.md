# Deploying on Kubernetes

One namespace per app. One image, six roles, one Deployment per role. No per-app database, no
per-app cache, no per-app mail relay — an app slots into shared cluster services or it does not
belong on a shared cluster.

Nothing here is required by the framework. Ultimate emits a container; this is the shape that a
multi-app cluster converges on, from an operator running exactly this stack in production
(`As of 2026-08`).

## Three ways in, and when each is right

| | [`docker/helm/`](../../docker/helm/) (shipped) | `x deploy --method kustomize` (shipped) | hand-written flat manifests |
|---|---|---|---|
| Best when | the cluster is yours alone, or the app is the only tenant | GitOps or plain `kubectl`, and you want the chart's exact objects without Helm | the cluster is shared, GitOps-managed, and its conventions are not the chart's |
| Deploy | `helm upgrade --install`, or `x deploy --method helm` | re-emit, commit, then run the emit's `data.apply` (never a bare `kubectl apply -k`: it gates no role on migrate), or Argo CD with `prune: true` (the Job's sync wave gates the roles). Flux: its kustomize-controller applies the Job beside the roles, so use the chart under the helm-controller, or `data.apply` | `git push`, a GitOps controller applies |
| Cost | the values file is the whole API; the diff a reviewer sees is a values diff | generated files: never hand-edited, every one a real object a reviewer can read | every file yours to keep in step with the framework |
| Migrations | one Job, ordered before every role by helm, Argo CD or a hook-blind applier — [below](#migrations) | the same Job, hash-named, no hook annotations: `data.apply` runs it alone and waits before the roles; Argo CD waits on its sync wave `-1` | the same: one Job in an earlier sync wave than the roles; see below |

Pick one per app and never carry both. A repo with a chart *and* a manifest tree has two sources of
truth for the same pod — the emitted tree is the exception only because it is a projection of the
chart, re-derived on every emit, never edited.

## The emitted kustomize tree

**`x deploy --method kustomize` writes the chart's objects as a kustomize base plus one overlay, from
the chart's own inputs, and applies nothing.** `As of 2026-12`
(`packages/cli/src/cmd-deploy-kustomize.ts`, `packages/cli/src/templates/scaffold-kustomize.ts`).

```bash
x deploy --method kustomize --image ghcr.io/you/app:1.2.3 --emit docker/kustomize --namespace shop --json
( set -e; F=$(mktemp); trap 'rm -f "$F"' EXIT
  kubectl kustomize docker/kustomize/overlays/production > "$F"
  if [ "$(kubectl get job -n shop "$MIGRATE_JOB" --ignore-not-found \
      -o 'jsonpath={.status.conditions[?(@.type=="Complete")].status}')" = True ]
  then kubectl delete job -n shop "$MIGRATE_JOB"; fi
  kubectl apply -f "$F" -l app.kubernetes.io/component=migrate
  kubectl wait -n shop --for=condition=complete "job/$MIGRATE_JOB" --timeout=15m
  kubectl apply -f "$F" )
```

The command prints this, on one line and filled in, as `data.apply` (`$MIGRATE_JOB` is
`data.migrateJob`): paste that, into a POSIX `sh`. What it holds, and only it:

| Step | Why |
|---|---|
| render once, to a temp file | the Job and the roles come from one snapshot: a re-emit while it waits changes nothing it applies |
| delete the Job only when its `Complete` condition is `True` | a finished Job left in place applies unchanged and never reruns its ledger check — the rollback case, since the name hashes the image. `Complete=True` is terminal, so a Job still running, or terminating its pods, is never deleted: a second apply waits on it instead |
| apply the Job alone, then `kubectl wait` | a rollback the older build's ledger refuses stops here, with no older pod submitted |
| apply the same snapshot | the roles whose migrate just passed |

| Flag | Default | Does |
|---|---|---|
| `--image <ref>` | `ultimate-app:dev` | the image every role and the migrate Job run, checked as the helm path checks it |
| `--emit <dir>` | `docker/kustomize` | where `base/` and `overlays/production/` are written, relative to the app root. A symlink in any path component below it — a directory or a generated file, linked out of the tree or inside it — or two generated names on one inode is `X_SCAFFOLD_PATH_ESCAPE`, refused before any file is written and re-checked before each file lands. Each file lands by rename, keeping a replaced file's mode (a new one gets the umask default). `--emit` on `compose` or `helm` is `X_CLI_BAD_FLAG` |
| `--namespace <ns>` | none: the applier's context | set as `namespace:` in the overlay, and nowhere else |
| `--release <name>` | `app.config.ts`'s `name` | the release name the objects are named and labelled by, as helm's. `app.kubernetes.io/version` is the tag cut to a label's 63 characters; the image keeps it whole |
| `--dry-run` | off | lists the files, writes none |
| `--timeout` | `15m` | how long `data.apply`'s `kubectl wait` waits for the migrate Job; past it the line exits non-zero and no role is applied. Not a helm duration (`5 m`): `X_CLI_BAD_FLAG` |

What it writes. A file whose object list is empty is not written:

| File | Holds |
|---|---|
| `base/deployments.yaml` | one Deployment per enabled role |
| `base/services.yaml` | one Service per enabled role |
| `base/networkpolicies.yaml` | one NetworkPolicy per role, and one for the migrate Job, when `networkPolicy.enabled` |
| `base/migrate-job.yaml` | the migrate Job, when `migrate.enabled` |
| `base/ingress.yaml` | the Ingress, when `ingress.enabled` |
| `base/hpa.yaml` | one HorizontalPodAutoscaler per role whose `autoscaling.enabled` |
| `base/kustomization.yaml` | the resource list |
| `overlays/production/kustomization.yaml` | `resources: ['../../base']` and `--namespace`, nothing else |

| Rule | Detail |
|---|---|
| One set of facts | `docker/helm/values.yaml`, plus the exact `--set` pairs `x deploy --method helm` would pass: `app.config.ts`'s `drain` (grace periods, the worker retire) and `jobs.maxInFlight` (the worker HPA's target). An app with no `docker/helm` renders from the values `x new` would write. `scaffold-kustomize-parity.test.ts` holds the base equal to `helm template` object for object — and skips when no `helm` binary is on the PATH |
| Re-emit, never edit | every file's header says `Re-run it rather than editing`: the next emit overwrites it. To move the image, re-emit with the new `--image`. **Never edit the tag in place, and never a kustomize `images:` override**: the migrate Job's name hashes the image (`<release>-migrate-<8 hex>`), so a tag moved under an unchanged name is an immutable-field refusal from the API server. The name never hashes `env` (a value there is not guessable from it), so an `env`-only change re-emits the same name over a changed pod: the apply line deletes the succeeded Job first; a GitOps controller needs `kubectl delete job <release>-migrate-<hash>` once, then a sync |
| Strings stay strings | a value kustomize's YAML 1.1 would retype — `2026-12-23`, `1_000`, `no`, `12:30` — is written quoted, and every label is cut to what a label may hold (`packages/cli/src/templates/scaffold-kustomize-yaml.ts`). An older emit labels a dated tag as a timestamp: re-emit it |
| The migrate Job is fenced | its pod holds the schema owner's `DATABASE_URL`, so it has a NetworkPolicy of its own: no ingress, and egress to every backend but never cloud metadata — the chart's default list plus your `networkPolicy.egress` rules, so a list narrowed to a pooler does not cut migrate off its server. `egress: []` leaves it unfiltered too. The Helm chart has the same policy as a hook ([`migrate-networkpolicy.yaml`](../../docker/helm/templates/migrate-networkpolicy.yaml)), created before the Job and kept until the next deploy replaces it: the release's ordinary objects come only after the Job has succeeded (`As of 2026-12`) |
| Your own overlay | anything the chart does not express (a sync-wave annotation, a patch) goes in an overlay you own beside `overlays/production`: an emit writes only the files above |
| Kubernetes 1.30+ | web and sync carry `lifecycle.preStop.sleep` unconditionally, a field older API servers lack; the chart keeps a `semverCompare` the tree cannot |
| Helm-only | `ServiceMonitor`, `PrometheusRule` and the Grafana dashboard `ConfigMap`. Add scrape config and alerts yourself: [`03-observability.md`](./03-observability.md). A template you add to your own chart is not projected either: the objects are the scaffolded chart's |
| Not written | the Secret each role reads (`existingSecret`): its keys are `x env --contract --role <role> --json` ([`07-deploy-contract.md`](./07-deploy-contract.md#what-each-role-reads)) |
| Migrations | the Job carries no helm or Argo CD hook: it is an ordinary object in sync wave `-1` ([below](#migrations)). **`data.apply` runs it afresh and waits on it before any role**, a rollback included; a bare `kubectl apply -k` does neither. The name hashes the image, so re-emitting an older image names that release's Job again, and a completed one still in the cluster would be left as it is — the older build's ledger check (`X_MIGRATION_ROLLBACK_DESTRUCTIVE`) never run. And an older build's roles boot at once over a schema whose stamp still lists them, so the Job applied beside them gates nothing. So `data.apply` deletes that Job once its `Complete` condition is `True`, applies it alone from a rendered snapshot (`-l app.kubernetes.io/component=migrate`), `kubectl wait`s for it to complete, then applies the roles from the same snapshot. A failed Job is kept for `kubectl logs`: delete it (`kubectl delete job <data.migrateJob>`) once read, then rerun the line. Argo CD: the Job carries `argocd.argoproj.io/sync-wave: "-1"`, so a sync applies it and waits for it to complete before the roles' wave 0 — put the Secret it reads in wave `-2` or lower — and `prune: true` removed the older Job a release ago, so the rollback creates it. **With pruning off the older Job is still there, complete, and the rollback sync reuses it: its ledger check never runs.** Delete it first (`kubectl delete job <release>-migrate-<hash>`, the name in the older emit's `data.migrateJob`), then sync. Flux's kustomize-controller has no waves: it applies the Job beside the roles, so a rollback there is gated only by `data.apply` run by hand, or by the chart under the helm-controller |

Check the probes before applying: `x deploy verify --manifests docker/kustomize --json`
([below](#check-the-probes-before-you-apply)).

## Role → workload

| Role | Kubernetes shape | Replicas | Probes |
|---|---|---|---|
| `web` | Deployment + Service + Ingress | HPA on request rate | `/readyz` readiness, `/healthz` liveness on `:3000` |
| `sync` | Deployment + Service, routed at `/_x/sync` | HPA on connections per pod | same, on `:3001` |
| `worker` | Deployment + a **headless** Service (no ClusterIP — it exists so a ServiceMonitor can select the `metrics` port) | HPA on queue demand (`queue_demand`, held plus due), an `External` metric | liveness on `/healthz`, readiness on `/readyz`, both `:9090` |
| `scheduler` | Deployment, `replicas: 1` | fixed — the leader is an expiring row in `x_scheduler_leader`, not an advisory lock | liveness on `/healthz`, readiness on `/readyz`, both `:9090` |
| `migrate` | Job, run-once before any serving role — named by a hash of its image, `migrate` values and chart version | 1 | none |
| `replicator` | Deployment, `replicas: 1` **per database** | fixed — holds a replication slot under a session advisory lock | liveness on `/healthz`, readiness on `/readyz?deep=1`, both `:9090` |

**Probes follow the role, because the roles do not agree on what they open.** `web` and `sync`
construct a server and get `/readyz` + `/healthz` on it. `worker`, `scheduler` and `replicator`
construct none — their only socket is the metrics listener
([`packages/cli/src/metrics-endpoint.ts`](../../packages/cli/src/metrics-endpoint.ts)), which answers
`METRICS_PATH`, `/healthz` and `/readyz` (the verdict only, never the check names) — so they get a
liveness probe on `/healthz` — the loops' heartbeats, 503 once one stops stamping, where `/metrics` answers 200 for as long as the listener is up — and a readiness probe on `/readyz` of the same port (`As of
2026-11`): 503 until the role has started, and again from the first instant of a drain. Without
it a worker pod was Ready the moment its scrape port bound, so a rollout could replace every old
worker with new ones that crashed later in boot. The replicator reads `/readyz?deep=1` — deep, so an app's `readiness: 'process'` cannot report a stopped stream as ready. Probing `/healthz` on a port they never bound is the bug that made sync's readiness
probe meaningless; leaving them with no probe is how a wedged worker was never restarted.

### Common mistakes in hand-written manifests

**The emitted tree has none of these; `x deploy verify --manifests <dir> --json` reports the first
three in a tree you wrote.** `As of 2026-12`.

| Mistake | What it does | Instead |
|---|---|---|
| liveness or readiness on `/metrics` | answers 200 while a loop is wedged and while the role drains: the pod is never restarted, never taken out | `/healthz` and `/readyz` |
| a probe on a port the role never opens | the rollout never completes, or the pod restarts in a loop | `http` on web and sync, `metrics` on every other role |
| a worker `preStop` written by hand: `bun -e "process.kill(1, …)"`, `kill -USR2 1; sleep 30` | one signal is dropped while the boot still arms, a wait with no bound spends the whole grace: either way a held job is cut at the drain budget | `x retire --wait --timeout <retire seconds>` ([the hook](./07-deploy-contract.md#retiring-a-worker-from-any-orchestrator)) |
| `terminationGracePeriodSeconds` typed as a number somebody liked | SIGKILL mid-drain the day `drain.deadlineMs` or the retire is raised | the sum in [the drain table](./07-deploy-contract.md#drain) |
| one `PORT` for web and sync, in a shared `ConfigMap` | sync binds `PORT + 1`: its Service and both probes poll a socket nobody bound | `PORT=3000` on sync with `containerPort: 3001`, in the role's own `env` |
| migrate as an init container | it orders only its own pod: every other Deployment rolls over an unstamped schema | one Job before the roles ([Migrations](#migrations)) |
| a date, `1_000`, `on` or `no` left unquoted in `env` or a label | YAML 1.1 reads a timestamp, a number, a boolean: the API server refuses the object, or the pod reads another value | quote it |
| a kustomize `images:` override over the emitted tree | moves the tag under a migrate Job name that hashes the old image: `field is immutable` | re-emit with the new `--image` |
| a boot key found out from a crash loop | `ULTIMATE_CURSOR_SECRET` and `STORAGE_SIGNING_SECRET` are refused at boot outside development | `x env --contract --role <role> --json` before the first apply |

### Check the probes before you apply

**`x deploy verify --manifests <dir|file> --json` reads rendered manifests and warns on every probe
the boot does not answer and every worker `preStop` written by hand; it never changes the verdict.**
`As of 2026-12` (`packages/cli/src/deploy-probes.ts`, `packages/cli/src/deploy-prestop.ts`). Each
finding is in `data.warnings[]`, `X_DEPLOY_PROBE_PATH` or `X_DEPLOY_PRESTOP_INLINE`: a warning rather
than an error, so a deploy already carrying one stays green until a major.

**Only containers that run the app's image are judged.** A container is the app's when its `env`
names a `ROLE` the framework knows (or takes one from a Secret) or an `ULTIMATE_*` variable, or when
it runs the same image repository as one that does, in any file of the set. A database, a bus or an
exporter sidecar is left out and counted in `data.otherImages`; `probes: 0` beside a count there
means nothing in the set said it was the app.

| A probe that | Is reported because |
|---|---|
| names a port no `ports[].name` declares | it never answers |
| targets a port the container's `ROLE` does not listen on | web and sync listen on `PORT` (`http`, default 3000; sync is `PORT + 1`) and `METRICS_PORT` (`metrics`, default 9090); every other role on `metrics` only. No `ROLE` on the app's image is `web`, and a blank value is unset, as the boot reads them |
| reads a path that port does not serve | `http` serves `/healthz` and `/readyz`; `metrics` serves those and `/metrics` |
| uses `/metrics` for liveness or readiness | it answers 200 while a loop is wedged and while the role drains, so it measures neither: reported though the listener is there. A startup probe on it is fine |

| A worker `preStop` that | Is |
|---|---|
| is the emitted loop, at any bound, or runs `x retire --wait` | clean |
| signals from an inline command of its own (`kill`, `process.kill`, `pkill`) — an earlier chart's loop included | reported: `X_DEPLOY_PRESTOP_INLINE` |
| runs `x retire` without `--wait` | reported: it returns once the signal is sent, so the SIGTERM follows at once |
| signals nothing (`sleep`, `httpGet`, a deregistration), or is on another role | not judged |

A `ROLE`, `PORT` or `METRICS_PORT` the manifest does not state — a `valueFrom`, or no `env` entry
beside an `envFrom` that may carry it — leaves the port and path rows ungraded rather than judged
against a guess; the named-port and `/metrics` rows still apply. A `kind: List` (or `<Kind>List`) is
opened and its items checked. A directory is walked for `*.yaml` / `*.yml`. A file whose `{{` the
YAML parse does not keep as quoted data — template syntax — is a chart template and is skipped (a
rendered manifest with `{{` in an annotation is checked): render the chart first, `helm template <release> docker/helm > rendered.yaml`, then
`x deploy verify --manifests rendered.yaml --json`. With `--url` beside it, the warnings ride on the
live verdict ([Did the roll land](#did-the-roll-land)); alone, nothing is sampled. The relative path
resolves against the app root.

**`WORKER_QUEUES` is the exact set a worker claims** (`As of 25.0.0`). Unset — the chart's one
worker Deployment — it serves `jobs.queues` plus every registered job's queue. Set, it serves those
comma-separated queues and no other: jobs on an unlisted queue wait for a worker that lists it, and
the boot warns `jobs.worker.queue-unserved` naming them (`packages/cli/src/runtime-jobs.ts`). An
entry the app does not know — in neither `jobs.queues` nor a registered job's queue; `banks-*` is a
literal, never expanded — refuses the boot with `X_WORKER_QUEUE_UNKNOWN` (`As of 29.0.0`), so a bad
value crashloops the new pods and the rolling update holds on the old ones instead of rolling out a
Ready worker that claims nothing. The
chart's `env:` is release-wide, so each further worker Deployment is a release of its own with every
other role and `migrate` off (`roles.<role>.enabled`, `migrate.enabled`); `x jobs list --json` shows a
queue nobody claims.

**The replicator restarts its own stream, and says when it is not replicating** (`As of 2026-10-02`).
A stream that ends — a failover, `wal_sender_timeout`, a rejected publish — or an advisory-lock
session that dies clears `replicator.running`, releases the lock and redials on a jittered backoff;
no pod restart is needed. The role registers a `replicator` readiness check over `running`, and a
dedicated `replicator` container answers it on the metrics port's `/readyz`: the chart's readiness
probe shows the pod 0/1 while no stream is up. Its headless Service publishes not-ready addresses,
so the pod is still scraped then. Alert on the `replicator.stream_ended` and
`replicator.restart_failed` log events as well — readiness says it is down, the log says why.

A non-leader `scheduler` stands by: it holds no lease, dispatches nothing, and reports the same
liveness and readiness as the leader — neither signal distinguishes them. A second replica is
harmless and idle, and also wasted money, so leave both at 1.

**`PORT` is the web port, and `sync` binds `PORT + 1`.** A sync pod given `PORT=3001` opens 3002,
so its `containerPort`, its Service `targetPort` and both probes point at a socket nobody bound and
the rollout never completes. Give the sync workload `PORT=3000` and a `containerPort` of 3001. The
chart derives this (`_helpers.tpl`); a hand-written manifest set does not, so put it in the
role's own env and never in the shared `configmap.yml` — one `PORT` for both roles is the bug.

**The start command is the app image's own.** An app image — the one `x new` writes and
`x build --target docker` builds — is `CMD ["bun", "apps/web/server.ts"]` behind its base's own entrypoint, and
that file calls `runRole` from `@ultimat3/cli/serve`, which reads `ROLE`. Neither the chart nor
[`docker-compose.prod.yml`](../../docker/docker-compose.prod.yml) sets a `command`, and neither
needs one. (`docker/Dockerfile` in this repository is the framework's **CLI** image — `/app/x` and
nothing else — and serves no role.)

**`sync` ships OFF, in both charts and both Compose files**, `As of 2026-09-23`. A `sync` pod on a
real database hears committed changes only from a replicator it can reach — in its own process, or
over NATS — and a fresh deploy has neither, so booted anyway it is refused with
`X_REALTIME_TOPOLOGY` (it used to start, report healthy, and deliver nothing to any live query or
channel). An app whose only realtime is **events-only channels** (no `live: true` query, no channel
with `records`) needs steps 1 and 4 and no replicator: its events are published by the app
(`publishChannelEvent`) through NATS, never read off the log, and such a node boots with `live=none`.
To turn realtime on:

| # | Step |
|---|---|
| 1 | Run NATS (JetStream on) and set the **same** `NATS_URL` for `web`, `sync` and the replicator — since 31.0.0 the variable alone selects the bus, with no `app.config.ts` key (`realtime.transport`/`urlEnv` were removed; a leftover one refuses the boot). A bus of the app's own is `transport` in `apps/<app>/runtime.ts`; `realtime: { enabled: false }` starts no `sync` node and no replicator |
| 2 | Start Postgres with `wal_level=logical`. The replicator's role needs `REPLICATION` — read [the grant is cluster-wide](#replication-is-a-cluster-wide-grant) first. The publication is the replicator's own: at boot it creates `x_changes` (`REPLICATION_PUBLICATION` overrides) `FOR TABLE` every registered entity table, and adds any entity table an existing one lacks — never removing one. `FOR TABLE`, because a table's owner may publish it without a superuser, so the role that ran the migrations can. A role that owns none of them is refused with `X_REPLICATION_FAILED` and the statement to run as one that does. TLS on the replicator's connection follows libpq's `sslmode`: `?sslmode=require` encrypts against a private-CA server (CNPG) without verifying it; `?sslmode=verify-full&sslrootcert=/path/ca.crt` verifies against the CA you mount — a failure is `X_REPLICATION_TLS`, naming the check |
| 3 | Enable exactly one replicator per database: `roles.replicator.enabled: true` (chart) or a `ROLE=replicator` service (Compose) |
| 4 | Enable sync: `roles.sync.enabled: true`, or `replicas: 1` on the Compose `sync` service. The chart's Ingress routes `/_x/sync` only while sync is enabled. The node refuses a socket from a page on another ORIGIN — scheme, host and port, compared exactly (`X_SOCKET_ORIGIN_REFUSED`); a socket is refused when its origin is not `APP_URL`'s when one is declared; with none declared, not the origin the node was reached on. With the Ingress enabled the chart sets `APP_URL` on the sync role from `ingress.host` (`https` when `ingress.tls`), and a declared origin is the whole list. `env.APP_URL` wins when set: state the page's origin there when the pages are served on another host than `ingress.host` |

### NATS is a boot dependency of `sync` and the replicator only

`As of 2026-10`. Until then every role awaited the first dial, and the client library retried that
dial forever: a `web`, `worker` or `scheduler` pod that restarted while NATS was down (an OOM, a
node drain, a rollout, a scale-up) hung before it bound a socket, so pages, webhooks and jobs went
down for a bus those roles only publish "re-read" events to.

| Role | NATS down at pod start | NATS down while running | Needs JetStream (`-js`) |
|---|---|---|---|
| `sync` | retries for 15 s, then exits with `X_TRANSPORT_UNAVAILABLE`; the kubelet restarts it | not ready (`transport: failing`); keeps its open sockets and reconnects on its own. An open page reads its channels as `joining` meanwhile and is live again within one heartbeat (10 s) of the return, with no reload | yes, at boot |
| `replicator` | same | not ready while disconnected; a publish refused during a restart of a second or two is retried in place, so the stream is not torn down for it | no |
| `web`, `worker`, `scheduler` | **boots and serves**; dials in the background (jittered, 500 ms doubling to 30 s) | **stays ready**; publishes are refused with `X_TRANSPORT_UNAVAILABLE` until it is back, then resume with no restart | no |

What to watch: `/readyz?deep=1` answers 503 while `checks.transport` is `degraded` — the probe on
`/readyz` stays 200, by design. The boot line carries the state (`"msg":"ultimate started",…,"bus":"nats(connecting)"`)
and `"msg":"ultimate bus","bus":"nats(up)"` is logged when the connection lands. While the bus is away a cache
invalidation still clears the replica that made it, Redis and the CDN; the other replicas' in-process
copies are stale until it returns. Then each sender publishes the tags it could not (at most 1,024,
else one flush-all), and every replica that was disconnected empties its in-process `lru` and marks
its tag-revalidated ISR pages stale — so expect one cold in-process cache per replica after a NATS
restart, and the database reads that refill it. Do not add NATS to a `web` pod's
`initContainers` or `dependsOn`: that rebuilds the dependency this removes.

**The log lines of one outage** (`As of 2026-12`). A condition that keeps failing is written on
its 1st, 2nd, 4th, 8th, … failure and once when it ends; a NATS drop the library is still
reconnecting from is written once at `warn` and its repeats folded into one summary a minute.
`error` means the bus is gone past the reconnect budget (or a `sync` node cannot serve) — alert on
that, never on the rate:

| Line | Level | Role | Means |
|---|---|---|---|
| `sync.bus_unavailable` (`operation`, `failures`) | `error` | `sync` | the node cannot serve presence or deliver: page beats and presence sweeps are being refused. `sync.bus_unavailable recovered` (`after`) at `info` ends it |
| `nats transport error` (`failures`, `code`) | **`warn`** for a drop the library is still reconnecting from, every role; `error` on `sync` and the replicator (`warn` on `web`, `worker`, `scheduler`) once the reconnect budget is spent and the transport re-dials | all | a drop is said once per quiet spell; a refused re-dial on 1, 2, 4, 8, … `nats transport recovered` (`after`) at `info` ends it `As of 2026-12` |
| `nats transport outages` (`outages`, `windowMs`, `longestMs`, `eventLoopLagMs`) | `warn` | all | a window's drops (`outages` counts the one already said), written only when it held more than that one, at most once a minute while they keep coming: one flapping connection is one line a minute, never one per drop |
| `nats transport dropped under event-loop lag` (`eventLoopLagMs`, `thresholdMs`) | `warn` | all | a drop while the loop's lag (the larger of the last 10 s p99 and a stall still in progress) was over 1 s: a correlation, not the cause — a network drop during a stall writes the same line. The server's log decides: `Slow Consumer` on the connection `ultimate/<app>/<role>/<host>/<pid>` means the app stopped reading its socket — profile the app, not NATS |
| `cache.invalidate.partial` (`failures`, `errors`) | `warn` | publishers | a bust cleared this replica and could not reach the others. `cache.invalidate.partial recovered` (`tier`, `after`) ends it |
| `live.bus_reconnected` (`desynced`, `channelGaps`) | `warn` | `sync` | the bus is back: that many live subscriptions and channel members owe a re-read |
| `live.change_gap` (`desynced`, `channelGaps`) | `info` when both are 0, else `warn` | `sync` | a producer's sequence skipped: that many live subscriptions and channel members owe a re-read. Both 0 is what a rolling deploy writes when a `sync` pod starts before the new replicator: nobody was there to miss it |
| `ultimate bus` (`bus: nats(up)`) | `info` | all | the connection landed |

A server that **accepts the socket and then goes silent** (a dead conntrack entry, a blackholing
firewall) is noticed by ping: 10 s apart, two allowed unanswered, so about 30 s — measured at 30.0 s
against a real server. Inside that window a publish is taken and lost, and a `sync` node already
refuses page beats (its presence write times out after 5 s); after it, both are refused at once.

### Replication is a cluster-wide grant

`REPLICATION` is a role attribute of the whole Postgres **cluster**, not of one database. A
`replication=database` session — the one the replicator opens — can also issue `BASE_BACKUP` and
`START_REPLICATION PHYSICAL`, and the walsender checks no database for either. So a role holding it
can:

| With `REPLICATION`, anyone holding the app's URL can | Because |
|---|---|
| copy every database on the cluster | a base backup is the whole data directory, `pg_authid` (every role's password hash) included |
| drop another application's replication slots | every physical slot, and the logical slots of any database it may connect to — `pg_drop_replication_slot` checks the attribute, not who created the slot |
| exhaust `max_wal_senders` | every other replica and CDC consumer on the cluster then fails to connect |

- **A cluster dedicated to the app** is the answer: the exposure is then the app's own data, which
  its URL already reached.
- **On a shared cluster, never grant `REPLICATION` to the app role.** If the replicator must run
  there, give it a role of its own through `REPLICATION_URL` (same host and database as
  `DATABASE_URL`, a different user) and restrict `pg_hba.conf`'s `replication` lines to that user
  and the replicator's source address, so the app's URL cannot open a walsender at all. That role
  owns no table, so its first boot is refused with the `CREATE PUBLICATION` to run once as the
  table owner.
- The replicator's refusals say this too: a missing `REPLICATION` attribute is `X_REPLICATION_FAILED`
  with a fix line pointing here, never a bare `ALTER ROLE … WITH REPLICATION`.

## Migrations

Run them as **one Job**, gated before any serving role starts — never an init container on a
role. [`docker-compose.prod.yml`](../../docker/docker-compose.prod.yml) gates every role on
`migrate: { condition: service_completed_successfully }`. The chart's Job
([`migrate-job.yaml`](../../docker/helm/templates/migrate-job.yaml)) carries one ordering per
applier, `As of 31.29.0`:

| Applier | What orders it | Every role |
|---|---|---|
| `helm` (and Flux's helm-controller) | `helm.sh/hook: pre-install,pre-upgrade,pre-rollback` | untouched until the Job succeeds; a failed Job fails the release |
| Argo CD | `argocd.argoproj.io/hook: Sync`, `sync-wave: "-1"` — Argo's own annotation wins over the Helm one it would map to `PreSync` | in wave 0, applied once the Job completes. The database and the Secret the Job reads go in wave `-2` or lower |
| an applier that ignores both (`kubectl apply`, a rendered tree, Flux's kustomize-controller) | nothing: an ordinary object beside the roles. Its name is `<release>-migrate-<hash of the image, the migrate values and the chart version>`, so a new image is a new Job, never an immutable-field refusal that fails the whole apply | waits on the schema stamp the Job leaves, not Ready meanwhile; `maxUnavailable: 0` keeps the old pods serving |

**`helm rollback` runs the OLDER build's migrate first** (`pre-rollback`): it applies nothing, and
refuses a ledger a newer build left destructive rows in (`X_MIGRATION_ROLLBACK_DESTRUCTIVE`), so
the rollback fails before any role is rolled back onto a schema it cannot read. Only for a
revision rendered by a 31.29+ chart: the hooks that run are the target revision's own. Argo CD gets
the same check from the Sync hook, which runs on every sync. A hook-blind applier gets it only from a
Job that is created: the older render names the older release's Job again, and one still in the
cluster is left as it is, its migrate never rerun; and one applied beside the roles gates nothing,
since an older build's pods boot over a stamp that still lists them. So apply the Job first and wait
on it — `x deploy --method kustomize`'s `data.apply` deletes that Job once it is `Complete`, applies
it alone from a rendered snapshot, `kubectl wait --for=condition=complete`s it, then applies the
roles from the same snapshot ([the emitted tree](#the-emitted-kustomize-tree)).

A successful Job is deleted (`hook-succeeded`, which Argo honours too); a failed one stays for
`kubectl logs job/<name>` until `migrate.ttlSecondsAfterFinished` (default `86400`, a day) collects
it — the one cleanup an applier that ignores hooks gets. A retry of the same image replaces it
sooner; a new image's Job has another name and never does. The emitted kustomize tree's Job has no
TTL: a GitOps self-heal recreates a collected Job and migrates again on every cycle, so a finished
one stays until the next release prunes it or the apply line deletes it; it sits in sync wave `-1`
instead, which Argo CD waits on before the roles. The name hashes the image, the
`migrate` block and the chart version, never `env` (a value there is not guessable from the name):
under an applier that ignores hooks an `env` change alone is refused as an immutable-field change
until the Job is deleted. An app upgraded from a chart before
31.29 keeps one stale `<release>-migrate` Job: `kubectl delete job <release>-migrate` once.

**A demo rollout that crash-looped** (30.9 → 31.13.1, eight times): its manifests were a
hand-written tree, not this chart, with migrate as an init container on the `web` Deployment
alone. Every other Deployment rolled in the same apply and its new pods met an unstamped schema.
An init container orders only the pod that carries it; the Job orders the release.

**Since 24.0.0 the order is enforced, not advised.** Only `ROLE=migrate` (and `x db migrate`)
applies the framework's own tables — `x_jobs`, `x_outbox`, `x_users` and the rest — one table
per transaction behind the migration advisory lock, each statement waiting at most 500 ms for its
table (`DDL_LOCK_TIMEOUT_MS`), and stamps the build on `x_jobs`' table comment. A `web`, `sync`, `worker`, `scheduler` or
`replicator` pod on an external `DATABASE_URL` runs **no DDL**: it reads the stamp and, when its
build is not there, waits unready, then exits with `X_FRAMEWORK_SCHEMA_UNAPPLIED` (`fix: x db migrate`;
[how long](./07-deploy-contract.md#a-role-over-a-schema-that-is-behind)). Every
pod used to run the DDL itself, so a pod start queued an `ACCESS EXCLUSIVE` `alter table` behind any
open transaction and every enqueue in the fleet queued behind that. An old pod restarting mid-roll
still boots — its build is further down the stamp — and one whose MAJOR differs from the newest
applied build logs `ultimate framework major skew` and serves. A migrate that meets an open
transaction retries for about 25 s, then fails with `X_FRAMEWORK_SCHEMA_FAILED` wrapping `X_DB_LOCK_TIMEOUT`; the
Job's `backoffLimit` retries it.

Two failure modes worth inheriting rather than rediscovering:

| Trap | What happens | Fix |
|---|---|---|
| A GitOps **PreSync** hook that migrates, when the same sync also creates the database | The hook waits for a database the sync has not created yet. Deadlock, forever. | A `Sync` hook in a wave after the database's — the chart's Job is one (wave `-1`); put the database in wave `-2` or lower. Never an init container: it orders only its own Deployment |
| Waiting on `pg_isready` before migrating | A shared Postgres accepts connections *before* it has finished creating this app's database and role. The migrate then fails `SQLSTATE 3D000`, `database "<app>" does not exist` | Wait on a real `SELECT 1` **against the target database**, not on the server being up |

### Expand then contract — non-negotiable

The chart rolls with `maxUnavailable: 0, maxSurge: 1`. Old and new pods therefore serve against
**one shared schema** for the length of the roll, and the migrate Job has already run.

| Release | May do | May not do |
|---|---|---|
| N | add a nullable column, add a table, add an index, add a key or CHECK (`x db gen` writes it `not valid` then validates), retire a column, add an enum member nobody writes yet | drop, rename, or add `NOT NULL` to an existing column; write a new enum member (N-1 refuses it, `X_INVARIANT_VIOLATED`) |
| N+1 | the drop or rename, once no pod runs release N-1's code; the first write of that enum member | — |

Enforced, as `X_MIGRATION_ROLLING_UNSAFE`: `x db gen` refuses to drop a column not retired first, the
`drift` step refuses a committed drop or rename once `rollingSince` is set in `x.verify.json`, and
`migrate()` refuses a retire and its drop both pending on a live production database. An enum member
has no rail, since no file says when its first write ships.
`strategy: Recreate` has no old pods: `x db gen "<name>" --allow-destructive --rolling-unsafe`.

**RWO caveat:** `maxSurge: 1` briefly runs two pods, and a `ReadWriteOnce` volume cannot attach to
both. An Ultimate role holds no durable state, so this should never bite — if you have added a
volume, you have added state to a stateless role, and `strategy: Recreate` is the only honest answer.

## GitOps

The repo is the deploy. No `kubectl apply` to production by hand — a controller with `selfHeal: true`
reverts it within minutes and you will spend the outage arguing with a reconciler.

```yaml
# apps/<app>/application.yml — the pointer; the manifests live one directory down.
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: <app>
  namespace: argocd
  finalizers: [resources-finalizer.argocd.argoproj.io]
spec:
  project: default
  source:
    repoURL: https://github.com/<org>/<deploy-repo>.git
    targetRevision: main
    path: apps/<app>/manifests
  destination:
    server: https://kubernetes.default.svc
    namespace: <app>
  syncPolicy:
    automated: { prune: true, selfHeal: true }
    syncOptions: [CreateNamespace=true, ServerSideApply=true]
```

### Did the roll land

A controller's `Synced` and `Healthy` say the objects applied and the pods are Ready. Neither says the new build answers or that a worker claims a queue. As the last CI step, or a post-sync hook:

```bash
DATABASE_URL=… x deploy verify --url https://<host> --build "$BUILD_ID" --window 60s --timeout 10m --json
```

| Failure | Reads as |
|---|---|
| `X_DEPLOY_BUILD_MISMATCH` | the roll never reached the load balancer; `meta.byBuild` names what answered |
| `X_DEPLOY_UNSTABLE` | old and new still mixed, or new pods failing readiness |
| `X_DEPLOY_QUEUE_UNSERVED` | every pod Ready and no worker of this build claims the queue; `meta.builds` names the old pods holding it |

It samples through the load balancer, so it reports samples, never each pod. Unset `DATABASE_URL`: the queues report `graded: false`. A scale-to-zero worker pool: `--idle-ok <queue>`. `As of 30.0.0`

### Image promotion, and the trap under it

CI builds and pushes; it holds **no cluster credential**. The handoff is image-only. A controller in
the cluster watches the registry, resolves the moving tag to an immutable digest, and patches the
live `Application`'s image list. Nothing is written back to git, so the deploy path needs no write
credential and never collides with branch protection.

That leaves one sharp edge, and it has cost real hours:

| Symptom | Cause | Fix |
|---|---|---|
| The digest patch is reverted every few minutes | A parent app-of-apps with `selfHeal: true` owns the child `Application` and reverts the patched field | `ignoreDifferences` on the patched path in the **parent** |
| Still reverted, even with `ignoreDifferences` | Plain `ignoreDifferences` is **display-only** | add `syncOptions: [RespectIgnoreDifferences=true]` — without it `selfHeal` still reverts |
| The emitted tree's apply fails: `field is immutable` on the migrate Job | The watcher patched a kustomize `images:` override, moving the tag under the Job name that hashes the old image | for an `x deploy --method kustomize` tree, promote by re-emitting with the new `--image` and committing — never an `images:` patch ([the emitted tree](#the-emitted-kustomize-tree)) |
| Permanently `OutOfSync` on a clean cluster | The patch *creates* the kustomize object on sources that have none in git, so ignoring only `.../images` leaves the parent object itself diffing | ignore the whole `/spec/source/kustomize` object, not just its `images` key |
| A pod-template annotation flips back and forth | A config-reload controller stamps a `last-reloaded-from` annotation to trigger the rollout; `selfHeal` strips it | `ignoreDifferences` on that one JSON pointer |

Rolling back is not a git revert, because the deploy never touched git. See
[`06-runbooks.md`](./06-runbooks.md) — and pause the image watcher **first**, or it re-applies the
bad digest on its next poll.

## Ingress and TLS

Issue the certificate with cert-manager into a Secret, then reference that Secret from the route.
Never use an ingress controller's built-in ACME resolver alongside cert-manager — two things
requesting the same name is a rate-limit incident waiting to happen.

**DNS must resolve to the ingress before the certificate can issue.** An HTTP-01 challenge is solved
on port 80 of whatever the name points at. A workload that mounts the TLS Secret directly — a NATS
listener terminating its own TLS, for example — stays `Pending` until the first issuance lands, which
reads as "the deploy is broken" when it is really "DNS is not pointed yet".

Certificate renewal rewrites the Secret. An ingress controller re-reads it; a process that loaded it
at start does **not** — give that pod a config-reload sidecar or it will serve a stale certificate
until somebody restarts it, up to 90 days later.

## Pod hardening baseline

This repo's `docker/helm/` sets all of this. The chart `x new` writes sets the same keys, but its pod identity differs: `runAsUser`, `runAsGroup` and `fsGroup` all `1000`, where this repo's sets `runAsUser: 65532` and no group (`As of 2026-10`). What a test holds equal between the two is narrower — probes, the Service spec, the Secret a role reads, the bounded `/tmp` and the NetworkPolicy (`scaffold-helm-parity.test.ts`); the security context is held by neither. Keep it.

| Setting | Value | Why |
|---|---|---|
| `runAsNonRoot` / `runAsUser` | `true` / `65532` in **this repo's** chart; `true` / `1000` (plus `runAsGroup` and `fsGroup: 1000`) in the chart `x new` writes | each matches its own image (`As of 2026-10`): this repo's is distroless `nonroot`, 65532; a scaffolded app's is `oven/bun:1.5-alpine` with `USER 1000:1000`, the base image's `bun` user — one constant, `RUNTIME_UID` in [`scaffold-helm.ts`](../../packages/cli/src/templates/scaffold-helm.ts), read by both its Dockerfile and its chart. A hand-written manifest set reads the uid out of its own image (`docker run --rm <image> id -u`) rather than copying either number |
| `readOnlyRootFilesystem` | `true` | with an `emptyDir` at `/tmp`, **and**, for a release with no object storage (`S3_ENDPOINT` unset), `ULTIMATE_STATE_DIR=/tmp/x` in its Secret: the embedded database and the embedded disk live in `.x/`, and `/app/.x` is on the read-only root. With `DATABASE_URL` and `S3_ENDPOINT` set nothing creates it (`packages/cli/src/runtime-bindings.ts`) |
| `allowPrivilegeEscalation` | `false` | — |
| `capabilities.drop` | `[ALL]` | but see below |
| `seccompProfile` | `RuntimeDefault` | — |
| `terminationGracePeriodSeconds` | derived per role: `45` web/sync, `35` scheduler/replicator, `3635` worker: its `35` plus `roles.worker.retireSeconds` | preStop (5s, web/sync on 1.30+) + the readiness grace (`drain.readinessGraceSeconds`, web/sync only) + the worker's retire (`roles.worker.retireSeconds`, worker only) + the drain budget (`drain.deadlineSeconds` for every role but the worker; the worker's is `drain.workerDeadlineSeconds` when > 0, else `drain.deadlineSeconds`) + `drain.teardownMarginSeconds` (10s). Never set it by hand: `x deploy --method helm` passes those chart values from the app's own `drain` config (`deadlineMs` — every role's drain budget, web included, since 25.0.0 deleted `configureHttp`'s `drainTimeoutMs`; `workerDeadlineMs` — `ROLE=worker`'s in its place, up to a day, since 26.0.0; and `readinessGraceMs`, in seconds), so a raised budget raises its roles' grace with it. The `container` CI job refuses a value below 35 |
| `minReadySeconds` | `10` | a new pod must stay Ready this long before the rollout counts it and terminates an old one, so a role that passes its first probe and crashes seconds later never replaces a working pod. `maxUnavailable: 0`, `maxSurge: 1` on every rolling role |
| `roles.worker.retireSeconds` | `3600` — on (`As of 30.0.0`), `0` off | the worker's retire, set by `x deploy --method helm` from `drain.workerRetireMs`. Above 0, the worker gets a `preStop` that sends PID 1 SIGUSR2 and waits for it to exit, for at most those seconds: it claims nothing more, aborts nothing, logs `jobs.worker.retiring` / `jobs.worker.retired`, and exits 0 once its held jobs finish (`packages/cli/src/serve-retire.ts`). Bounded, not unconditional: a job still running when `retireSeconds` end gets the SIGTERM, and what outlasts the drain budget after it is cut (exit 70) — so a held job finishes only if it ends within `retireSeconds` plus the drain budget. The value is the longest a held job may run before the SIGTERM and its drain; the seconds are added to the worker's grace period, which the kubelet counts the `preStop` against. Both charts, this repo's and the one `x new` writes, and the emitted kustomize tree, as an inline `bun -e` loop ([Deployment](../../wiki/Deployment.md#retiring-a-worker-before-sigterm)). For a hand-written manifest or another orchestrator the same preStop is `x retire --wait` ([`07-deploy-contract.md`](./07-deploy-contract.md#retiring-a-worker-from-any-orchestrator)) |
| `lifecycle.preStop.sleep` | `5`s, on Kubernetes 1.30+ only | holds SIGTERM while endpoints converge. The chart's floor is 1.27 and the field does not exist below 1.30, so it renders only where the API server knows it; below that the framework's readiness grace covers the same race |
| `startupProbe` | 30 × 5s | sized for an image with **no prebuilt store**, where a `web` pod runs Babel over every island and Sass over every stylesheet before its HTTP listener opens (4.2–4.8 s and 8–9 CPU-seconds on the demo app, `As of 2026-10-01`) — a liveness probe counting from container start restarts a pod that is merely booting. An image built from the scaffolded Dockerfile carries the store (`RUN … build --target prebuilt`) and is ready in 1.6–1.7 s; one that does not logs `X_IMAGE_NOT_PREBUILT` on every boot. The metrics listener opens first on every role, and the background roles build nothing either way |
| `ULTIMATE_CURSOR_SECRET` | in the release's Secret | a boot outside `development`/`test` on the development cursor key the framework ships is refused (`X_CURSOR_SECRET_DEV`) |
| `STORAGE_SIGNING_SECRET` | in the release's Secret, unless `S3_ENDPOINT`/`S3_BUCKET` select object storage | a boot outside `development`/`test` on the embedded disk with no real key is refused (`X_ENV_MISSING`). Both secrets are in the `# --- Framework` section `x env example` writes; `ULTIMATE_ENV=production x env check` against the Secret's values reports either one missing before a pod does |
| `tmp.sizeLimit` | `512Mi` on the `/tmp` `emptyDir` | an unbounded `emptyDir` is node disk: one pod filling it (the embedded-state directory above, a runaway upload) evicted its neighbours for disk pressure. Past the limit the kubelet evicts that pod alone. Raise it if `ULTIMATE_STATE_DIR` holds more; a values file with no `tmp.sizeLimit` refuses to render |
| `roles.<role>.resources.requests.memory` | web `128Mi`, worker `160Mi`, scheduler `160Mi` (`As of 2026-11`, 31.18.0) | measured idle plus headroom, not guessed: a demo-app `web` pod idled at 73 MiB, and `ROLE=worker` / `ROLE=scheduler` of the reference app idled at 138 / 137 MiB (Bun 1.4.4, 45 s). The request is what the scheduler packs nodes by; the **limit** (unchanged: 512Mi web/scheduler, 1Gi worker) is what an OOMKill reads. Re-measure under your own load and set both; `UltimateMemoryNearLimit` fires at 90% of the limit |
| `networkPolicy` | on, ingress **and egress** | one NetworkPolicy per role (`templates/networkpolicy.yaml`): `http` (web, sync) from `httpFrom` — any source until you name your ingress controller's namespace — and `metrics` from `metricsFrom`, any pod in the cluster and nothing outside it. Nothing else reaches a pod; kubelet probes are node traffic, which a policy never blocks. `egress` is filtered by default and closes only what is dangerous: port 53 to cluster pods and NodeLocal DNSCache's `169.254.20.10`, every cluster pod by selector, and `0.0.0.0/0`/`::/0` — private ranges **included**, so a database on a VPC address keeps working — except `169.254.0.0/16` (the metadata endpoint: the node's cloud credentials), `fe80::/10`, `fd00:ec2::254/128` and `64:ff9b::a9fe:a9fe/128` (metadata over NAT64). **Recommended hardening**, once your backends' addresses are known: this namespace's pods only, RFC 1918, `100.64.0.0/10`, `fc00::/7` and `64:ff9b::/96` excepted, one rule per backend — the exact list is in `values.yaml`'s comment. A list you set **replaces** the default whole; `egress: []` turns filtering off. An IPv6 cluster whose pods hold global addresses must narrow `::/0` itself. The migrate Job has its own (`templates/migrate-networkpolicy.yaml`, a hook): no ingress, and the default list plus yours, so a narrowed list never cuts it off its server. Held by `scripts/helm-template.test.ts` and the `container` CI job. Inert on a CNI that does not enforce NetworkPolicy |
| `roles.<role>.existingSecret`, `migrate.existingSecret` | unset: the release-wide `existingSecret` | name a narrower Secret per role so a compromised pod holds only what it reads — see [`02-secrets.md`](./02-secrets.md#one-secret-per-role) |

`capabilities.drop: [ALL]` is right for Ultimate's own image. It is not universally right: an
upstream image whose entrypoint drops its own privileges (via `setpriv` or similar) needs the
capability to do that, and dropping ALL breaks it at start with an error that does not say so.

## Placement

| Rule | Why |
|---|---|
| Pin stateless roles to general-purpose workers | control-plane nodes should not run app pods |
| Taint the node holding Postgres and the cache; tolerate it only from those workloads | a noisy app pod must not evict the database |
| Node-local volumes bind the pod to the node it first scheduled on | so a node-local PVC is a placement decision, not a storage decision |
| Never bind a host port you have not checked | a `hostNetwork` DaemonSet already owning a port makes a second one CrashLoop on exactly one node, so N-1 of N look healthy |

That last row is a real outage shape: a metrics exporter's default port collided with an ingress
controller's host-bound metrics port on the single public node. Four of five nodes reported fine.
The dashboard looked fine. One node was silently unmonitored.

## Naming

| Thing | Form |
|---|---|
| namespace, Service, image repo | RFC1123 — lowercase, hyphens, **no underscores** |
| Postgres database and role | **underscores** — `<app_with_underscores>` |

Those two forms differ, so a `sed` that renames the hyphenated slug does not touch the database
name. Check it by hand, every time.

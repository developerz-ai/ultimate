{{/* Shared naming and pod plumbing. One image, one env block, one security context. */}}

{{- define "ultimate.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "ultimate.fullname" -}}
{{- printf "%s-%s" .Release.Name (include "ultimate.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
`toString` on both halves: `--set image.tag=1234567` hands the chart an int64, and `printf "%s"`
renders `%!s(int64=1234567)` into the reference — ImagePullBackOff on every workload for any
all-digit tag. `x deploy` passes `--set-string`; this holds for every other caller too. The
repository is `required`: there is no image this chart can name for you.
*/}}
{{- define "ultimate.image" -}}
{{- $repository := required "image.repository is empty — set it to the registry path your CI pushes the app image to: --set-string image.repository=ghcr.io/<org>/<app>, or x deploy --method helm --image ghcr.io/<org>/<app>:<tag>" .Values.image.repository -}}
{{- printf "%s:%s" (toString $repository) (toString (default .Chart.AppVersion .Values.image.tag)) -}}
{{- end -}}

{{/*
The ServiceAccount the pods run as. `helm create`'s semantics, because that is what an operator
reaching for these two values already expects: with `create: true` the chart's own name unless
`name` overrides it, with `create: false` whatever `name` says and the namespace `default` if it
says nothing.

Declared in values.yaml since it shipped and read by NOTHING until 2026-08: service.yaml emitted the
ServiceAccount unconditionally under `ultimate.fullname`, and both deployments.yaml and
migrate-job.yaml hardcoded that same name. An operator setting `{create: false, name: app-irsa}` for
IRSA or Workload Identity therefore got the chart's own ServiceAccount anyway, and the pods ran with
no cloud identity — a knob that reported success and changed nothing.

Resolved in ONE place so the `kind: ServiceAccount` this chart may or may not create and the
`serviceAccountName` on two workloads cannot drift apart again.
*/}}
{{- define "ultimate.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "ultimate.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/*
Each value a string and a legal label: unquoted, a release named 2048 or on reaches the API server
as a number or a boolean, and an image tag may be 128 characters where a label holds 63.
*/}}
{{- define "ultimate.labels" -}}
app.kubernetes.io/name: {{ include "ultimate.name" . | quote }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/version: {{ default .Chart.AppVersion .Values.image.tag | toString | replace "+" "_" | trunc 63 | trimAll "-_." | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/*
The container spec for a role. `role` is the only thing that varies.

`migrate` is the one role that opens no socket at all — it applies migrations and exits — so it
declares no port and no scrape target. Every OTHER role opens the metrics listener, including the
three that serve no HTTP: `queue_depth` belongs to `worker`, and a pod with no container port
named `metrics` is a ServiceMonitor with nothing to scrape and an HPA pinned at <unknown>.
*/}}
{{- define "ultimate.container" -}}
{{- $role := .role -}}
{{- $cfg := .cfg -}}
{{- $root := .root -}}
{{- $scraped := ne $role "migrate" -}}
{{/*
`roles.<role>.port` is the port the role LISTENS on — the only number a Service, an ingress backend
and two probes can all use. `PORT` is a different number for exactly one role: the sync node binds
`PORT + 1` (packages/cli/src/dev-roles.ts), so a sync container told `PORT=3001` opens 3002 and the
readiness probe polls a socket nobody bound, forever. Derived here rather than stated a second time
in values.yaml, where the two numbers would drift.
*/}}
{{- $envPort := $cfg.port -}}
{{- if and $cfg.port (eq $role "sync") -}}
{{- $envPort = sub (int $cfg.port) 1 -}}
{{- end -}}
- name: {{ $role }}
  image: {{ include "ultimate.image" $root | quote }}
  imagePullPolicy: {{ $root.Values.image.pullPolicy }}
  securityContext: {{- toYaml $root.Values.securityContext | nindent 4 }}
  env:
    - name: ROLE
      value: {{ $role | quote }}
    {{- if $cfg.port }}
    - name: PORT
      value: {{ $envPort | quote }}
    {{- end }}
    {{- if $scraped }}
    - name: METRICS_PORT
      value: {{ $root.Values.metricsPort | quote }}
    {{- end }}
    {{- /*
    One process per pod: per-pod parallelism is the HPA's. This chart sets CPU requests only, so
    auto already resolves to 1; the pin makes the count explicit, and a CPU limit added later
    cannot change it. env.ULTIMATE_PROCESSES wins when set.
    */}}
    {{- if not (hasKey $root.Values.env "ULTIMATE_PROCESSES") }}
    - name: ULTIMATE_PROCESSES
      value: "1"
    {{- end }}
    {{- /*
    The sync node's page origin, from the one place this chart already knows it. Undeclared, a node
    reached over plain http behind this Ingress admits BOTH spellings of its host — the plain-http
    page included. env.APP_URL wins when set; an APP_URL kept in the Secret is shadowed for this
    role, so pages served from another host than the Ingress's must say so in env.
    */}}
    {{- if and (eq $role "sync") $root.Values.ingress.enabled (not (hasKey $root.Values.env "APP_URL")) }}
    - name: APP_URL
      value: {{ printf "%s://%s" (ternary "https" "http" $root.Values.ingress.tls) $root.Values.ingress.host | quote }}
    {{- end }}
    {{- range $key, $value := $root.Values.env }}
    - name: {{ $key }}
      value: {{ $value | quote }}
    {{- end }}
  {{- /*
  The Secret a role reads, per role. One Secret `envFrom`'d into every pod handed the migrate Job's
  DDL credential to the web role and the auth secret to a worker that signs nothing: a role that is
  compromised leaks what every role holds. `roles.<role>.existingSecret` (or
  `migrate.existingSecret`) names a narrower one; unset, the role reads the release-wide
  `existingSecret`, and both unset is a render error rather than a pod with no configuration.
  */}}
  envFrom:
    - secretRef:
        name: {{ required (printf "no Secret for role %s — set existingSecret, or roles.%s.existingSecret, in your values" $role $role) (default $root.Values.existingSecret $cfg.existingSecret) }}
  {{- if or $cfg.port $scraped }}
  ports:
    {{- if $cfg.port }}
    - name: http
      containerPort: {{ $cfg.port }}
    {{- end }}
    {{- if $scraped }}
    - name: metrics
      containerPort: {{ $root.Values.metricsPort | int }}
    {{- end }}
  {{- end }}
  {{/*
  Probes follow the role, because the roles do not agree on what they open. `web` and `sync` serve
  HTTP and get both probes on it. `worker`, `scheduler` and `replicator` open NO HTTP socket at all
  (packages/cli/src/metrics-endpoint.ts) — the scrape listener is the only port they have — so they
  had no probe of any kind and a wedged worker was never restarted by anything. Probing `/readyz` on
  them would have been the mirror-image bug: a port the role never opens, which is exactly what made
  sync's readiness probe meaningless.

  Liveness for all three on `/healthz` of the scrape listener (why, below). Readiness on `/readyz` of it
  (packages/cli/src/metrics-endpoint.ts), which answers 503 until `startRoles` has started the
  role (`markReady()` in packages/cli/src/role-start.ts) and again from the first instant of a
  drain. Without it a worker or scheduler pod was Ready the moment its scrape port bound — before
  its role had started — so a rolling update could replace every old worker with new ones that
  crashed later in boot. `replicator` reads `?deep=1`: it is 503 while the replication stream is
  down (`watchReplicatorReadiness`), so `kubectl get pods` shows 0/1 instead of a healthy pod
  feeding nothing. A not-ready pod still gets scraped: their headless Service publishes not-ready
  addresses (service.yaml).

  A `startupProbe` on every role, because NO listener is up early. This comment said `startRoles`
  opens the metrics listener "FIRST" and so needed no startup allowance; that is first within
  `startRoles` only. `serveApp` (packages/cli/src/serve.ts) reads the manifest and runs
  `buildIslands` BEFORE it calls `startRoles`, so on a cold pod nothing answers for as long as the
  island build takes, and a liveness probe counting from container start restarts a pod that is
  merely booting. The startup probe holds liveness and readiness off until the port answers:
  30 × 5s = 150s of boot, after which the ordinary thresholds apply.
  */}}
  {{- if $cfg.port }}
  startupProbe:
    httpGet: { path: /healthz, port: http }
    periodSeconds: 5
    failureThreshold: 30
  readinessProbe:
    httpGet: { path: /readyz, port: http }
    periodSeconds: 5
  livenessProbe:
    httpGet: { path: /healthz, port: http }
    periodSeconds: 15
  {{- /*
  The endpoint-removal race, closed from the kubelet's side where the cluster can express it. A
  `preStop` sleep holds SIGTERM back while the pod is already out of the Service's Endpoints, so a
  kube-proxy or an ingress controller that has not caught up yet still reaches a listener that
  answers. `lifecycle.preStop.sleep` is a 1.30 field (PodLifecycleSleepAction, beta and on by
  default from 1.30) and this chart's floor is 1.27, so it is rendered only where the API server
  knows it. No `exec: [sleep, …]` fallback: it would tie the chart to an image that carries a
  `sleep` binary, which the scaffold's alpine image does and a distroless one does not. Below 1.30 the
  FRAMEWORK's readiness grace (`drain.readinessGraceMs`, packages/core) is what covers the race:
  `/readyz` answers 503 while the listener stays open for that long after SIGTERM.
  */}}
  {{- if semverCompare ">=1.30-0" $root.Capabilities.KubeVersion.Version }}
  lifecycle:
    preStop:
      sleep: { seconds: {{ $root.Values.drain.preStopSleepSeconds | int }} }
  {{- end }}
  {{- else if $scraped }}
  startupProbe:
    httpGet: { path: /metrics, port: metrics }
    periodSeconds: 5
    failureThreshold: 30
  readinessProbe:
    {{- if eq $role "replicator" }}
    httpGet: { path: '/readyz?deep=1', port: metrics }
    periodSeconds: 10
    {{- else }}
    httpGet: { path: /readyz, port: metrics }
    periodSeconds: 5
    {{- end }}
  {{- /*
  Liveness is `/healthz`, never `/metrics`: the scrape path answers 200 for as long as the listener is
  up, and `/healthz` is the one path on it that reads the loops' heartbeats (livenessPayload(),
  packages/cli/src/metrics-endpoint.ts) — 503 once a claim loop, the scheduler or the replicator
  stops stamping, so a wedged loop is restarted rather than scraped forever. With a grace of its own:
  a probe has the pod's otherwise, and a restart by the probe runs the preStop below too, so a wedged
  worker had its whole retire, an hour by default, before the kubelet put a working one in its place.
  It is what the role drains in, and the whole time such a restart may take, the preStop included. So a
  worker that retires may spend it there, and is then killed with the jobs it holds, which another
  worker takes up once their leases run out. At least 1: a pod's grace may be 0, a probe's may not.
  */}}
  livenessProbe:
    httpGet: { path: /healthz, port: metrics }
    periodSeconds: 15
    terminationGracePeriodSeconds: {{ max 1 (add (int (default $root.Values.drain.deadlineSeconds (ternary $root.Values.drain.workerDeadlineSeconds 0 (eq $role "worker")))) (int $root.Values.drain.teardownMarginSeconds)) }}
    failureThreshold: 4
  {{- /*
  The worker's retire, on by default: `roles.worker.retireSeconds` > 0. The preStop sends PID 1 SIGUSR2 —
  the framework's retire (packages/cli/src/serve-retire.ts): stop claiming, finish every held job
  however long it takes, abort nothing, then drain and exit 0 — and waits until PID 1 is gone, so
  the SIGTERM that follows finds nothing left to cut off. `bun -e`, never `kill`/`sleep`: bun is the
  one binary every app image is guaranteed to carry (the image's CMD, exec form, starts it, so it IS
  PID 1). The kubelet counts the preStop against the grace period, so `retireSeconds` is added to
  it (`ultimate.terminationGracePeriodSeconds`) and is the longest a retire may take: the wait ends
  there, so the SIGTERM still has the drain budget to cut off and hand back in. A preStop that
  outlives the grace leaves the kubelet 2 s and then SIGKILL, and the run with its lease unreturned.
  */}}
  {{- if and (eq $role "worker") (gt (int $cfg.retireSeconds) 0) }}
  lifecycle:
    preStop:
      exec:
        command:
          - bun
          - -e
          - "process.kill(1, 'SIGUSR2'); const end = Date.now() + {{ int $cfg.retireSeconds }} * 1000; for (let n = 1; Date.now() < end; n++) { try { process.kill(1, n % 5 === 0 ? 'SIGUSR2' : 0); } catch { break; } await Bun.sleep(1000); }"
  {{- end }}
  {{- end }}
  resources: {{- toYaml $cfg.resources | nindent 4 }}
  volumeMounts:
    - name: tmp
      mountPath: /tmp
{{- end -}}

{{/*
A role's terminationGracePeriodSeconds: everything the kubelet must wait out before SIGKILL, in the
order it is spent.

  preStop sleep          `drain.preStopSleepSeconds` — only a role with an HTTP port (web, sync)
                         renders one, and only on 1.30+ (`ultimate.container`)
  readiness grace        `drain.readinessGraceSeconds` — /readyz at 503 with the listener open.
                         Web and sync only: every other role drains with NO grace
                         (`lifecycleForRole`, packages/cli/src/serve-boot.ts)
  worker retire          `roles.worker.retireSeconds` — the SIGUSR2 preStop; worker only, 0 off
  drain budget           `drain.deadlineSeconds` — app.config.ts `drain.deadlineMs`, every role;
                         the worker's is `drain.workerDeadlineSeconds` instead when > 0
                         (app.config.ts `drain.workerDeadlineMs`, up to a day)
  teardown margin        `drain.teardownMarginSeconds` — the release after the drain, and headroom

Defaults: web/sync 5 + 5 + 25 + 10 = 45 (40 below 1.30), scheduler/replicator 25 + 10 = 35, worker
3600 + 25 + 10 = 3635.
A role nothing routes to used to get web's 45 and a raised budget got nothing: one literal for five
roles, sized for none of them once `drain.deadlineMs` moved.
*/}}
{{- define "ultimate.terminationGracePeriodSeconds" -}}
{{- $drain := .root.Values.drain -}}
{{- $total := add (int $drain.deadlineSeconds) (int $drain.teardownMarginSeconds) -}}
{{- if eq .role "worker" -}}
{{- if gt (int $drain.workerDeadlineSeconds) 0 -}}
{{- $total = add (int $drain.workerDeadlineSeconds) (int $drain.teardownMarginSeconds) -}}
{{- end -}}
{{- $total = add $total (int .cfg.retireSeconds) -}}
{{- end -}}
{{- if .cfg.port -}}
{{- $total = add $total (int $drain.readinessGraceSeconds) -}}
{{- if semverCompare ">=1.30-0" .root.Capabilities.KubeVersion.Version -}}
{{- $total = add $total (int $drain.preStopSleepSeconds) -}}
{{- end -}}
{{- end -}}
{{- $total -}}
{{- end -}}

{{/*
The writable scratch every pod mounts at /tmp — the root filesystem is read-only. Bounded, because
an `emptyDir` with no `sizeLimit` is node disk: one role filling /tmp (an embedded-state directory
under `ULTIMATE_STATE_DIR`, a runaway upload) evicts its NEIGHBOURS for disk pressure, where with a
limit the kubelet evicts that pod alone.
*/}}
{{- define "ultimate.tmpVolume" -}}
- name: tmp
  emptyDir:
    sizeLimit: {{ required "tmp.sizeLimit is unset — set it in your values (e.g. 512Mi): an unbounded /tmp is node disk" (default dict .Values.tmp).sizeLimit | quote }}
{{- end -}}

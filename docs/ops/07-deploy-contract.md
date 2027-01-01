# What a deploy guarantees

**`ROLE=migrate` finishes before a role of the new build serves; a role that finds its schema
missing refuses rather than guessing; two adjacent releases may serve together; a rollback is a
redeploy of the older image.** Each row below names the code or the chart line that holds it.
`As of 2026-11`; the chart rows hold from a chart rendered by 31.29.

| Guarantee | Held by | State |
|---|---|---|
| migrate runs to completion before any role of the new build starts | the chart's migrate Job; `x deploy`'s first compose step; every compose service's `depends_on: migrate: service_completed_successfully` | shipped |
| the same order under `helm`, Argo CD, an applier that ignores hooks, and `helm rollback` | the same Job, ordered per applier ([`01-kubernetes.md`](./01-kubernetes.md#migrations)) | shipped, 31.29 chart |
| a serving role never runs DDL | `SchemaMode` `'verify'` on an external database (`packages/cli/src/serve-boot.ts`) | shipped |
| a role over a schema behind its build — framework stamp or app ledger — does not serve | `verifySchema` (`packages/cli/src/framework-schema-verify.ts`) → `X_FRAMEWORK_SCHEMA_UNAPPLIED` / `X_APP_MIGRATIONS_UNAPPLIED` | shipped |
| it waits with bounded backoff, logs one line, then exits (`ULTIMATE_SCHEMA_WAIT_MS`, default 300000, `0` refuses at once) | `waitForSchema` (`packages/cli/src/framework-schema-wait.ts`) | shipped |
| a role over a database a newer major stamped refuses at once, without waiting | `aheadByMajor` (`packages/cli/src/framework-schema-stamp.ts`) | shipped |
| an old pod restarting mid-rollout still serves | the stamp keeps the last 16 framework-schema hashes (`STAMP_KEEP`, `packages/cli/src/framework-schema-stamp.ts`) | shipped |
| app release N-1 runs on release N's schema | `X_MIGRATION_ROLLING_UNSAFE` at `x db gen` | shipped |
| a rollback over a destroyed column refuses before anything serves | `X_MIGRATION_ROLLBACK_DESTRUCTIVE` in the older image's migrate | shipped, from the release after the one that recorded the bit |
| in-flight work drains on SIGTERM; abandoned work exits 70 | `@ultimat3/core`'s drain, `DRAIN_TIMEOUT_EXIT_CODE` | shipped |
| a worker stops claiming before SIGTERM and finishes every held job that ends within the retire bound, on any orchestrator; one still running at the bound gets the SIGTERM and its drain budget | the chart's worker preStop (`roles.worker.retireSeconds`); elsewhere `x retire --wait --timeout` ([below](#retiring-a-worker-from-any-orchestrator)) | shipped `As of 2026-12` |
| every probe a manifest declares on the app's image is one the boot answers | `x deploy verify --manifests` — warnings only (`X_DEPLOY_PROBE_PATH`): [`01-kubernetes.md`](./01-kubernetes.md#check-the-probes-before-you-apply) | shipped `As of 2026-12`, report-only |
| a worker's `preStop` is the framework's, never an inline signal of its own | the same command — warnings only (`X_DEPLOY_PRESTOP_INLINE`) | shipped `As of 2026-12`, report-only |
| each role's environment holds every key the boot refuses without | `x env --contract` lists them ([below](#what-each-role-reads)); the boot's own refusal (`X_ENV_MISSING`, `X_CURSOR_SECRET_DEV`) is what enforces it | shipped `As of 2026-12` |
| every failure the running fleet can show raises an alert that links its runbook | `docker/helm/templates/alert-rules.yaml`, `runbook_url` per rule; `scripts/chart-alerts.test.ts` refuses a rule whose anchor is not a heading in [`06-runbooks.md`](./06-runbooks.md) | shipped; a failure that fails the deploy command itself raises none — [the failure table](#failures-their-alert-and-their-runbook) |

## Order: migrate before roles

| Platform | What runs migrate | What holds the roles back | A failed migrate |
|---|---|---|---|
| Kubernetes | the chart's one migrate Job, ordered per applier — `helm` hook (`pre-install,pre-upgrade,pre-rollback`), Argo CD `Sync` hook in wave `-1`, or, for an applier that ignores both, an ordinary Job named `<release>-migrate-<8 hex of a hash of the image, the `migrate` values and the chart version>`: [`01-kubernetes.md`](./01-kubernetes.md#migrations) | under `helm`, no Deployment changes until the Job succeeds; `x deploy --method helm` waits `--timeout`, default `15m` (`HELM_DEFAULT_TIMEOUT`, `packages/cli/src/cmd-deploy-helm.ts`). Elsewhere, the wave order, or the roles waiting unready ([next section](#a-role-over-a-schema-that-is-behind)) with `maxUnavailable: 0` keeping the old pods serving | the release or sync fails before any role rolls; the old pods keep serving ([stuck app](./06-runbooks.md#an-app-is-stuck-and-nobody-noticed)). A chart before 31.29 under a hook-blind applier runs no migrate at all |
| Compose (`x deploy --method compose`) | step 1, `docker compose run --rm migrate` (`DEPLOY_ROLES`, `packages/cli/src/cmd-deploy.ts`) | the plan stops at the first failed step; `docker compose up` itself refuses a service before `migrate` completed (`docker/docker-compose.prod.yml`) | `X_DEPLOY_FAILED` naming the step, nothing rolled |
| PaaS | the platform's release phase running the image with `ROLE=migrate` | the platform | the platform keeps the previous release |

What `ROLE=migrate` does, in order (`runMigrations`, `packages/cli/src/serve.ts`):

| Step | Refuses with |
|---|---|
| the framework tables under the migration advisory lock, one transaction per table with a 500 ms lock wait and retries, an index of a table of 8 MB or more `concurrently` and in none, no table lock when nothing is missing; then the build's stamp on `x_jobs` | `X_FRAMEWORK_SCHEMA_FAILED` |
| the app's migrations through the ledger, under the same lock (60 s wait, `MIGRATION_LOCK_WAIT_MS`) | `X_MIGRATE_CONCURRENT`, `X_DB_LOCK_TIMEOUT`, `X_MIGRATION_CONFLICT`, `X_MIGRATION_ROLLBACK_DESTRUCTIVE` |
| the live schema against the ledger just written | `X_DB_DRIFT` — exits non-zero, so the deploy does not roll on |

## A role over a schema that is behind

**A serving role waits, unready, until the schema is its build's, then serves; past a deadline it
exits with the code that names what is missing.** One boot read, two facts
(`verifySchema`, `packages/cli/src/framework-schema-verify.ts`):

| Fact | Behind means |
|---|---|
| the framework stamp `ROLE=migrate` leaves on `x_jobs` | this build's framework schema hash is not in it. The hash covers the framework's DDL, not the version: a release that changed no framework table passes before its migrate runs |
| the app's ledger, `x_migrations` | a migration this build ships is not in it, or the table does not exist |

| The role finds | It |
|---|---|
| both current | serves |
| either behind | waits, reading again on core's backoff curve (1 s, capped at 15 s), logging `ultimate schema waiting` once and `ultimate schema applied` when it ends (`packages/cli/src/framework-schema-wait.ts`). `web` and `sync` answer `/healthz` 200 and `/readyz` 503 on their own port meanwhile (`packages/cli/src/serve-boot-probe.ts`), so the probes see a live pod that is not ready. `framework_schema_applied` reads 0 every round |
| still behind after `ULTIMATE_SCHEMA_WAIT_MS` (default 300000; `0` refuses at once) | exits with `X_FRAMEWORK_SCHEMA_UNAPPLIED` or `X_APP_MIGRATIONS_UNAPPLIED`, `meta.waitedMs` saying how long. A SIGTERM mid-wait ends it too: a drain, not a wait to the deadline |
| a schema read that never answers (database unreachable, pool still dialling) | ends at the remaining deadline, at least 1 s per read: the last verdict's refusal, or `X_DB_UNAVAILABLE` before any read answered |
| a framework stamp whose newest build is a newer major than its own | exits with `X_FRAMEWORK_SCHEMA_UNAPPLIED` at once: no migrate of this build is coming |
| its hash in the stamp, newest applied build another major | serves, logs `ultimate framework major skew` once (`reportSkew`); `framework_schema_major_skew` reads 1 |
| the ledger holding migrations this build does not ship | serves, logs `ultimate app migrations ahead` once: a rollback, or an old pod of a rollout whose migrate already ran |

## Drain

SIGTERM drains every role: readiness grace (web and sync only), stop accepting, finish in-flight
work inside `drain.deadlineMs`, hand off, close. Per-role steps:
[Deployment](../../wiki/Deployment.md#graceful-drain-on-sigterm).

| Role | Chart `terminationGracePeriodSeconds`, defaults | Rollout strategy |
|---|---|---|
| `web`, `sync` | preStop 5 + grace 5 + drain 25 + margin 10 = 45 (40 below Kubernetes 1.30) | `RollingUpdate`, `maxUnavailable: 0`, `maxSurge: 1` |
| `worker` | retire 3600 + drain 25 + margin 10 = 3635 | `RollingUpdate`, as above |
| `scheduler` | drain 25 + margin 10 = 35 | `RollingUpdate`, as above |
| `replicator` | drain 25 + margin 10 = 35 | `Recreate`: one pod holds the slot |

Every Deployment waits `minReadySeconds: 10` before a new pod counts, so one that crashes seconds
after its first ready probe stops the rollout instead of replacing a working pod. Source:
`ultimate.terminationGracePeriodSeconds` in `docker/helm/templates/_helpers.tpl`,
`docker/helm/templates/deployments.yaml`.

| Exit | Means |
|---|---|
| `0` | drained clean |
| `70` | work abandoned at the deadline, logged `X_SHUTDOWN_TIMEOUT` → [runbook](./06-runbooks.md#x_shutdown_timeout-in-the-logs-on-every-deploy) |
| `1`, logged `ultimate boot failed` or `ultimate stop failed` | the boot refused, or the process served and its own teardown threw; the line names the error |
| any other non-zero during boot | the boot refused (a coded error on the last log line) |
| `143`, or `137` once the grace is over | stopped in its first moments, before the process listens for signals (about 0.3 s for a small app, `As of 2026-12`). Under an init (`init: true`, as the Compose files have it) the signal ends it: `143`. Where the image's entry is PID 1, as in the chart, the kernel drops that first SIGTERM: the container boots on and is killed at the end of its grace, `137` |

Compose derives none of this: `stop_grace_period: 40s` in `docker/docker-compose.prod.yml` is
sized for the defaults; raise it with `drain.deadlineMs`. Compose rolls `web` and `sync`
stop-first while they publish a host port ([README](./README.md#the-ladder)).

### Retiring a worker from any orchestrator

**Before a worker's SIGTERM, run `x retire --wait` inside its container: the worker stops claiming
and exits once its held jobs finish — within `--timeout`, the SIGTERM then finds nothing to cut.**
A container running more than one process (`ULTIMATE_PROCESSES`) retires every child and exits once
the last is done: no child is cut at the drain budget before the SIGTERM.
A bounded attempt, not a promise: exit 0 says the pid is gone, and a job still running at
`--timeout` is `X_RETIRE_TIMEOUT`, then the SIGTERM's drain budget, then cut. `As of 2026-12`
(`packages/cli/src/cmd-retire.ts`; the worker's side is `packages/cli/src/serve-retire.ts`).

`x retire [--wait] [--pid 1] [--timeout 3600s] --json` needs no app root: the pid is the whole
authority. In the scaffolded image the CLI is `bun node_modules/@ultimat3/cli/src/bin.ts` (no bin
symlink), so a worker's hook is:

```bash
bun node_modules/@ultimat3/cli/src/bin.ts retire --wait --timeout 3600s --json
```

| Flag | Default | Does |
|---|---|---|
| `--wait` | off | after the signal, poll every 1 s until the pid is gone, re-sending SIGUSR2 every 5 s (a signal landing before the boot armed its listener is dropped; a repeat joins the retire in flight) |
| `--pid <n>` | `1`, the container's first process | the process to retire. That is the server, unless an init is (`init: true` in Compose): name the server's own pid there |
| `--timeout <duration>` | `3600s` (`WORKER_RETIRE_DEFAULT_MS`) | how long `--wait` waits: `3600s`, `2h`, `PT1H`. Match it to `drain.workerRetireMs`, and give the orchestrator's stop timeout at least this plus the drain budget |

| Outcome | Exit | Means |
|---|---|---|
| retired | `0` | with `--wait`, the pid is gone; `data.retired: true`, `data.sent` counts the signals |
| nothing to retire | `0` | the pid was already gone (`data.signalled: false`) |
| signalled | `0` | without `--wait`: sent once, never looked at again (`data.retired: false`) |
| `X_RETIRE_TIMEOUT` | `1` | still running at `--timeout`: the SIGTERM that follows cuts its held jobs at the drain budget |
| `X_RETIRE_SIGNAL_REFUSED` | `1` | the OS refused the signal: another user's pid (EPERM), or Windows, which has no SIGUSR2. Run the hook as the image's user |

| Orchestrator | Where it goes |
|---|---|
| Kubernetes, the shipped chart or the emitted kustomize tree | already there: the worker's `preStop` is an inline `bun -e` loop doing the same (SIGUSR2 to PID 1, re-sent every 5 s, ended at `roles.worker.retireSeconds`), which ends silently at the bound rather than exiting 1. The chart moves to `x retire` in a later major, not before: the loop needs only `bun` in the image, `x retire` needs the CLI at that path and 32.2.0 or later, so an older image a rollback re-emits, or one built another way, would lose its retire |
| Kubernetes, hand-written manifests | `lifecycle.preStop.exec.command` on the worker container, `--timeout` = the retire seconds added to `terminationGracePeriodSeconds`. `x deploy verify --manifests` warns while it is an inline signal instead |
| Compose, or any runtime with no hook | run it yourself before the stop: `docker compose exec worker bun node_modules/@ultimat3/cli/src/bin.ts retire --wait --json`, then `docker compose stop worker` |

## What each role reads

**`x env --contract [--role <role>] --json` is the list of every variable a deploy owes the app —
the app's `envSchema` and every name the framework reads — and it never reads a value, so it is
safe to print in CI.** `As of 2026-12` (`packages/cli/src/cmd-env-contract.ts`).

| Field (`data.variables[]`) | Is |
|---|---|
| `key`, `type`, `description` | the variable |
| `source` | `app` (`envSchema` in `app.config.ts`) or `framework` |
| `need` | `required` (every process), `deployed` (required in `requiredIn`, e.g. `staging`/`production`), or `optional` |
| `roles` | `all`, or the roles an app declaration names |
| `secret` | `true` for an app key declared `secret`, a framework secret, or a name core redacts in logs |
| `owner` | the framework package that reads it (`db` is `@ultimat3/db`), on the optional framework names |
| `condition` | when a framework key is read at all (object storage off, push on) |

Use it as the manifest for each role's environment: the `secret: true` rows go in that role's
Secret (`roles.<role>.existingSecret` in the chart — [`02-secrets.md`](./02-secrets.md#one-secret-per-role)),
the rest in a ConfigMap or `env`. `--role` narrows to the rows whose `roles` are `all` or name that
role; it is coarse for the framework's rows, which are all `all` — `FRAMEWORK_ENV` records which
package reads a name, not which role — so a per-role Secret can be narrower than the list. `--role`
outside `ROLES` is `X_CLI_BAD_FLAG`; without `--contract` it is refused too. The values themselves
are checked by `ULTIMATE_ENV=production x env check` against the real environment.

## The skew window

Which versions may serve at the same time during a rolling deploy:

| Pair | May serve together | Held by |
|---|---|---|
| app code N-1 and N, over N's schema | yes — one release apart | `X_MIGRATION_ROLLING_UNSAFE`: a column drop takes two releases, retired first ([Entities and migrations](../../wiki/Entities-And-Migrations.md)) |
| app code N, over N-1's schema | never | the order above; a role that meets it waits, then `X_APP_MIGRATIONS_UNAPPLIED` |
| framework builds whose schema hashes are both in the stamp | yes — the last 16 distinct hashes | `stampVerdict` |
| framework builds a major apart | yes, with one warning per boot | `reportSkew`. [Stability](../../wiki/Stability.md): at most one major per 90 days, and `x upgrade` moves one major per run |
| a browser tab of build A, a web pod of build B | hashed assets: inside `assets.retain`'s `builds`; an action whose input changed incompatibly: `X_BUILD_SKEW` | [Deployment](../../wiki/Deployment.md#hashed-assets-across-a-deploy--assetsretain) |
| a realtime client and a sync node | only at the same `PROTOCOL_VERSION` (`packages/realtime/src/wire-version.ts`); otherwise `X_PROTOCOL_VERSION` in both directions | each bump is an [Upgrading](../../wiki/Upgrading.md) entry |

## Rollback

**A rollback runs the older build's migrate before any role rolls back.** `x deploy --image
<previous> --json` always does. `helm rollback` does only to a revision rendered by a 31.29+ chart:
Helm runs the TARGET revision's hooks, and only from 31.29 is the Job a `pre-rollback` hook
([`01-kubernetes.md`](./01-kubernetes.md#migrations)). To an older revision, `helm rollback` skips
the ledger check (`X_MIGRATION_ROLLBACK_DESTRUCTIVE`, `X_MIGRATION_CONFLICT`): use `x deploy --image`.
The emitted kustomize tree: re-emit with `--image <previous>` and run its `data.apply`. It renders
the overlay once, deletes the older image's Job only if its `Complete` condition is `True` (never one
running), applies that Job ALONE from the snapshot, `kubectl wait`s for it to complete (`--timeout`,
default 15m), and only then applies the roles from the same snapshot — so a refused ledger stops the
line before an older pod is submitted. A bare `kubectl apply -k` of the tree does not gate: it
submits the roles beside the Job, and an older build whose hash the stamp still lists boots at once.
Argo CD gates through the Job's `sync-wave: "-1"` only when the older Job is NOT already in the
cluster: with `prune: true` the newer release's sync removed it; with pruning off it is still there,
complete, and the rollback sync reuses it without rerunning the ledger check — delete it
(`kubectl delete job <data.migrateJob of the older emit>`) before the rollback sync. Flux's
kustomize-controller does not gate ([`01-kubernetes.md`](./01-kubernetes.md#the-emitted-kustomize-tree)).

| The schema ahead of the older build | Its migrate | Its serving roles |
|---|---|---|
| additive app migrations | logs `ultimate migrate ledger ahead of build`; after ledger acceptance, tolerates extra tables, and extra columns an older insert can omit (nullable, defaulted, identity or generated). Other drift findings against the older build's snapshots still fail the Job (`As of 2027-01`) | serve, each logging `ultimate app migrations ahead` once |
| a migration recorded destructive | `X_MIGRATION_ROLLBACK_DESTRUCTIVE`, nothing serves | — |
| a framework schema change | re-applies its own DDL and moves its hash to the front of the stamp | serve; a major apart logs the skew line |

Then prove it: `x deploy verify --url <origin> --build <id> --json` samples `/readyz` until every
answer names that build. Every case: [a migration failed mid-deploy](./06-runbooks.md#a-migration-failed-mid-deploy).
GitOps: [roll back a bad image](./06-runbooks.md#roll-back-a-bad-image) — pause the image watcher
first.

## Failures, their alert and their runbook

| Failure | What you see | Alert | Runbook |
|---|---|---|---|
| the migrate Job fails | `helm upgrade` fails / `X_DEPLOY_FAILED`; the old version serves | none from the chart: the deploy command fails, a GitOps app goes `OutOfSync` | [a migration failed mid-deploy](./06-runbooks.md#a-migration-failed-mid-deploy) |
| migrate waits on a lock | `X_DB_LOCK_TIMEOUT`, `X_MIGRATE_CONCURRENT` | none | same |
| roles start before migrate | pods not ready, one `ultimate schema waiting` line each; past `ULTIMATE_SCHEMA_WAIT_MS`, `X_FRAMEWORK_SCHEMA_UNAPPLIED` / `X_APP_MIGRATIONS_UNAPPLIED` and a restart | [`UltimateSchemaUnapplied`](./06-runbooks.md#ultimateschemaunapplied), critical, after 10 m | [a role refuses an unapplied schema](./06-runbooks.md#a-role-refuses-an-unapplied-schema) |
| a fleet across a major | `ultimate framework major skew` | [`UltimateVersionSkew`](./06-runbooks.md#ultimateversionskew), after 30 m | same |
| the new build crashes after boot | restarts; the rollout stalls on `minReadySeconds` | [`UltimateTargetDown`](./06-runbooks.md#ultimatetargetdown) | [roll back a bad image](./06-runbooks.md#roll-back-a-bad-image) |
| the new build answers 5xx | — | [`UltimateServerErrors`](./06-runbooks.md#ultimateservererrors), [`UltimateErrorBudgetFastBurn`](./06-runbooks.md#ultimateerrorbudgetfastburn) | [roll back a bad image](./06-runbooks.md#roll-back-a-bad-image) |
| the new build is slow | — | [`UltimateRequestLatency`](./06-runbooks.md#ultimaterequestlatency): release-wide p95 over 1 s | same |
| the new build holds transactions open, or opens more connections | a migration waits on a lock; `53300` on pod start | [`UltimateLongTransaction`](./06-runbooks.md#ultimatelongtransaction), [`UltimateConnectionsNearMax`](./06-runbooks.md#ultimateconnectionsnearmax) | each alert's entry |
| work abandoned on drain | `X_SHUTDOWN_TIMEOUT`, exit `70` | none | [X_SHUTDOWN_TIMEOUT](./06-runbooks.md#x_shutdown_timeout-in-the-logs-on-every-deploy) |
| a rollback over a dropped column | `X_MIGRATION_ROLLBACK_DESTRUCTIVE` | none: the deploy fails | [a migration failed mid-deploy](./06-runbooks.md#a-migration-failed-mid-deploy) |
| the image cannot be pulled | `ImagePullBackOff` | operator rule, not the chart's | [`ImagePullBackOff`](./06-runbooks.md#imagepullbackoff) |
| the replicator stops consuming its slot | WAL grows on the database | [`UltimateReplicationSlotRetention`](./06-runbooks.md#ultimatereplicationslotretention); the volume, [`UltimateVolumeNearFull`](./06-runbooks.md#ultimatevolumenearfull) | [the replication slot is accumulating WAL](./06-runbooks.md#the-replication-slot-is-accumulating-wal) |
| open tabs 404 their assets after a deploy | `X_ASSET_RETAIN_UNDECLARED` at web boot | none | [Deployment](../../wiki/Deployment.md#hashed-assets-across-a-deploy--assetsretain) |

Rehearse the order before it is needed: `x drill roll-before-migrate --json` starts every role on a
scratch database before its migrate, then runs migrate, and holds `roles-wait`,
`serves-after-migrate` and `one-wait-line`. Per role, the evidence is
`.data.drills[].evidence.rollout.roles[]`: `{ role, exit, ready, readyz?, waitLines, logTail }`, where
`readyz` (`{ status, body }`) is what a role that stayed up but unready last answered, and
`serves-after-migrate` names its failing checks and last coded log line; a property that did not
hold is `X_DRILL_FAILED`.

| Role | Played when |
|---|---|
| `web`, `worker`, `scheduler` | always: `TEST_DATABASE_URL` or `TEST_REPLICATION_URL` |
| `sync` | `TEST_NATS_URL` is set |
| `replicator` | `TEST_REPLICATION_URL` names a `wal_level=logical` server, and the app has an entity on a table |

A role left out is listed in `.data.rolesNotPlayed[]` as `{ drill, role, needs }`; the `fault-drills`
CI job is red on any. `x drill --list --json` names every drill. `As of 2026-11`.

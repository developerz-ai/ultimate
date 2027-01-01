# 🐳 docker

**Deploy anywhere = containers only.** Zero platform primitives in the framework: no vendor KV, no
edge runtime, no proprietary queue, no build-plugin lock-in. If it runs containers, it runs
Ultimate — a laptop, a single VPS, ECS, Nomad, Kubernetes, a Raspberry Pi.

## One image, N roles

Build once. `ROLE` selects behaviour at start; nothing else differs between processes.

That is the **app** image — `x build --target docker` over the `docker/Dockerfile` that `x new`
writes into your app, whose `CMD` is `bun apps/web/server.ts` and whose `runRole()` reads
`ROLE`. The `Dockerfile` in *this* directory is the framework's own CLI image (`x`, compiled to one
binary); it contains no app, so it serves no role. See its header.

| Role | Scales on | HTTP | Metrics | Probe |
|---|---|---|---|---|
| `web` | RPS | `:3000` | `:9090` | `/readyz` + `/healthz` on `:3000` |
| `sync` | concurrent websockets | `:3001` | `:9090` | `/readyz` + `/healthz` on `:3001` |
| `worker` | queue depth | — | `:9090` | liveness on `/healthz` |
| `scheduler` | fixed 1 — leader election is an expiring **row**, never `pg_try_advisory_lock`: that grant belongs to the session, not to the process — a pooled node can neither renew it nor prove it still holds one | — | `:9090` | liveness on `/healthz` |
| `replicator` | 1 per database | — | `:9090` | liveness on `/healthz` |
| `migrate` | run-once, pre-deploy | — | — | none — it exits |

**`sync` ships off** in `helm/values.yaml` and at zero replicas in `docker-compose.prod.yml`: it needs
a shared `NATS_URL` and one replicator on a `wal_level=logical` Postgres, and without them it is
refused at boot (`X_REALTIME_TOPOLOGY`). The comment beside each says how to turn it on.

**Only `web` and `sync` open an HTTP socket**; the other three answer `/healthz` and `/readyz` (the
verdict only) on the scrape listener, the only port they have (`packages/cli/src/metrics-endpoint.ts`)
— which is where the chart's readiness probe on them points. Probing the app port on those roles is
the wrong assumption that once made `sync`'s readiness probe poll a port the process never opened. Every role drains on `SIGTERM`: first the
readiness grace (`drain.readinessGraceMs`, 5s outside local environments — `/readyz` answers 503
with the listener still open), then the drain itself, bounded by `drain.deadlineMs` in `app.config.ts` — 25s by default. So
`stop_grace_period` is 40s (5 + 25 + headroom), and it is **manual**: raise it with
`drain.deadlineMs`. The chart derives `terminationGracePeriodSeconds` per role instead — 45s for
web/sync (a 5s `preStop` sleep on Kubernetes 1.30+, the grace, the budget, a 10s margin), 35s for
the roles with no grace — from `drain.*` in `helm/values.yaml`, which `x deploy --method helm` sets
from the app's config. Anything below the sum is a SIGKILL on a process that was about to exit
cleanly.

## Files

| File | For |
|---|---|
| `Dockerfile` | the framework's **CLI** image: multi-stage → distroless, non-root, 221MB unpacked on Bun 1.5, one binary, no shell. Not an app image |
| `docker-compose.dev.yml` | optional local Postgres + NATS + an S3 gateway (Versity), each on a volume |
| `docker-compose.test.yml` | what the suites measure against: two Postgres servers, Redis, NATS and the same S3 gateway — in RAM, without fsync, silent. CI starts it; so does a laptop |
| `test-services.env` | the `TEST_*_URL` each of those services is found at. The one place they are written |
| `docker-compose.prod.yml` | the production topology: one service per role, one box. Point `IMAGE` at an app image |
| `helm/` | Kubernetes chart with **per-role HPAs** — where `web` and `sync` actually scale out |
| `deploy-proof/` | milestone 11's proof: `bash docker/deploy-proof/run.sh` scaffolds an app on this tree, installs it into kind with `x deploy --method helm`, and upgrades it under load, failing on one non-2xx. The upgrade crosses a migration (`x db gen deploy_proof_v2`, one nullable column) and holds a 90 s job (`HOLD_SECONDS`) past the drain budget: the proof refuses unless the v1 worker that claimed it finished it once through the retire and a v2 worker runs the next one. CI's `deploy-proof` job runs it on `main`. `compose.sh` is the Compose deploy of a fresh scaffold, and `render.sh` the `render.yaml` of [Deploy to Render](../wiki/Deploy-To-Render.md) run in containers; `compose-deploy` runs both on every push that changes code, or a page `render.sh` takes a block from. Test harness only — nothing here ships |

## Local

`x dev` needs none of this — embedded Postgres (PGlite), in-process events, S3 to a local
directory. Use compose only when you want the real services:

```sh
docker compose -f docker/docker-compose.dev.yml up -d
DATABASE_URL=postgres://ultimate:ultimate@localhost:5432/ultimate x dev
```

Every port in that file binds `127.0.0.1`. The credentials are in the file, so the short
`'5432:5432'` form put an open Postgres and an open object store on every interface the laptop had —
and Docker publishes ports with DNAT rules, which a host firewall does not see. To reach the stack
from another machine, tunnel to it (`ssh -L 5432:localhost:5432 …`) rather than widening the bind.

The S3 service is [Versity S3 Gateway](https://github.com/versity/versitygw) over a directory. A
directory under `/data` is a bucket, so the volume mounted at `/data/ultimate` is the bucket
`ultimate`, ready on the first `up`:

```sh
S3_ENDPOINT=http://127.0.0.1:9000 S3_BUCKET=ultimate S3_FORCE_PATH_STYLE=1 \
S3_ACCESS_KEY_ID=ultimate S3_SECRET_ACCESS_KEY=ultimate-dev x dev
```

No `S3_REGION`: the gateway checks the region a request was signed for, an unset region signs for
`auto`, and `auto` is the region these files give the gateway (`VGW_REGION`). Against an endpoint
that wants another one, the first write is `X_CONFIG_INVALID` naming the `S3_REGION` to set.
Production is any S3-compatible endpoint — this file picks a server for a laptop, never for a
deployment.

## Test services

The live suites skip unless their `TEST_*_URL` is set. To run them, and to run the whole gate as
CI does:

```sh
docker compose -f docker/docker-compose.test.yml up -d --wait
set -a; . docker/test-services.env; set +a
bun run verify
docker compose -f docker/docker-compose.test.yml down
```

| Rule | How |
|---|---|
| in RAM | every data directory is a tmpfs; `down` leaves nothing, and there is no volume to prune |
| no durability | Postgres: `fsync`, `synchronous_commit`, `full_page_writes` off. Redis: no snapshot, no AOF |
| silent | each server logs nothing it can be told not to, and the container log driver is `none` — `docker logs` has nothing to read. Watch one start with `docker compose -f docker/docker-compose.test.yml up postgres` |
| one definition | CI's `gate` parts start these same services by name (`docker/ci/test-services.sh`); `scripts/test-services-shape.test.ts` holds the three files to each other |

Start fewer by naming them: `up -d --wait postgres` is all the `unit` step reads.

## Build and run

```sh
x build --target docker --tag ghcr.io/you/app:1.2.3
docker run -e ROLE=worker -e DATABASE_URL=... ghcr.io/you/app:1.2.3
```

## Production

```sh
IMAGE=ghcr.io/you/app:1.2.3 docker compose -f docker/docker-compose.prod.yml run --rm migrate
IMAGE=ghcr.io/you/app:1.2.3 docker compose -f docker/docker-compose.prod.yml up -d
```

`web` and `sync` publish a host port, so both sit at `replicas: 1`: one host port has exactly one
binder, and the second container dies on `Bind for 0.0.0.0:3000 failed: port is already allocated`.
`worker` publishes nothing and scales freely. To scale the two serving roles on one box, delete
their `ports:` lines and put your own proxy on the compose network — the service name resolves to
every replica. To scale them properly, climb to the chart.

```sh
helm upgrade --install app docker/helm \
  --set image.repository=ghcr.io/you/app --set image.tag=1.2.3
```

The same chart as plain manifests, for kubectl, Argo CD or Flux: `x deploy --method kustomize --image
ghcr.io/you/app:1.2.3 --json` writes `docker/kustomize/` and applies nothing
([`docs/ops/01-kubernetes.md`](../docs/ops/01-kubernetes.md#the-emitted-kustomize-tree)). What each
role's environment must hold: `x env --contract --role <role> --json`.

What a compromised pod can reach, bounded by the chart's defaults (`helm/values.yaml`):

| Value | Default | Holds |
|---|---|---|
| `existingSecret`, `roles.<role>.existingSecret`, `migrate.existingSecret` | one release-wide Secret | a role reads its own Secret when you name one — the migrate Job's schema-owning `DATABASE_URL` off the web pods |
| `tmp.sizeLimit` | `512Mi` | `/tmp` is an `emptyDir`; past the limit the kubelet evicts that pod, never its neighbours |
| `networkPolicy` | on, ingress **and egress** | one NetworkPolicy per role: `http` from `httpFrom` (any source until you name your ingress controller's namespace), `metrics` from inside the cluster only. Egress: DNS, every cluster pod and every routable address, private ranges included — never `169.254.0.0/16` (cloud metadata, link-local), `fe80::/10`, `fd00:ec2::254`, `64:ff9b::a9fe:a9fe`. Closing private ranges too is the recommended hardening in `values.yaml`; a list you set replaces the default whole (`egress: []` = off) |

Compose has no egress policy: on a cloud VM every container reaches the metadata endpoint unless the
host blocks it. On AWS require IMDSv2 with a hop limit of 1 —
`aws ec2 modify-instance-metadata-options --instance-id <id> --http-tokens required --http-put-response-hop-limit 1` —
so a container's extra network hop cannot fetch the instance's credentials.

## Memory per role

**These are the chart's default requests and limits: a request is a measured idle plus headroom
where the table says it was measured (web, worker, scheduler) and an unmeasured default elsewhere; a
limit is the ceiling an OOMKill reads.** Source:
`roles.<role>.resources` and `migrate.resources` in `helm/values.yaml` — the same numbers in the
chart `x new` writes (`packages/cli/src/templates/scaffold-helm.ts`). `As of 2026-12`.

| Role | Request | Limit | Measured, per the comment beside it |
|---|---|---|---|
| `web` | 128Mi, 200m CPU | 512Mi | idled at 73 Mi, the demo app, 2026-11-11 |
| `sync` | 512Mi, 200m CPU | 1Gi | not measured |
| `worker` | 160Mi, 200m CPU | 1Gi | idled at 138 MiB, `ROLE=worker` of the reference app, Bun 1.4.4, 45 s, 2026-11-13 |
| `scheduler` | 160Mi, 50m CPU | 512Mi | idled at 137 MiB, same run; the limit stays 512Mi because ~325 MiB at boot (2026-09-23, when every role built islands) has not been re-measured |
| `replicator` | 256Mi, 100m CPU | 512Mi | not measured |
| `migrate` (Job) | 128Mi, 100m CPU | 512Mi | not measured |

Idle is a floor, not a working set: size a role up from what `container_memory_working_set_bytes`
shows under your own load. Compose sets one `mem_limit: 1g` on every service
(`docker-compose.prod.yml`), the chart's largest per-role limit; lower it per service once measured.

## Why per-role autoscaling

CPU is a lagging proxy for all three serving roles and scales the wrong one at the wrong time.

| Role | Metric | Because |
|---|---|---|
| `web` | requests/second | stateless SSR + RPC; latency degrades with request rate |
| `sync` | connections/pod | a websocket costs memory while idle; RPS says nothing about it |
| `worker` | queue depth | the only signal that predicts a backlog before it is user-visible |

## Image size

| Stage | Contains |
|---|---|
| `manifests` | every workspace `package.json` in the context and nothing else — derived, so a new workspace glob cannot be forgotten |
| `deps` | `bun install --frozen-lockfile` over those manifests, cached across code changes |
| `build` | `bun build --compile` → one self-contained binary |
| `runtime` | `distroless/cc-debian13:nonroot` + the binary. No Bun, no npm, no shell |

`cc` rather than `base`: a Bun single-file executable links against `libstdc++`. **`debian13`, and
the digit is load-bearing** — it must be the same Debian as the build stage (`oven/bun:1.5-slim`,
trixie, `As of 2026-12-23`). The build stage was `oven/bun:1.3-alpine` until 2026-08, so the binary asked for
`ld-musl-x86_64.so.1` on a glibc-only runtime and *every container this image started* died with
`exec /app/x: no such file or directory`. The runtime stage now ends in
`RUN ["/app/x", "--version"]` — exec form, because distroless has no shell — so that class of
failure is a red build rather than a red pod.

`As of 2026-12-30`, linux/amd64, Bun 1.5.0: `/app/x` is 192MB, 161MB of it the Bun runtime
`--compile` bakes in, and the image is 221MB unpacked (`docker export | wc -c`). `docker images` says
336MB for it on Docker's containerd image store, which counts the compressed layers too. On Bun 1.4 the
binary was 92MB.

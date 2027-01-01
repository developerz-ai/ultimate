// The container half of what `x new` writes: the image, what to ignore when building it, the
// production topology, and the one page that explains how a platform runs the release phase.
// Split from scaffold-docs.ts because these four are one subject and that file is another.
//
// Axiom 7 in file form. Nothing here names a cloud: `$PORT`, `0.0.0.0`, `/readyz` and a
// run-to-completion migrate step are conventions every container platform shares — a Heroku
// buildpack, a Render blueprint or a fly.toml would be the primitive that never ships.

import { SECRETS_KEY_FILE } from '@ultimat3/core';
import { PREBUILT_COMMAND } from '../serve-prebuilt-paths';
import type { GeneratedFile, NameSet } from './naming';
import { composeProdFile, PROD_ENV_FILE } from './scaffold-container-compose';
import { helmFiles, RUNTIME_UID } from './scaffold-helm';

const dockerfile = (
  app: NameSet,
): string => `# One image, every role. ROLE selects behaviour at start, so there is exactly one artifact to
# promote — the image that passed staging is the image production runs.
#
#   x build --target docker --tag ${app.kebab}:$(git rev-parse --short HEAD)
#   docker run --rm -e ROLE=migrate -e DATABASE_URL=... ${app.kebab}:...   # release phase
#   docker run -e ROLE=web -e PORT=8080 -p 8080:8080 -e DATABASE_URL=... ${app.kebab}:...
#
# syntax=docker/dockerfile:1

# ---------- manifests: every workspace package.json, and nothing else ----------
# The install below must be keyed on the MANIFESTS, not on the source: copying \`apps\` and
# \`packages\` ahead of \`bun install\` made every edit to a page a full reinstall. The set is derived
# from the context rather than listed, so a workspace glob added later is not a lockfile the frozen
# install refuses. \`bunfig.toml\` survives because its \`[install]\` section is input to the install,
# and so does a \`.tgz\`: a \`file:\` tarball dependency (a vendored or private package) is resolved
# from the file itself, and without it the frozen install cannot find what the lockfile names. A
# \`.patch\` (\`bun patch\`) is named in package.json and read the same way.
# The tag names the series for the reader; the digest is what builds — a tag is a pointer its
# publisher can move. Dependabot's docker ecosystem moves the digest together with the tag.
# The digest is \`oven/bun:1.5.0-alpine\`'s, the patch the framework that wrote this file was
# tested on — the same patch as \`engines.bun\` in package.json.
FROM oven/bun:1.5-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS manifests
WORKDIR /app
COPY . .
RUN find . ! -type d ! -name package.json ! -name bunfig.toml ! -name '*.tgz' ! -name '*.patch' -delete \\
 && find . -type d -empty -delete

# ---------- deps: runtime dependencies only, cached on the lockfile and the manifests ----------
FROM oven/bun:1.5-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS deps
WORKDIR /app
COPY --from=manifests /app ./
COPY bun.lock ./
RUN bun install --frozen-lockfile --production

# ---------- runtime ----------
# No build stage and no second gate: \`x verify\` is the gate and \`x build\` runs the static steps
# before it ever calls \`docker build\`. Re-running typecheck and lint here would need the
# devDependencies the \`--production\` install above deliberately leaves out — which is exactly how
# a build stage came to run \`tsc\` and \`biome\` against a tree that had neither.
#
# Built ON the install stage, so the WHOLE installed tree comes with it — Bun's isolated linker
# links a workspace's dependencies under that workspace's own \`node_modules\`, and copying only the
# root one left \`apps/web\`'s behind — and the source lands on top (the ignore file drops every host
# \`node_modules\`, so the two merge). The layer cache is the same as a COPY from it would be.
FROM deps AS runtime
WORKDIR /app
COPY . .

# ---------- prebuilt: every island chunk and compiled stylesheet, made once, here ----------
# What a web pod otherwise makes on EVERY boot — Babel over every island, Sass over every
# stylesheet: seconds of CPU and a compiler's worth of memory, per replica, per start. It runs in
# the image build because the store is valid only for the Bun and the paths that wrote it; above
# BUILD_ID, so two images differing only by their stamp share this layer; and above
# NODE_ENV=production, because it imports the app with no deployment environment and app.config.ts
# must ask for none — exactly as on a fresh clone. An image without this line still serves, and
# every boot logs X_IMAGE_NOT_PREBUILT naming it.
RUN ${PREBUILT_COMMAND}

# The immutable content hash this image serves. Stamped by CI (\`--build-arg BUILD_ID=$(git rev-parse HEAD)\`);
# without one the server computes the same hash from the manifest at boot. Never \`latest\`.
ARG BUILD_ID=
ENV NODE_ENV=production \\
    ROLE=web \\
    PORT=3000 \\
    BUILD_ID=\${BUILD_ID}

# Documentation only — the platform decides the real port and injects it as PORT. The server binds
# whatever arrives, on 0.0.0.0, because a container bound to localhost is unreachable through its
# own port mapping, its load balancer and every health probe alike.
EXPOSE 3000

# The probe for the roles that SERVE HTTP — \`web\` and \`sync\`. /readyz flips to 503 on SIGTERM
# *before* the socket closes, so a rolling restart drains in-flight work instead of dropping it.
# Every other role opens the scrape listener alone and never binds $PORT, so each one overrides
# this in docker/docker-compose.prod.yml rather than reporting \`unhealthy\` for its whole life.
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 CMD \\
  bun --eval "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# \`.x/\` is where any binding that is still embedded keeps its state — the local storage disk, and
# PGlite if DATABASE_URL is unset. Owned by the runtime user, because /app is not: the alternative
# is a non-root process failing at boot on a directory it is the only one that ever writes.
# Numeric, and the same number docker/helm/values.yaml runs every pod as: ${RUNTIME_UID} is the base
# image's \`bun\` user, and a numeric USER is one a kubelet can check against runAsNonRoot.
RUN mkdir -p /app/.x && chown -R ${RUNTIME_UID}:${RUNTIME_UID} /app/.x

USER ${RUNTIME_UID}:${RUNTIME_UID}
# apps/web/server.ts reads ROLE and PORT and nothing else. \`migrate\` applies the migrations and
# exits; every other role serves until SIGTERM.
#
# CMD, never ENTRYPOINT: a platform's release or one-off command has to REPLACE this line. Some
# platforms replace an image's entrypoint with that command and some hand it over as arguments —
# which this entry reads none of, so "migrate" served ROLE=web forever and applied nothing. The base
# image's own entrypoint runs whatever it is given with \`exec\`, so bun is still PID 1.
CMD ["bun", "apps/web/server.ts"]
`;

/**
 * BuildKit prefers `<dockerfile>.dockerignore` over the context root's, so this sits beside the
 * Dockerfile. Without it `COPY . .` ships `node_modules` and `.x/` — a stale host `node_modules`
 * would shadow the `--production` install the deps stage just made.
 *
 * The `.env` block carries a recursive prefix for a reason measured against a real `docker build`.
 * An ignore pattern is anchored at the context root and crosses no directory on its own, so `.env`
 * plus `.env.*.local` matched NEITHER `.env.production` — the file `docker-compose.prod.yml` below
 * tells the operator to create, in its own `env_file:` — nor `.env.development`, and both landed in
 * an image layer that `cache-to=mode=max` then pushes to a shared cache. Same four lines the
 * framework's own `docker/Dockerfile.dockerignore` carries, and for the same reason.
 *
 * The key file is interpolated from `SECRETS_KEY_FILE` rather than written out, because the
 * constant is what `findMasterKey` reads: a rename would otherwise leave every app this generator
 * has ever produced ignoring a filename nothing writes, which reads as a rule still in force.
 * `scripts/image-contract.ts` holds every ignore file IN THIS TREE to the same line; a generated
 * app's copy is this template's, and `scaffold-container.test.ts` is where it is judged.
 *
 * Tests and the root `docs/` go for a different reason: `COPY . .` sits above the prebuilt step, so
 * an edit to a file no boot reads reran Babel and Sass. No `*.fixture.ts` line: non-test source can
 * reach a fixture, and a missing module at boot is a worse failure than a few kilobytes.
 */
const dockerignore = (): string => `**/.env
**/.env.*
!**/.env.example
# Same shape, different file: an .npmrc carries a registry auth token, so any that exists in a
# build context is somebody's local credential and has no business in a layer.
**/.npmrc
# Same shape, and this one is the key itself: ${SECRETS_KEY_FILE} decrypts the committed
# secrets.enc.json beside it, and findMasterKey falls back to the file whenever
# ULTIMATE_SECRETS_KEY is unset — so a baked copy boots the image on it and the platform's key is
# never exercised.
**/${SECRETS_KEY_FILE}

node_modules
**/node_modules
**/.x
**/dist
**/*.tsbuildinfo
.git
coverage
**/test-results
**/playwright-report
# Tests run in CI, never in a container, and an edit to one would rerun every line below COPY . .
**/*.test.ts
**/*.test.tsx
# Anchored: a package may hold a docs/ it reads at run time. See "What the image leaves out" in README.
docs
`;

const readme = (app: NameSet): string => `# docker

One image, every role. \`ROLE\` selects behaviour at start, so there is one artifact to promote and
nothing to rebuild between staging and production.

| Role | Does | Listens |
|---|---|---|
| \`web\` | HTTP: pages, actions, assets | \`$PORT\` (default 3000) |
| \`sync\` | websockets for live queries | \`$PORT + 1\` |
| \`worker\` | the job queue | — |
| \`scheduler\` | cron tasks; leadership is an expiring lease row in \`x_scheduler_leader\` | — |
| \`replicator\` | the logical replication slot, exactly one per database | — |
| \`migrate\` | applies pending migrations and **exits** | — |

Every serving role answers \`/healthz\` and \`/readyz\`. \`/readyz\` flips to 503 on \`SIGTERM\` before the
socket closes, which is what makes a rolling restart drain instead of drop.

## Build and run

\`\`\`sh
x build --target docker --tag ${app.kebab}:dev
docker run --rm -e ROLE=migrate -e DATABASE_URL=postgres://... ${app.kebab}:dev
docker run -p 3000:3000 -e DATABASE_URL=postgres://... ${app.kebab}:dev
\`\`\`

The image build runs \`x build --target prebuilt\` after \`COPY . .\`: every island chunk and every
compiled stylesheet is made once, there, by the image's own Bun — so a pod builds nothing at boot.
Without that line every boot runs Babel and Sass over the whole app and logs
\`X_IMAGE_NOT_PREBUILT\`, naming it.

### What the image leaves out

\`docker/Dockerfile.dockerignore\` drops \`*.test.ts\`, \`*.test.tsx\` and the root \`docs/\`: no boot
reads them, and an edit to one leaves the prebuilt layer cached. An app that serves a file from
\`docs/\` re-includes it with \`!docs/<path>\`, on a line after \`docs\`.

## One box, every role

\`\`\`sh
docker compose --env-file ${PROD_ENV_FILE} -f docker/docker-compose.prod.yml up -d   # db → migrate → the rest
x deploy --image ${app.kebab}:dev --dry-run --json           # the same plan, printed
\`\`\`

\`web\` and \`sync\` publish a host port, so both sit at \`replicas: 1\`: one host port has exactly one
binder, and a second container dies on \`port is already allocated\`. \`worker\` publishes nothing and
scales freely. To scale the two serving roles on one box, delete their \`ports:\` lines and put your
own proxy on the compose network. To scale them properly, use an orchestrator — see below.

## The other two build targets

\`\`\`sh
x build --target static --out dist/static   # one HTML file per \`render: 'static'\` route
x build --target binary --out dist/app      # a single executable, no Bun install needed
\`\`\`

The binary bundles neither the framework nor the app: it is a launcher. \`@ultimat3/*\` stays
external and loads from the app's own \`node_modules\`, the app's \`package.json\` and
\`tsconfig.json\` are read at run time, and the registries are filled by scanning
\`apps/*/{site,app,api,shared}\` at boot. So it must be **started from the app root**, with the
source tree and an installed \`node_modules\` beside it. The image is the self-contained artifact.

## A PaaS (Heroku, Render, Fly, Railway, Cloud Run, App Runner…)

The framework ships **no** platform primitives — no buildpack, no \`app.json\`, no \`fly.toml\`, no
adapter. It does not need to: every one of these platforms builds a Dockerfile and every one of
them expects the same three things, which this image already does.

| The platform does | The image does |
|---|---|
| injects \`PORT\` and routes traffic to it | \`apps/web/server.ts\` binds exactly \`$PORT\`, refusing a value that is not a port (\`X_PORT_INVALID\`) rather than defaulting past it |
| requires the process to bind \`0.0.0.0\` | it binds every interface; loopback would be unreachable from outside the container |
| polls a health path | \`/readyz\` for "may I have traffic", \`/healthz\` for "am I alive" |
| sends \`SIGTERM\`, then \`SIGKILL\` after a grace period | drains in three phases: stop accepting, finish in-flight, close |

Set \`DATABASE_URL\` and deploy the Dockerfile. That is the whole integration.

### Release-phase migrations — the one way

Run **the same image** with \`ROLE=migrate\` before the new release serves traffic. It applies every
pending migration in \`packages/db/migrations\` under a Postgres advisory lock, records each in the
\`x_migrations\` ledger with its checksum, and exits 0. Concurrent migrators serialise; a checksum
that no longer matches an applied migration stops the release instead of corrupting it.

The command is \`env ROLE=migrate bun apps/web/server.ts\` — \`env\`, because a platform that runs it
without a shell reads a bare \`ROLE=migrate\` as the name of a program.

| Platform | Where the command goes |
|---|---|
| Heroku | \`release.command\` in \`heroku.yml\` |
| Render | \`preDeployCommand\` in \`render.yaml\` — the whole file: \`bunx x docs "deploy to render"\` |
| Fly.io | \`[deploy] release_command\` in \`fly.toml\` |
| Railway | the service's pre-deploy command |
| Kubernetes | the chart's one \`migrate\` Job on the same image (\`docker/helm\`), ordered before every role — never a per-pod \`initContainer\` |
| Compose | the \`migrate\` service; every other role waits on \`service_completed_successfully\` |

There is no \`x db migrate\` in that list on purpose: it is the developer's command and it needs the
toolchain, while the release phase runs the shipped image and nothing else.

### One-off commands

The server is the image's \`CMD\`, so a command given to the container runs in its place, in the same
image and the same environment:

\`\`\`sh
docker run --rm -e DATABASE_URL=postgres://... ${app.kebab}:dev bunx x db backfill --all --write --json
\`\`\`

## Environment

| Key | Meaning | Unset means |
|---|---|---|
| \`ROLE\` | which process this is | \`web\` |
| \`PORT\` | the port the web role binds | 3000 |
| \`DATABASE_URL\` | Postgres | embedded PGlite — never in production |
| \`BUILD_ID\` | the immutable build hash clients are served against | computed from the manifest at boot |
| \`NATS_URL\` | multi-node realtime transport | in-process fanout, single node only |
| \`S3_ENDPOINT\` | object storage | a local directory |

## Kubernetes

\`\`\`sh
x deploy --method helm --image ghcr.io/you/${app.kebab}:1.2.3 --dry-run --json   # the plan
x deploy --method helm --image ghcr.io/you/${app.kebab}:1.2.3                    # run it
\`\`\`

One \`helm upgrade --install\` against \`docker/helm\`, which is scaffolded beside this file for the
same reason \`docker-compose.prod.yml\` is: a deploy method whose topology file only exists in
somebody else's repository is a command that cannot run. \`--image\` sets \`image.repository\` and
\`image.tag\`; everything else is \`docker/helm/values.yaml\`, and it is yours to edit.

| Object | Per | Note |
|---|---|---|
| Deployment + Service | enabled role | one image, \`ROLE\` and the port are the only difference |
| Job | release | \`ROLE=migrate\`, run to completion first: a \`pre-install,pre-upgrade,pre-rollback\` hook, an Argo CD \`Sync\` hook in wave -1, and named by its image so any other applier gets a new Job per image |
| Ingress | release | off by default; routes \`/_x/sync\` to sync and \`/\` to web |
| HorizontalPodAutoscaler | role, opt-in | rps, websocket connections, queue depth — never CPU |
| ServiceMonitor | release | scrapes \`/metrics\` on \`metricsPort\`, every serving role |
| PrometheusRule | release | stalled queue, dead letters, lost leases, dropped frames, 5xx share, target down |

The last two render only where the cluster serves the Prometheus operator's kinds
(\`serviceMonitor.enabled\` and \`alerts.enabled\` are \`auto\`), so \`helm install\` still succeeds on a
cluster without it; \`true\` forces them, \`false\` declines. Each rule's threshold, \`for\` and
severity are values under \`alerts.rules.<alert>\`. Outside Kubernetes, \`x g chart-alerts --print\`
prints the same rules for any Prometheus rule loader. No PodDisruptionBudget: that is cluster
policy rather than this app's topology.
`;

/** The container files for a new app, in the order a reader meets them. */
export function containerFiles(app: NameSet): readonly GeneratedFile[] {
  return [
    { path: 'docker/Dockerfile', contents: dockerfile(app) },
    { path: 'docker/Dockerfile.dockerignore', contents: dockerignore() },
    { path: 'docker/docker-compose.prod.yml', contents: composeProdFile(app) },
    { path: 'docker/README.md', contents: readme(app) },
    // The other deploy method's topology, on the same terms as the compose file above: `x deploy`
    // is one `helm upgrade --install` against this directory, and a chart that shipped in no npm
    // tarball made that command's only failure mode "clone the framework repository".
    ...helmFiles(app),
  ];
}

#!/usr/bin/env bash
# Milestone 11's proof, as one command: a scaffolded app's image on the chart `x new` writes,
# installed and then upgraded by `x deploy --method helm`, while a load pod inside the cluster
# sends mixed GET and POST through the Service. Green means the upgrade dropped ZERO requests,
# AND that a job held across it ran exactly once, finished by the v1 worker the roll retired, and
# that v1 and v2 differ by a real migration the release applied under that load.
#
#   bash docker/deploy-proof/run.sh            # from the repo root; needs docker kind helm kubectl bun jq timeout
#   KEEP_CLUSTER=1 bash docker/deploy-proof/run.sh   # leave the kind cluster up to poke at
#   RETIRE_SECONDS=0 bash docker/deploy-proof/run.sh # the retire off: the held-job check must refuse
#
# The app is built from THIS tree, not from npm: every packages/* is packed into the app's
# vendor/ and pinned by `overrides`, so the image carries the framework the commit under test
# ships — including the drain the proof exists to measure. .github/workflows/ci.yml's
# `deploy-proof` job runs exactly this file.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
KIT="$REPO/docker/deploy-proof"
WORK="${WORK:-$(mktemp -d)}"
CLUSTER="${CLUSTER:-ultimate-proof}"
APP="$WORK/proofapp"
LOAD_SECONDS="${LOAD_SECONDS:-120}"
# Longer than the drain budget (25 s), so only the retire can finish it; long enough that the roll
# reaches its worker while it still holds the job, which the retiring log line below asserts.
HOLD_SECONDS="${HOLD_SECONDS:-90}"
export KUBECONFIG="$WORK/kubeconfig"

refuse() { echo "::error title=deploy proof::$1"; exit 1; }
step() { echo "── $1"; }
# shellcheck source=docker/deploy-proof/scaffold.sh
. "$REPO/docker/deploy-proof/scaffold.sh"
# shellcheck source=docker/deploy-proof/held-job.sh
. "$REPO/docker/deploy-proof/held-job.sh"
# shellcheck source=docker/deploy-proof/held-assert.sh
. "$REPO/docker/deploy-proof/held-assert.sh"

for tool in docker kind helm kubectl bun jq timeout; do
  command -v "$tool" >/dev/null || refuse "$tool is not on PATH. fix: install $tool, then re-run bash docker/deploy-proof/run.sh"
done

cleanup() {
  if [ -n "${HELD_LOG_PID:-}" ]; then kill "$HELD_LOG_PID" 2>/dev/null || true; fi
  if [ -n "${HELD_DRAIN_PID:-}" ]; then kill "$HELD_DRAIN_PID" 2>/dev/null || true; fi
  if [ "${KEEP_CLUSTER:-0}" != 1 ]; then kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

step "x new proofapp, on this tree's packages, plus a held job"
scaffold_proof_app "$REPO" "$WORK"
add_held_job "$APP"
# The retire is app.config.ts's (drain.workerRetireMs); x deploy hands it to the chart.
if [ -n "${RETIRE_SECONDS:-}" ]; then
  sed -i "s/^  jobs: {/  drain: { workerRetireMs: $((RETIRE_SECONDS * 1000)) },\n  jobs: {/" "$APP/app.config.ts"
  grep -q "workerRetireMs: $((RETIRE_SECONDS * 1000))" "$APP/app.config.ts" \
    || refuse "RETIRE_SECONDS=$RETIRE_SECONDS did not reach $APP/app.config.ts. fix: anchor the sed in docker/deploy-proof/run.sh on the scaffold's jobs: line"
fi

# Bounded, so a hang is this step's named failure and not the job's silent 15-minute cancel: an
# embedded-database boot that never became ready spun here at full CPU (PGlite 0.5.10).
db_gen() {
  local gen_status=0
  step "x db gen $1, bounded"
  (cd "$APP" && timeout "${DB_GEN_SECONDS:-180}" bunx x db gen "$1" --json >"$WORK/db-gen-$1.json") || gen_status=$?
  [ "$gen_status" != 124 ] \
    || refuse "x db gen $1 did not finish within ${DB_GEN_SECONDS:-180}s. fix: cd $APP && bunx x db gen $1 --json, then read packages/db/src/pglite.ts's boot (loadPgliteDriver)"
  [ "$gen_status" = 0 ] \
    || refuse "x db gen $1 exited $gen_status: $(jq -c '.findings // .' "$WORK/db-gen-$1.json" 2>/dev/null || cat "$WORK/db-gen-$1.json"). fix: cd $APP && bunx x db gen $1 --json"
}

# `docker build`, not `x build --target docker`: the image's own `x build --target prebuilt` runs
# no gate (packages/cli/src/cmd-build.ts), so neither build here pays the static preflight, and
# the gate over a fresh scaffold is scaffold-smoke's question, not this proof's.
image() {
  docker build -q -f "$APP/docker/Dockerfile" --build-arg BUILD_ID="$1" -t "proofapp:$1" "$APP" >/dev/null \
    || refuse "docker build of proofapp:$1 failed. fix: docker build -f $APP/docker/Dockerfile --build-arg BUILD_ID=$1 $APP"
}

db_gen initial
step "image v1"
image v1
step "v2: one nullable column, so the roll crosses a migration"
add_v2_column "$APP"
db_gen "$V2_MIGRATION"
image v2
# The upgrade ships v2 under an ALL-DIGIT tag, the shape of a CI build number: `--set image.tag=`
# typed it as an int64 and the chart rendered `proofapp:%!s(int64=…)` into every workload.
NUMERIC_TAG=2026100502
docker tag proofapp:v2 "proofapp:$NUMERIC_TAG"

step "kind cluster $CLUSTER, the images, a database and the release's secret"
grep -qx "$CLUSTER" <<< "$(kind get clusters 2>/dev/null)" || kind create cluster --name "$CLUSTER" --wait 120s >/dev/null
for tag in v1 "$NUMERIC_TAG"; do kind load docker-image "proofapp:$tag" --name "$CLUSTER" >/dev/null; done
kubectl apply -f "$KIT/postgres.yaml" >/dev/null
kubectl create secret generic proofapp-secrets \
  --from-literal=DATABASE_URL=postgres://postgres:proof@postgres:5432/proofapp \
  --from-literal=STORAGE_SIGNING_SECRET="$(head -c 32 /dev/urandom | base64 | tr -d '=+/')" \
  --from-literal=ULTIMATE_CURSOR_SECRET="$(head -c 32 /dev/urandom | base64 | tr -d '=+/')" \
  --from-literal=ULTIMATE_STATE_DIR=/tmp/x \
  --from-literal=ULTIMATE_ENV=production \
  --from-literal=TRUSTED_PROXY_HOPS=1 \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl rollout status deploy/postgres --timeout=180s >/dev/null

# The exit status is kept, not discarded: a red `x deploy` still prints its `--json` document, and
# the refusal names both its exit status and its findings rather than a bare rollout status.
deploy() {
  local out="$WORK/deploy-$1.json" exit_status=0 status findings
  (cd "$APP" && bunx x deploy --method helm --image "proofapp:$1" --timeout 5m --json) > "$out" || exit_status=$?
  # A document jq cannot read is its own verdict, named below, never a set -e exit with no message.
  status="$(jq -r '.data.rollout.status // "unknown"' "$out")" || status="unreadable: $(head -c 500 "$out")"
  findings="$(jq -c '.findings // []' "$out")" || findings='[]'
  echo "   x deploy proofapp:$1 exited $exit_status -> $(jq -c '.data.rollout' "$out" || true)"
  [ "$exit_status" = 0 ] && [ "$status" = deployed ] || refuse "x deploy --method helm --image proofapp:$1 exited $exit_status, rollout status '$status', findings $findings. fix: KEEP_CLUSTER=1 bash docker/deploy-proof/run.sh, then kubectl get pods,events"
}

step "first install: the migrate hook must not wait on an object the chart has not made yet"
deploy v1

step "helm upgrade v1 -> v2 under ${LOAD_SECONDS}s of mixed GET/POST, with a job held across it"
kubectl delete pod proof-load --ignore-not-found >/dev/null
kubectl run proof-load --image=proofapp:v1 --image-pull-policy=Never --restart=Never \
  --env=TARGET=http://proofapp-web --env=LOAD_SECONDS="$LOAD_SECONDS" \
  --command -- bun -e "$(cat "$KIT/load.ts")" >/dev/null
kubectl wait --for=condition=Ready pod/proof-load --timeout=120s >/dev/null
sleep 10
# Last before the upgrade, so the roll reaches its worker while it still holds the job.
hold_before_roll
deploy "$NUMERIC_TAG"
[ "$(kubectl get pod proof-load -o jsonpath='{.status.phase}')" = Running ] \
  || refuse "the load ended before the rollout did, so part of the upgrade went unmeasured. fix: LOAD_SECONDS=$((LOAD_SECONDS * 2)) bash docker/deploy-proof/run.sh"
kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/proof-load --timeout="$((LOAD_SECONDS + 120))s" >/dev/null
proof="$(kubectl logs proof-load | sed -n 's/^PROOF //p')"
echo "   $proof"

total="$(jq -r .total <<<"$proof")"
failed="$(jq -r .failed <<<"$proof")"
old="$(jq -r '.builds.v1 // 0' <<<"$proof")"
new="$(jq -r '.builds.v2 // 0' <<<"$proof")"
[ "$old" -gt 0 ] && [ "$new" -gt 0 ] \
  || refuse "the load saw builds v1=$old v2=$new, so it did not span the rollout. fix: LOAD_SECONDS=$((LOAD_SECONDS * 2)) bash docker/deploy-proof/run.sh"
[ "$failed" = 0 ] \
  || refuse "$failed of $total requests failed during helm upgrade: $(jq -c .reasons <<<"$proof"). fix: read the sample bodies above, then the drain in packages/http/src/stages.ts and packages/core/src/lifecycle.ts"
echo "ok: $total requests across a rolling upgrade, 0 failed (v1=$old, v2=$new)"

step "the held job ran once, on v1, through the retire; v2 claims after a migration it applied"
assert_held_job
assert_v2_after
assert_retired
echo "ok: one attempt held across the roll by a retiring v1 worker; v2 claimed after migration $V2_MIGRATION"

#!/usr/bin/env bash
# The path on wiki/Deploy-To-Render.md, walked without an account: the page's own `render.yaml`, a
# fresh scaffold on this tree's packages, and containers in the host's place. What Render does is
# done here as its docs say it does — build the Dockerfile from the COMMITTED files, run each
# service's pre-deploy command, start it at its plan's size with PORT injected, wait for the health
# path — and then what the owner does: the first account, `x deploy verify`, a key, and an MCP client.
#
#   bash docker/deploy-proof/render.sh       # needs docker bun jq curl git
#   KEEP_STACK=1 bash docker/deploy-proof/render.sh   # leave the containers up to inspect
#   WORK=<dir>                               # start from compose.sh's scaffold there, and its image layers
#
# Each run has a directory, containers, a network and images of its own, and takes away those alone,
# so two at once do not meet. Red, the directory stays: its logs are what a `fix:` reads.
#
# Not proven by it: anything only an account answers. The page lists those.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
RUN="ultimate-render-$$"
PORT=10000
EMAIL=owner@example.com

refuse() { echo "::error title=render proof::$1"; exit 1; }
step() { echo "── $1"; }
# shellcheck source=docker/deploy-proof/scaffold.sh
. "$REPO/docker/deploy-proof/scaffold.sh"

for tool in docker bun jq curl git; do
  command -v "$tool" >/dev/null || refuse "$tool is not on PATH. fix: install $tool, then re-run bash docker/deploy-proof/render.sh"
done

SHARED="${WORK:-}"
[ -z "$SHARED" ] || { mkdir -p "$SHARED" && SHARED="$(cd "$SHARED" && pwd)"; }
WORK="$(mktemp -d "${SHARED:-${TMPDIR:-/tmp}}/render-proof.XXXXXX")"
WORK="$(cd "$WORK" && pwd)"
APP="$WORK/proofapp"
CHECKOUT="$WORK/checkout"
PLAN="$WORK/plan.json"

GREEN=0
cleanup() {
  for name in web worker db; do docker logs "$RUN-$name" >"$WORK/$name.log" 2>&1 || true; done
  [ "${KEEP_STACK:-0}" = 1 ] && return
  docker rm -fv "$RUN-web" "$RUN-worker" "$RUN-db" "$RUN-release-web" "$RUN-release-worker" >/dev/null 2>&1 || true
  docker network rm "$RUN" >/dev/null 2>&1 || true
  docker rmi "$RUN:web" "$RUN:worker" >/dev/null 2>&1 || true
  [ "$GREEN" = 0 ] || rm -rf "$WORK"
}
trap cleanup EXIT

if [ -n "$SHARED" ] && [ -f "$SHARED/proofapp/app.config.ts" ]; then
  step "a copy of the scaffold in $SHARED"
  cp -a "$SHARED/proofapp" "$APP"
else
  step "x new proofapp, on this tree's packages"
  scaffold_proof_app "$REPO" "$WORK"
fi

step "bun run setup, a sign-in page, the first-user seed, one action offered to agents, render.yaml"
cd "$APP"
bun run setup >"$WORK/setup.log" 2>&1 || refuse "bun run setup failed: $(tail -3 "$WORK/setup.log"). fix: cd $APP && bun run setup"
bunx x g sign-in --password --json >"$WORK/sign-in.json" || refuse "x g sign-in failed: $(jq -c .findings "$WORK/sign-in.json")"
# The seed wiki/Auth.md#create-the-first-user gives, with its `declare` line as the import it names.
bun -e '
  const [page, app] = process.argv.slice(1);
  const auth = await Bun.file(page).text();
  const seed = /```ts\n(\/\/ packages\/db\/seeds\/first-user\.ts[\s\S]*?)```/.exec(auth)?.[1] ?? "";
  const source = seed
    .replace(/^\/\/ In the app: (import .*)$/m, "$1")
    .replace(/^declare const env.*\n/m, "");
  if (!source.includes("defineSeed") || source.includes("declare const")) process.exit(1);
  await Bun.write(`${app}/packages/db/seeds/first-user.ts`, source);
  const config = await Bun.file(`${app}/app.config.ts`).text();
  const keys = ["FIRST_USER_EMAIL", "FIRST_USER_PASSWORD"]
    .map((key) => `  ${key}: { type: "string", required: false, description: "For one seed run." },\n`);
  await Bun.write(`${app}/app.config.ts`, config.replace("export const envSchema = {\n", (at) => at + keys.join("")));
  const action = `${app}/apps/web/app/post/actions/create-post.ts`;
  const text = await Bun.file(action).text();
  const exposed = text.replace("  policy: canPostCreate,\n", (at) => `${at}  mcp: { expose: true, description: "Create a post." },\n`);
  if (exposed === text) process.exit(1);
  await Bun.write(action, exposed);
' "$REPO/wiki/Auth.md" "$APP" || refuse "the first-user seed of wiki/Auth.md or the scaffold's create-post action changed shape. fix: match the two patterns in docker/deploy-proof/render.sh to them"
bun -e '
  const { blueprintOf } = await import(`${process.argv[1]}/scripts/lib/render-blueprint.ts`);
  const text = blueprintOf(await Bun.file(`${process.argv[1]}/wiki/Deploy-To-Render.md`).text());
  await Bun.write("render.yaml", text.replaceAll("myapp", "proofapp"));
' "$REPO"
[ -s render.yaml ] || refuse "wiki/Deploy-To-Render.md has no yaml block under its render.yaml heading. fix: see blueprintOf in scripts/lib/render-blueprint.ts"
bunx x env example >/dev/null
bunx x manifest >/dev/null
git add -A
git -c user.name=proof -c user.email=proof@example.com commit -qm "deploy to render"

# Render builds what was pushed, never the working tree: a file `bun run setup` wrote and nobody
# committed is absent here as it would be there. World-readable, as a host's own clone is.
(umask 022 && git clone -q "$APP" "$CHECKOUT")
cd "$CHECKOUT"

step "read render.yaml as the host does"
bun -e '
  const { renderPlan } = await import(`${process.argv[1]}/scripts/lib/render-blueprint.ts`);
  const plan = renderPlan(await Bun.file("render.yaml").text(), {
    databaseUrl: "postgresql://proofapp_user:pw@render-db/proofapp_db",
    externalUrl: "https://proofapp.onrender.com",
    generate: () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
  });
  await Bun.write(process.argv[2], JSON.stringify(plan));
  for (const { type, env } of plan.services) {
    await Bun.write(`${process.argv[2]}.${type}.env`, Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(""));
  }
' "$REPO" "$PLAN"
[ "$(jq '.unread | length' "$PLAN")" = 0 ] || refuse "render.yaml has what this proof does not check: $(jq -c .unread "$PLAN"). fix: read it in scripts/lib/render-blueprint.ts"
of() { jq -r --arg type "$1" ".services[] | select(.type == \$type) | $2" "$PLAN"; }

# Each service by its own two lines of the file. The second build is the first one's layers.
for role in web worker; do
  step "build $(of "$role" .dockerfile) from the commit, for $role"
  docker build -q -f "$(of "$role" .dockerfile)" -t "$RUN:$role" "$(of "$role" .context)" >/dev/null \
    || refuse "docker build failed on a clean checkout. fix: cd $CHECKOUT && docker build -f $(of "$role" .dockerfile) $(of "$role" .context)"
done

step "Postgres $(jq -r .postgresMajor "$PLAN"), with a database owner who is no superuser"
docker network create "$RUN" >/dev/null
docker run -d --name "$RUN-db" --network "$RUN" --network-alias render-db -e POSTGRES_PASSWORD=admin "postgres:$(jq -r .postgresMajor "$PLAN")-alpine" >/dev/null
for _ in $(seq 1 60); do
  docker exec "$RUN-db" pg_isready -q -h 127.0.0.1 -U postgres && break
  sleep 1
done
docker exec "$RUN-db" psql -q -U postgres -c "create role proofapp_user login password 'pw'" -c 'create database proofapp_db owner proofapp_user' >/dev/null \
  || refuse "the database never accepted a statement. fix: cat $WORK/db.log"

# Both readings of "run this command in the image": the image's start command replaced, and its
# entrypoint kept with the command handed over. Render has done each. Side by side, because every
# service of the file rolls by itself and both take the migration lock.
step "the pre-deploy command of both services, at once"
read -ra WEB_RELEASE <<<"$(of web '.preDeploy | join(" ")')"
read -ra WORKER_RELEASE <<<"$(of worker '.preDeploy | join(" ")')"
timeout 90 docker run --rm --name "$RUN-release-web" --network "$RUN" --env-file "$PLAN.web.env" --entrypoint "${WEB_RELEASE[0]}" "$RUN:web" "${WEB_RELEASE[@]:1}" >"$WORK/migrate-web.log" 2>&1 &
REPLACED=$!
timeout 90 docker run --rm --name "$RUN-release-worker" --network "$RUN" --env-file "$PLAN.worker.env" "$RUN:worker" "${WORKER_RELEASE[@]}" >"$WORK/migrate-worker.log" 2>&1 \
  || refuse "the pre-deploy command did not exit 0 behind the image's own entrypoint: $(tail -2 "$WORK/migrate-worker.log"). fix: the last line of docker/Dockerfile is CMD, never ENTRYPOINT"
wait "$REPLACED" || refuse "the pre-deploy command failed in place of the entrypoint: $(tail -2 "$WORK/migrate-web.log")"
APPLIED="$(cat "$WORK"/migrate-*.log | grep -h '"ultimate migrate applied"' | jq -s 'map(.applied) | add')"
[ "$APPLIED" = 1 ] || refuse "two pre-deploys applied $APPLIED migrations between them, and the commit holds 1. fix: cat $WORK/migrate-*.log"

serve() {
  docker run -d --name "$RUN-$1" --network "$RUN" --cpus "$(of "$1" .cpus)" --memory "$(of "$1" .memory)" \
    --env-file "$PLAN.$1.env" "${@:2}" "$RUN:$1" >/dev/null
}
step "web and worker, each at its plan's size"
serve web -e "PORT=$PORT" -p "127.0.0.1:0:$PORT"
serve worker
ORIGIN="http://$(docker port "$RUN-web" "$PORT/tcp" | sed -n 1p)"
CODE=000
for _ in $(seq 1 60); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' "$ORIGIN$(of web .health)" || true)"
  [ "$CODE" = 200 ] && break
  sleep 1
done
[ "$CODE" = 200 ] || refuse "GET $(of web .health) answered $CODE after 60 s: $(docker logs "$RUN-web" 2>&1 | tail -2). fix: cat $WORK/web.log"
CODE="$(curl -s -o /dev/null -w '%{http_code}' "$ORIGIN/")"
[ "$CODE" = 200 ] || refuse "GET / answered $CODE from a healthy web service. fix: cat $WORK/web.log"

# Two visitors through the chain the host appends, and one of them making up an address of their own.
step "each visitor has their own allowance behind $(of web .env.TRUSTED_PROXY_HOPS) proxies"
left() {
  curl -s -o /dev/null -D - -X POST "$ORIGIN/mcp" -H 'content-type: application/json' -d '{}' \
    -H "x-forwarded-for: $1, 172.71.0.9, 10.20.0.1" | tr -d '\r' | sed -n 's/^ratelimit-remaining: //Ip'
}
FIRST="$(left 203.0.113.7)"
FORGED="$(left '192.0.2.1, 203.0.113.7')"
OTHER="$(left 198.51.100.4)"
[ "$FORGED" -lt "$FIRST" ] || refuse "a made-up x-forwarded-for bought a fresh allowance ($FIRST, then $FORGED). fix: lower TRUSTED_PROXY_HOPS in wiki/Deploy-To-Render.md"
[ "$OTHER" = "$FIRST" ] || refuse "two visitors share one allowance ($FIRST, then $OTHER for the other). fix: raise TRUSTED_PROXY_HOPS in wiki/Deploy-To-Render.md"

# From here on, the owner's half: each command as the pages give it, in the web service's shell.
step "the first account"
docker exec -e FIRST_USER_EMAIL="$EMAIL" -e FIRST_USER_PASSWORD='a long password' "$RUN-web" bunx x db seed first-user >"$WORK/seed.log" 2>&1 \
  || refuse "the first-user seed failed in the image: $(tail -3 "$WORK/seed.log")"

step "x deploy verify, from inside the service"
docker exec "$RUN-web" bunx x deploy verify --url "http://127.0.0.1:$PORT" --window 5s --interval 1s --timeout 60s --json >"$WORK/verify.json" \
  || refuse "x deploy verify is red on a healthy deploy: $(jq -c .findings "$WORK/verify.json"). fix: cat $WORK/worker.log"
[ "$(jq .data.queues.graded "$WORK/verify.json")" = true ] || refuse "x deploy verify graded no queue, though DATABASE_URL is set in the service"

step "a key for the owner's agent, and an MCP client holding it"
KEY="$(docker exec "$RUN-web" bunx x token create --name 'My assistant' --user "$EMAIL" --scopes post:write --json | jq -r .data.token)"
rpc() {
  curl -s "$ORIGIN/mcp" -H "Authorization: Bearer $1" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":$3}"
}
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$ORIGIN/mcp" -H 'content-type: application/json' -d '{}')"
[ "$CODE" = 401 ] || refuse "POST /mcp with no key answered $CODE, not 401. fix: see apps/web/mcp.ts in the scaffold"
TOOLS="$(rpc "$KEY" tools/list '{}' | jq -r '[.result.tools[].name] | sort | join(",")')"
[ "$TOOLS" = createPost,health ] || refuse "tools/list answered '$TOOLS' to the owner's key, not createPost,health"
MADE="$(rpc "$KEY" tools/call '{"name":"createPost","arguments":{"title":"From an agent","price":{"minor":500,"currency":"USD"}}}')"
[ "$(jq -r .result.structuredContent.title <<<"$MADE")" = 'From an agent' ] \
  || refuse "the owner's key could not use the app's own action: $(jq -c '.result.content // .error' <<<"$MADE"). fix: see grantsOf in packages/cli/src/templates/scaffold-mcp-endpoint.ts"

step "SIGTERM drains both inside maxShutdownDelaySeconds"
for role in web worker; do
  docker stop -t "$(of "$role" .shutdownSeconds)" "$RUN-$role" >/dev/null
  CODE="$(docker inspect -f '{{.State.ExitCode}}' "$RUN-$role")"
  [ "$CODE" = 0 ] || refuse "$role exited $CODE on SIGTERM: the signal never reached the server, or the drain outran $(of "$role" .shutdownSeconds) s. fix: cat $WORK/$role.log"
done

GREEN=1
echo "ok: the page's render.yaml built, migrated and served a fresh scaffold at its plan's size; x deploy verify is green, and a client holding the owner's key used the app's own action over MCP"

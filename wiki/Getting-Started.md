# Getting started

```bash
bunx create-ultimate myapp && cd myapp && bun run setup && bun run dev
```

Then open <http://localhost:3000>. You need Bun **>= 1.5.0** and git, nothing else: no Docker, no service, no `.env` to fill in. `.env.development` ships committed non-secret defaults, and an empty `DATABASE_URL` means embedded PGlite → [Installation](Installation) · [Bare VM](Bare-VM).

| Step | Empty Bun cache |
|---|---|
| `bunx create-ultimate myapp` | 4.7 s |
| `bun run setup` | 16.1 s |
| `bun run dev`, to the first page | 3.5 s |
| **a running app** | **24.3 s** |

One run on an 8-core laptop with little else running, `As of 2026-12-24`; three runs while that machine was fully loaded took 63 to 80 s. Medians from a CI runner, and the script that takes them: [Compared](Compared#measured-and-how-to-reproduce-it).

Building a blog or an API rather than a dashboard? Add `--shape blog` or `--shape api` to the
first command: [Shapes](Shapes) says what each writes and leaves out.

**Ran it before? `bunx create-ultimate@latest myapp`.** Without `@latest`, `bunx` can answer from its own cache and scaffold the release you ran last time (measured `As of 2026-12-24`: 33.1.3, with 33.2.0 on npm).

**Four commands, and `bun run setup` is one of them.** It is the scaffold's own script, seven steps —
`bun install`, `x merge-driver install`, an `.env.development.local` touch, `x db gen "initial"` when
`packages/db/migrations` holds no `.sql`, `x db migrate`, `x db seed`, `x manifest` — idempotent, so
re-running it after a pull is safe. Skip it and `bun run dev` stops and names it: `x new`
writes files and installs nothing.

**PowerShell and cmd run the same commands.** `bun run setup` runs the app's `bin/setup.ts` —
TypeScript that Bun executes, no bash and no WSL — and `bun run dev` and `bun run verify` are
`x dev` and `x verify`. Windows PowerShell 5.1 has no `&&`: type the commands one per line there
(PowerShell 7 and cmd take the line as written).

**`x` is the app's own CLI, on no `PATH`:** inside the app, spell it `bunx x <command>`.

`bun run dev` is ready when it prints:

```text
  roles web, sync, worker, scheduler
  panels routes, timeline, live, jobs, db, mail, cache, policy, manifest, services, boundaries
  manifest /path/to/myapp/x.manifest.json
  introspect http://localhost:3000/_x
  mcp POST /mcp
  mcp POST /admin/mcp
✓ dev ready on http://localhost:3000 — /_x mounted (11 panels), db=embedded events=embedded storage=embedded mail=embedded cdn=none live=in-process
```

Leave it running, and open a second terminal in `myapp` for the rest of this page. Port 3000 taken? It stops on `X_PORT_IN_USE`, which names the process holding the port and prints the `--port` to use instead.

## What you get before writing a line

Read off a fresh scaffold, `As of 2026-12-24`.

| Open | What it is |
|---|---|
| `/` | the landing page, `apps/web/site/page.tsx`: `render: 'static'`, `hydrate: 'never'`, `budget: { js: '0kb' }`, real meta + JSON-LD |
| `/posts` | the example feature, `apps/web/app/post/`: an entity, a policy, two actions, a query, a job, a form |
| `/dashboard` | `apps/web/app/dashboard/page.tsx`: `render: 'stream'`, `budget: { js: '60kb' }` for its one island, behind `policy: { permission: 'dashboard:read' }` |
| `/admin` | the generated admin: list, detail and edit per entity, the audit log, the jobs dashboard |
| `/_x` | the dev panel: routes, timeline, live, jobs, db, mail, cache, policy, manifest, services, boundaries |

No sign-in page yet, so `x dev` answers a request with no session as a development viewer holding the `admin` role, and logs the cookie that makes you a `member` instead. Never outside development.

| Service | In dev | Detail |
|---|---|---|
| Postgres | embedded | PGlite in-process, in `.x/pgdata`; `bun run setup` migrates and seeds it |
| Events | embedded | the same seam NATS fills in prod |
| Object storage | embedded | `./.x/storage`, the S3 API surface via `Bun.s3` |
| Mail | captured | the `/_x` inbox; nothing is sent |
| Redis | not started | the scaffold's `cache.tiers` is `['request-memo', 'lru']`; adding `'redis'` is what builds the shared rung |

`x dev` runs **four roles in one process**, isolated as they are in production: separate ALS contexts, a real Postgres queue, a real SIGTERM drain on `bunx x stop` and on every restart. Only the drivers differ. The embedded database has no replication stream, so live queries follow this process's own writes (`live=in-process`). `replicator` is the fifth role and is **opt-in**, against a real Postgres: `bunx x dev --role web,sync,worker,scheduler,replicator`.

## 1. Write your first action

Copy a post. Generate it, never hand-write it:

```bash
bunx x g action duplicate-post --feature post
```

```text
  + apps/web/app/post/actions/duplicate-post.ts
  + apps/web/app/post/actions/duplicate-post.test.ts
  + apps/web/app/post/actions/duplicate-post.contract.test.ts
  + apps/web/api/index.ts
  + apps/web/exercise.ts
  + x.manifest.json
  + openapi.json
✓ wrote 7 file(s) for action duplicate-post
```

It is already registered (`apps/web/api/index.ts`), validated and guarded by the feature's policy. What it does is yours: the generated handler throws `X_NOT_IMPLEMENTED` until you write it. Three files.

The work:

```diff
--- a/apps/web/app/post/actions/duplicate-post.ts
+++ b/apps/web/app/post/actions/duplicate-post.ts
@@
-import { NotImplementedError } from '@ultimat3/core';
@@
     if (row === undefined) throw new PostNotFoundError({ id: input.id });
-    throw new NotImplementedError({
-      cause: 'duplicatePost has no body: x g declared it, its work is yours',
-      fix: 'edit apps/web/app/post/actions/duplicate-post.ts — replace this throw with the work, then its test',
-    });
+    return repo.insert({ orgId: row.orgId, title: row.title, price: row.price });
```

Its test, in place of the one that expects the refusal:

```diff
--- a/apps/web/app/post/actions/duplicate-post.test.ts
+++ b/apps/web/app/post/actions/duplicate-post.test.ts
@@
-// Loud until it is written: a 501 naming the file to edit. With the work, replace this test and
-// delete the `off` line of its entry in apps/web/exercise.ts.
-unitTest('its row is read once, and the work nobody wrote is refused', async ({ statements }) => {
+unitTest('the copy is a new row with the same title', async () => {
   const draft = { orgId, title: 'kept', price: { minor: 0, currency: 'USD' } };
   const row = await runWithContext(ctxOf({ actor: writer }), () => repo.insert(draft));
-  const call = { id: row.id, orgId };
-  const before = statements.count();
-  const refused = await target.as(writer, call).catch((error: unknown) => error);
-  expect(refused).toBeUltimateError('X_NOT_IMPLEMENTED');
-  // Its own lookup and nothing else, on this driver as on Postgres: a read added per row is red.
-  expect(statements.count() - before).toBe(1);
+  const copy = await target.as(writer, { id: row.id, orgId });
+  expect(copy.title).toBe('kept');
+  expect(copy.id).not.toBe(row.id);
 });
```

And its entry in the exercise file: it has a body now, so the gate may run it on generated rows.

```diff
--- a/apps/web/exercise.ts
+++ b/apps/web/exercise.ts
@@
-    off: 'no body yet: delete this line when you replace its NotImplementedError',
```

```bash
bun test ./apps/web/app/post/actions/
```

That one declaration is six artifacts: the HTTP route, the OpenAPI operation, the typed client function, the job handle, the MCP tool, the test scaffold. See [Actions](Actions).

## 2. Call it

The server you left running has registered it already: on each of these saves its terminal printed `restarting: …`, then `✓ dev ready` again. The seed writes the same ids into every new app, so this line works as pasted:

```bash
curl -s http://localhost:3000/api/posts/duplicate \
  -H 'content-type: application/json' -H 'sec-fetch-site: same-origin' \
  -d '{"id":"ec54dc5e-e74d-533a-81ea-193ed6fd7558","orgId":"9c7ca12f-7aa0-57c4-a1cf-79b3afc8d1dd"}'
```

```json
{"id":"…","title":"Hello Myapp"}
```

That is the new row, and `/posts` lists it. The `sec-fetch-site` header is what a browser sends by itself; without it, a write is `X_CSRF_BLOCKED`.

From a component, never `fetch`: `apps/web/shared/browser-client.ts` already holds the typed client, derived from the actions' types with no codegen step, so the call is `browserClient.duplicatePost({ id, orgId })`. Misspell `id` there and `bun run typecheck` fails. Rename it in the action and every caller fails: one rename, N errors, all real work.

## 3. Give it to an agent

An action is no MCP tool until you describe it. Describe it, and expect it in the contract test:

```diff
--- a/apps/web/app/post/actions/duplicate-post.ts
+++ b/apps/web/app/post/actions/duplicate-post.ts
@@
-  // No `mcp`: a tool's description is what an agent reads to decide to call it, and a placeholder
-  // there is worse than no tool. Write one, then `mcp: { expose: true, description: '…' }`.
+  mcp: { expose: true, description: 'Copy one post in your organisation.' },
```

```diff
--- a/apps/web/app/post/actions/duplicate-post.contract.test.ts
+++ b/apps/web/app/post/actions/duplicate-post.contract.test.ts
@@
-// No MCP tool until it is described: a placeholder description misleads the agent reading it.
-contractTest('duplicatePost projects one operation and no tool', () => {
+contractTest('duplicatePost projects one operation and one tool', () => {
@@
-  expect(target.mcp?.expose ?? false).toBe(false);
+  expect(target.mcp?.expose).toBe(true);
```

`x dev` serves the app's exposed actions at `POST /mcp`, and has restarted on this save too. In development `dev-agent.<role>` is a bearer token for that role, from this machine only:

```bash
curl -s http://localhost:3000/mcp \
  -H 'content-type: application/json' -H 'authorization: Bearer dev-agent.member' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"duplicatePost","arguments":{"id":"ec54dc5e-e74d-533a-81ea-193ed6fd7558","orgId":"9c7ca12f-7aa0-57c4-a1cf-79b3afc8d1dd"}}}'
```

```json
{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"X_FORBIDDEN: policy denied this actor\n  cause: duplicatePost denied: actor lacks post:write\n  fix:   …"}],"isError":true}}
```

The same policy, unwrapped: a `member` is refused with the code HTTP answers, and `dev-agent.admin` gets the copy.

**The dev tools are a second server**, for the agent that writes the app: 24 tools (routes, schema, policies, logs, tests, read-only SQL), none of them your actions. The scaffold's `.mcp.json` already points a client at it over `stdio`; `bunx x mcp tools` lists them, and `bunx x mcp serve --transport http --port 9229` serves them over HTTP and prints the bearer token.

Introspection an agent should use instead of grepping:

| Want | Command | MCP tool |
|---|---|---|
| every action + schemas | `bunx x actions list --json` | `actions.describe` (no arguments — every action and query) |
| one action in detail | `bunx x actions show duplicatePost --json` | `actions.describe`, then pick the entry |
| is this protected | `bunx x policy explain duplicatePost --json` | none — `policies.list` returns the catalog, not the per-declaration matrix |
| what an edit reaches | `bunx x impact apps/web/app/post/repo.ts --json` | `graph.query` |
| the whole app as data | `bunx x manifest --json` | `manifest.read` |
| what an `X_*` code means | `bunx x errors explain X_FORBIDDEN` | `errors.explain` |
| how the framework does X — **ask this first**, before stating a limit | `bunx x docs "send email"` (offline: the installed packages and this wiki) | `docs.search` |

## 4. `bun run verify`

`x.manifest.json` is the committed map of the app, and the gate holds it to the code. Describing the tool changed the action, so write it again:

```bash
bunx x manifest
```

```text
✓ manifest written to x.manifest.json (25 routes, 4 actions)
```

Then the gate:

```bash
bun run verify
```

```text
✓ 20 of 21 steps passed in …ms — 1 skipped: roadmap
```

One command. Green means shippable. It is `x verify`: 21 steps, in this order: typecheck, lint, boundaries, filesize, package-shape, errors, unit, contract, live, job, exercise, e2e, eval, drift, contract-diff, budgets, seo, i18n, policy, manifest, roadmap. An app runs 20 of them: `roadmap` is this repository's own.

With a browser installed, a fresh scaffold is green on its first run: 84 s on the laptop above, and the `scaffold-smoke` job in this repository's `ci.yml` holds it there on every change that is not prose only.

| The gate, unlike the app, looks for | Without it |
|---|---|
| Chrome or Chromium | the `e2e` step is red: `X_VERIFY_E2E_BROWSER_MISSING`, whose `fix:` is [the one command for your platform](Installation#the-browser-the-gate-drives) |
| Docker | nothing is red: `live` runs on the embedded database and warns. With it, the gate starts the scaffold's test services and leaves them running; `bunx x clean --services` stops them |

A red step names its fix:

```text
X_DB_DRIFT: schema differs from migrations
  cause: table "posts" has column "publish_at" not present in any migration
  fix:   bunx x db gen "add publish_at"   # declare publish_at on its entity first, or this writes nothing; no entity should hold it: restore the edited migration, then bunx x db reset
```

`bunx x verify --json` emits the same content machine-readably. CI runs the same gate, cut into parts — a check that lives only in CI is a check you cannot run.

## Where next

| Page | Read it for |
|---|---|
| [Tutorial 2 — your first feature](Tutorial-02-First-Feature) | a whole feature: entity, migration, policy, action, query, page |
| [Installation](Installation) | prerequisites, `x new` flags, typed env, MCP client setup |
| [Project layout](Project-Layout) | the generated tree, surfaces, the `site/` → `app/` boundary |
| [The eight primitives](The-Eight-Primitives) | the whole conceptual surface, in eight lines |
| [Actions](Actions) | every field, all six projections, introspection |
| [Entities and migrations](Entities-And-Migrations) | schema, drift, branch DBs |
| [Policies and authz](Policies-And-Authz) | one authz system, tenancy, denials |
| [Queries and live queries](Queries-And-Live-Queries) | reads, `live: true` |
| [Jobs and workflows](Jobs-And-Workflows) | durable steps, idempotency |
| [Routes and render modes](Routes-And-Render-Modes) | `static` / `isr` / `ssr` / `stream` |
| [Testing](Testing) | six test types, DB-clone parallelism |
| [CLI reference](CLI-Reference) | every command, every `--json` |
| [Error codes](Error-Codes) | code → cause → fix |
| [Troubleshooting](Troubleshooting) | first-run failures |
| [Stability](Stability) · [Upgrading](Upgrading) | what semver covers, which major gets fixes, how `x upgrade` moves an app |
| [Known gaps](Known-Gaps) | what is broken and known |

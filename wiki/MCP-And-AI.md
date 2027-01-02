# MCP and AI

The differentiator. Not a chat widget, not an "AI SDK integration" — the framework is built so an agent can read it, drive it, and verify its own work, and so the apps it generates have the same property.

`As of 2026-08`. Stable API — semver from here ([Upgrading](Upgrading)). The MCP registry, wire protocol, dev-tool catalog, read-only SQL guard, and action projection are built, and so are the four that used to be contracted: `llm()` is an action factory ([`packages/ai/src/llm.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/ai/src/llm.ts)), prompts are versioned, `postgresVectorStore()` fuses pgvector cosine with Postgres FTS via RRF, and evals gate on a committed baseline inside `x verify`'s `eval` step.

## The agent kit

An app carries the skills and subagents that make an agent useful in it: `.claude/skills/{feature,planx,verify,upgrade,design-research}` and `.claude/agents/{shape,data,server,web,audit}`. They are generated from framework source and name this server's tools (`graph.query`, `tests.run`, `verify.narrow`, `db.explain`, `requests.statements`, `ui.research`), so an agent calls the MCP tool instead of grepping. `bunx x kit` rewrites them, `x upgrade` refreshes them, and `x verify` fails an edited one with `X_KIT_DRIFT`. The table of every entry: [Agents](Agents#the-agent-kit-skills-and-agents-every-app-gets).

## Built-in MCP dev server

`x mcp serve` is the dev-tool server, over stdio or HTTP; `x dev` does not start it. Point any MCP client at it and the agent stops guessing. A new app's `.mcp.json` already names it — [Client config](#client-config).

The whole catalog, spelled exactly as each tool must be called; `bunx x mcp tools --json` reads it off the server rather than a count here. No aliases; renaming one is a major.

| Tool | Introspects / does | Replaces the agent's usual guess |
|---|---|---|
| `routes.list` | the `x routes --json` table: pages (render mode, hydrate, offline, budget), then every action, query and `runtime.ts` route | grepping a router directory |
| `schema.describe` | entities with columns, types and invariants; `{ entity }` (a name or a table) narrows to one, an unknown name answers the names there are (`As of 31.22`) | reading migration files in order |
| `policies.list` | every `policy`: permission, subject, where it is enforced | "is this endpoint protected?" |
| `actions.describe` | every action **and query**: input/output schema, policy, cache tags, MCP exposure | reading `api/` by hand |
| `jobs.inspect` | job definitions, retry policy and steps; omit `name` for all | reading `jobs.ts` and guessing the retry |
| `queue.depth` | pending, running and failed counts per queue | tailing a worker to see if it keeps up |
| `manifest.read` | the whole `x.manifest.json`, as text | ten separate reads |
| `errors.explain` | `X_*` code → cause, exact fix command, docs URL | web search |
| `docs.search` | `x docs` as a tool: the installed framework docs (packages and wiki) ranked for a task-phrased question, a topic or a symbol; an `X_*` code is redirected to `errors.explain`. Offline (`As of 31.22`). A wiki page over 24,000 characters is its opening and the topic of each section (`truncated`, `sections`); what a longer opening has left stands first among them, `wiki.<Page>#opening-2` and on, and a section is always whole (`As of 33.4`) | a web search for the wrong version |
| `verify.narrow` | `{ file }` → the `x verify --changed` plan for that one file: its rule, the steps it selects and the narrowest commands (its tests first). Runs nothing (`As of 31.22`) | the whole gate after a one-line edit |
| `graph.query` | `{ node }` (a file path, a primitive name or a node id) → every route, action, query, job, MCP tool, published operation, test and budget a change to it reaches, each with the provenance of the edges that reached it — `x impact`'s answer. `{ from, to }` → the chain of edges linking two nodes — `x graph --from --to`'s. An unknown name is `X_GRAPH_NODE_UNKNOWN` naming the nearest three; any other combination of arguments is an `isError` naming the two shapes. Rebuilt per call, so it answers for the code as it is now | grepping importers before an edit, and missing the route that reads it through a query |
| `db.query` | **read-only** SQL, 100-row default and 1000-row maximum, `EXPLAIN` on request | inventing a query and hoping |
| `db.explain` | the plan of ONE `SELECT`/`WITH … SELECT`, `EXPLAIN (FORMAT JSON)`; `analyze: true` executes it inside `db.query`'s SELECT-only role and read-only transaction, under its timeout. Writes, a second statement and data-modifying CTEs are `X_MCP_QUERY_REJECTED`; a production database is refused (`As of 31.22`) | guessing why a query is slow |
| `db.migrate` | apply pending migrations **in a branch DB only** | mutating the dev database |
| `tests.run` | run the suite or a substring filter, structured results | parsing terminal output |
| `verify.run` | the whole gate; `fix: true` applies safe autofixes | guessing whether the work is shippable |
| `logs.tail` | last N structured log lines, filterable by runtime role | scrollback archaeology |
| `requests.statements` | the running `x dev`'s statement ledger: per recent request the SQL count, repeated statements and N+1 verdicts (`X_N_PLUS_ONE_QUERY`/`WRITE`, with the fix); `requestId` for one. Needs `x dev` running (`As of 31.22`) | counting queries in a log |
| `ui.shot` | photograph one route at a named viewport (`phone`/`tablet`/`desktop`, or `width`+`height`) in `light` or `dark` (`theme`: `prefers-color-scheme` is emulated **and** the scheme is stored as the visitor's choice under `THEME_STORAGE_KEY` before navigation, so an app with `theme.defaultMode: 'dark'` still captures light when asked — `As of 2026-09-19`), against the running `x dev`; returns the PNG **path** and the same verdict `x shot` writes — console, page errors, refused requests, whether every island mounted. Refuses a route with no `budget.js` | a hand-written puppeteer script, and a picture nobody judged |
| `ui.island` | `x shot --island <name> [--state]` as a tool: every declared state photographed and judged | the same, per component |
| `ui.inspect` | DOM, computed-style and accessibility facts for up to 20 selectors in **one** navigation of a route: per match the tag, text (≤200 chars), box, visibility, attributes (≤20), the computed `styles` you name (≤32, kebab-case; the rest land in `droppedStyles`) and with `a11y: true` the browser-computed role and name; plus `title`, `data-theme`, the focused element, the island count, console and page errors. ≤25 matches per selector, 64 KB on the wire (matches are dropped from the LAST selectors first, `truncated: true`); an unparsable selector answers `valid: false`. Takes the same PNG and verdict as `ui.shot` under `inspect/`; same budget gate, same `theme` semantics (the reported `data-theme` is the one asked for, on a dark-default app too) | `page.evaluate` scripts written per question, and a browser launched per question |
| `ui.interact` | drive one route through at most 12 steps — `{click}`, `{type: {selector, text}}` (≤500 chars), `{press}` (a key chord), `{focus}`, `{wait: ms ≤ 5000 \| selector}` (waited visible) — then photograph it (`fullPage` defaults to **false**: a dialog is judged on the fold) and, with an `inspect` block, read the same facts `ui.inspect` reads, in **one** navigation. Same `theme` semantics as `ui.shot`. After every step the islands settle again and one poll interval passes for the CSS transition; per step you get `{ index, kind, ms, navigated, url }`. Refuses whole, never trims: a list over the bounds (`X_UI_INTERACT_STEPS_INVALID`), typing into `<input type="password">` before any keystroke (`X_UI_INTERACT_SECRET_FIELD`), a step that leaves the dev server's origin (`X_UI_INTERACT_LEFT_APP`; a same-origin navigation is allowed and reported `navigated: true`), a step the driver refused (`X_UI_INTERACT_STEP_FAILED`, `meta.step` names it). PNG and verdict under `interact-<hash of the steps>/`, never over `ui.shot`'s; `ok` is the verdict's, except that a navigation a step caused is not the redirect the verdict fails a capture for | a puppeteer script per scene, and a picture of the closed state |
| `ui.diff` | compare two PNGs the other `ui.*` tools wrote — `before`/`after` relative to the app root and confined to `.x/shot/` (`X_UI_DIFF_PATH_OUTSIDE` otherwise, symlinks resolved) — pixel by pixel: `changedPixels`, `changedPercent` (two decimals), `changedBox` (the bounding box, or `null`) and the path of a diff PNG written beside `after` (`diff-<hash8 of before>.png`, or `out`): the `after` capture faded to a quarter over grey, changed pixels solid red. A pixel is changed when any channel moved by more than `threshold × 255` (default `0.1`); no anti-alias detection. Two sizes are `X_UI_DIFF_SIZE_MISMATCH`, a missing file `X_UI_DIFF_FILE_MISSING`. **No browser, no dependency** | a pixelmatch install, or two pictures eyeballed |

| Class | Tools | Exposure |
|---|---|---|
| read | `routes.list`, `schema.describe`, `policies.list`, `actions.describe`, `jobs.inspect`, `queue.depth`, `manifest.read`, `errors.explain`, `graph.query`, `docs.search`, `verify.narrow`, `ui.diff` | scope `dev:read`, unrestricted in dev — `ui.diff` reads files, and sits here because it reads only `.x/shot/` (resolve + prefix check, symlinks resolved) and launches nothing |
| gated read | `db.query`, `db.explain`, `logs.tail`, `requests.statements` | scope `db:read` / `dev:logs` |
| executes code | `tests.run`, `verify.run`, `ui.shot`, `ui.island`, `ui.inspect`, `ui.interact` | scope `dev:test`; all six declare `destructive: true`, so none is metered as read chatter — the four `ui.*` tools launch a browser |
| write | `db.migrate` | scope `db:migrate`, **branch environments only** |

None of them is exposed in `ROLE=web`. `db.query` accepts one statement, whose leading keyword must be `SELECT`/`WITH`/`EXPLAIN`/`SHOW`/`TABLE`/`VALUES` — necessary, never sufficient. Batches, any write keyword at statement level (a data-modifying CTE included), locking clauses (`FOR UPDATE`/`FOR SHARE`), `EXPLAIN ANALYZE` (and its `ANALYSE` spelling), and whole function families matched by prefix of the called name, quoted and schema-qualified spellings included — file access (`pg_read_*`, `pg_ls_*`, `lo_*`, `dblink`), locks (`pg_advisory_*`), session settings (`set_config`), sleeps (`pg_sleep*`), catalog writes (`pg_import_*`, `pg_restore_*`, `pg_clear_*`), replication and backup control (`pg_copy_*`, `pg_sync_replication_*`, `pg_backup_*`, `pg_start_backup`, `pg_stop_backup`; `As of 2026-11-19`) and the functions that run a query handed to them as text (`query_to_xml*`, `cursor_to_xml*`, `table_to_xml*`, `schema_to_xml*`, `database_to_xml*`, `ts_stat`, `ts_rewrite`) — are **refused**, not discouraged — `X_MCP_QUERY_REJECTED`, enforced before the host sees the string. What the scan cannot read is refused, never decoded: a Unicode-escaped quoted identifier (`U&"…"`) is `X_MCP_QUERY_REJECTED` (`As of 2026-10`). A keyword is matched as Postgres lexes an identifier, so a column `set2` is a column, not `SET`. Its Postgres SELECT-only role is conditional on the connection's own rights; the answer's `guards` array names the defences that engaged. `db.migrate` refuses a target that is not a branch database — `X_MCP_NOT_BRANCH_DB`.


### Client config

`x new` writes one client config, `.mcp.json` at the app root — the format several MCP clients read — and no per-vendor directory: a second copy is a second thing to drift.

```json
{
  "mcpServers": {
    "myapp": {
      "command": "bunx",
      "args": ["@ultimat3/cli", "mcp", "serve", "--transport", "stdio"]
    }
  }
}
```

| Client wants | Give it |
|---|---|
| `.mcp.json` | nothing: it reads this file |
| a command and its arguments | `bunx @ultimat3/cli mcp serve --transport stdio`, started in the app's root — the command needs an app (`X_NOT_IN_APP` otherwise) |
| a URL | `bunx x mcp serve --transport http --port 9229`, then `http://127.0.0.1:9229/mcp` and the bearer token it prints |
| its own config file | the same command, in that file's own syntax; the framework generates none |

**`bunx @ultimat3/cli`, never `bunx x`, in a client config.** A client may spawn the command outside the installed app, and there `bunx x` fetches an unrelated npm package named `x`. Inside an app's shell, `bunx x` resolves the app's own CLI. `scaffold-mcp-json.test.ts` pins the spelling, and CI's `scaffold-smoke` spawns the file's own command and asks it `initialize` and `tools/list` on every push.

### The stdio wire

`x mcp serve --transport stdio` speaks newline-delimited JSON-RPC (`packages/mcp/src/transport-stdio.ts`).
`As of 31.15.0`:

| Rule | Detail |
|---|---|
| no call blocks another | each request is dispatched without waiting for the one before; answers are written one at a time, never interleaved |
| at most 16 at once | `STDIO_MAX_IN_FLIGHT`; past it a request waits in a queue of 64 (`STDIO_MAX_QUEUED`), and only a full queue stops the reader |
| `ping` is always answered | it never queues, so a busy server still says it is alive |
| `notifications/cancelled` aborts the named call | heard at the cap too: the tool's `ctx.signal` (a hand-written tool: `handle`'s optional third argument) aborts, a queued request never runs, and a cancelled request gets no answer |
| one message ≤ `lineLimitBytes` | 1 MiB by default, counted in BYTES before decoding; an over-long line is one `-32600` `X_MCP_BODY_TOO_LARGE` frame |

### Rate limits on the HTTP transport

**Enforced `As of 2026-08-24`.** `mcpHttpRoute` meters itself, per caller, per class, per minute. It has to: all MCP traffic is one `POST /mcp`, so the HTTP pipeline's own buckets — which key on the route — cannot tell an `initialize` handshake from a migration.

| | Default | Spent by |
|---|---|---|
| `read` | 120 / minute | every method that is not `tools/call`, plus any tool that does not declare `destructive: true`, and `read_resource` (`As of 2027-01`), which runs nothing but a read |
| `write` | 20 / minute | a `tools/call` naming a `destructive: true` tool, and **any call this server cannot resolve** — fail-closed, so a probing client never gets the cheap bucket |
| `unauthenticated` | 20 / minute, per **address** — an IPv6 /64 is one address (`addressNetwork`, `As of 31.15.0`) | a missing token, or one `resolveToken` answers `null`. Past it the address is refused `429` **before** `resolveToken` runs — a valid guess included, so the answer says nothing about the token (`As of 2026-10`). A token that has worked from that address is no guess (`As of 2027-01`): it is not refused for its neighbours' failures, and the one call that finds it expired spends nothing. Only the replica that saw it work knows that, and only while it remembers: the 10,000 last used. Keyed on `handle(request, { address })` — the host's resolved client address; `addressUnknown: true`, a caller nobody can place, is counted with all such, and a host that says neither is not metered here |

| Rule | Detail |
|---|---|
| Metered after the parse, before the tool | the class comes out of the body, so it cannot move above the JSON parse. An unauthenticated caller is answered `401` four lines earlier and can never spend an actor's allowance |
| Nobody pays for their network | `As of 2027-01`. On a mounted app the pipeline's `default` bucket does not count `/mcp`: to it nobody is signed in there, so it was one allowance, 120 and then 2 a second, for everybody behind an office address or a hosted client (Claude, ChatGPT). What a caller sends is charged to the caller, a body that is refused before its class is known included: that one is a read |
| Nothing is free | `As of 2027-01`. Every request is let in by something before it costs a look-up, a body or an audit event. Of tokens nobody has seen, no more are looked up at once from one address, by one replica, than it has failures left; the others wait for a place, so 150 people who sign in at nine are all served. An address with none left is told so from memory until it has one again, and its flood is one `throttled` event and not one each. A page of another origin spends an allowance of its own, as large, so that it cannot close an address to the tokens there |
| One token, far too fast | past four times its caller's `read` and `write` together in a minute, on one replica, a token is refused 429 before it is looked up or its body is read. It is no allowance: only a client that goes on after each 429 meets it |
| What is left | `RateLimit-Limit`, `-Remaining` and `-Reset` are on every answer that was charged to an allowance, and say that one: the caller's, or on a 401 and a 429 before the look-up the failures of its address. Not on the 401 of a token that worked before and has run out: nothing was charged |
| The key is the ACTOR | `mcp:<class>\|actor:<id>`, and it never reaches the caller: a 429 is provokable by anyone holding a valid token, so an actor or org id in one is a leak wearing a throttle's clothes |
| Refusal | `X_MCP_RATE_LIMITED`, 429, with `Retry-After`. Under `errorAudience: 'caller'` its `fix:` tells the agent to wait and repeat the call, not which knob to turn. Its **own** code and not `X_RATE_LIMITED`, because that one's `fix:` names the HTTP pipeline's buckets, which do not govern this route — a fix line that runs and changes nothing is worse than none |
| The knob | `mcpHttpRoute({ rateLimits: { read, write, unauthenticated } })`, or `defineAppMcp({ rateLimits })` |
| Behind N replicas | `defineAppMcp` counts in the store the boot installed (`As of 2027-01`): `runtime.rateLimitStore`, or Postgres over the app's pool. `rateLimitStore` names another. A bare `mcpHttpRoute` counts per process — honest for `x mcp serve`, and a lie for N replicas behind one URL, each enforcing the full allowance on its own: pass `postgresRateLimitStore({ executor })` |
| Two endpoints, one store | each has its own numbers: a caller's allowance and an address's are counted per endpoint |


### Protocol revisions: modern and legacy, one endpoint

`As of 2026-11`, read from the spec on 2026-11-02. Every server is **dual-era**: the era is decided per request, never per connection.

| Request | Era | Answered |
|---|---|---|
| `params._meta["io.modelcontextprotocol/protocolVersion"]` in `MCP_MODERN_VERSIONS` (`2026-07-28`) | modern, stateless | `server/discover` and the seven shared methods. Every result carries `resultType: 'complete'` — or `'input_required'` for a `tools/call` answered with the URL prompt below, so branch on `resultType` before reading `content` — and `_meta["io.modelcontextprotocol/serverInfo"]`; the lists, `resources/read` and `server/discover` add `ttlMs: 0`, `cacheScope: 'private'`; `defineAppMcp({ toolsListTtlMs })` (`As of 2027-01`) is how long your own `tools/list` stands. No `initialize`, no `ping` |
| no `_meta` version, or one in `MCP_LEGACY_VERSIONS` (`2025-11-25`, `2025-06-18`, `2025-03-26`) | legacy | `initialize` echoes an offered legacy revision, else answers `2025-11-25`; `ping`; the seven shared methods |
| any other `_meta` version | — | `-32022` `X_MCP_PROTOCOL_UNSUPPORTED`, `data: { supported, requested }` |

`MCP_PROTOCOL_VERSION` is gone (`As of 2026-11`): name the era — `MCP_MODERN_VERSIONS[0]`, or `MCP_LEGACY_VERSIONS`. `resources/templates/list` is `{ resourceTemplates: [] }` on both eras. A resource not found, hidden or absent, is one answer: `-32601` legacy, `-32602` modern. Not served and not advertised: `subscriptions/listen`, multi-round-trip input other than the URL prompt below, the tasks extension, SSE responses, and `x-mcp-header` on this app's own tools (its **client** honours it, [below](#consuming-another-server-mcptools)); every `listChanged` is `false`. A tool's `{ type: 'resource', uri }` block goes out as a `resource_link`, and to a `2025-03-26` client, which has no such block, as its address in text (`As of 2026-12`).

A tool asks the person to open a page with `withUrlElicitation(output, { url, message })` (`As of 2026-11`; spec `client/elicitation`, `basic/patterns/mrtr`):

| `tools/call` | Answer |
|---|---|
| modern, and the request's `_meta["io.modelcontextprotocol/clientCapabilities"].elicitation.url` is an object | `resultType: 'input_required'` with `inputRequests.url_elicitation`: `elicitation/create`, `mode: 'url'`, `url` (parsed, `new URL(url).href`), `message`. No `content`, no `requestState` |
| its retry, carrying `inputResponses.url_elicitation.action` of `accept`, `decline` or `cancel` | the tool runs again and its result is the answer — asked once per call, whichever of the three the person chose. Any other `action` is no answer: an ask the rerun makes is sent, not suppressed; a rerun that no longer asks answers its result |
| the tool failed (`isError`) | the failure, for every caller: never hidden behind a prompt, and an ask beside it is not checked |
| modern without the capability, and every legacy request | the tool's result: `output` says in text what the prompt would have. `-32042` is never sent, since a legacy capability is declared on `initialize` and no handshake is kept |
| a URL that is not absolute `https:` (`http:` on `localhost`, `127.0.0.1` or `[::1]`), carries credentials, or has no message | `X_MCP_ELICITATION_URL_INVALID`, for every caller |

The ask belongs to the call that made it. The handler reruns on the retry whatever the answer, so a write before the ask runs twice: keep writes behind a completion check the handler makes itself. A retry under the same `idempotencyKey` replays the first result and never sees the page finished; check completion in a call without that key. Nothing about the person goes in the URL, and the page checks that whoever opened it is the caller the tool asked.

Over HTTP:
Over HTTP:

| Request | Answer |
|---|---|
| `Origin` present and core's `proveSameOrigin` cannot show it is this app: not the route's public origin, not listed in `http.cors.origins` (CSRF's, the sync upgrade's and `/_x`'s rule) | `403` `X_MCP_ORIGIN_REFUSED`, **before** `resolveToken` runs. No `Origin` (a client process) passes. A page rebound to this server's address IS same-origin and passes here: `x mcp serve` refuses a non-loopback Host first (`421` `X_MCP_HOST_REFUSED`), and `x new`'s development token is honoured only with no `Origin` at all |
| modern, `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` (`tools/call`, `resources/read`, `prompts/get`) absent or unequal to the body (`=?base64?…?=` decoded first) | `400`, `-32020` `X_MCP_HEADER_MISMATCH` |
| `MCP-Protocol-Version` naming no served revision | `400`, `-32022` |
| modern, a method this server does not answer | `404`, `-32601` |
| `GET` or `DELETE` on the endpoint — `x mcp serve` and an app's own mounted `/mcp` alike | `405` `X_METHOD_NOT_ALLOWED`, `Allow: POST` — `@ultimat3/http`'s, the pipeline's own |
| `x mcp serve`: a Host that is not `localhost`, `*.localhost` or a loopback address | `421` `X_MCP_HOST_REFUSED`, before anything else — `/_x`'s rule |

## Every action is an MCP tool

```ts
mcp: { expose: true, description: 'Publish a draft post' },
```

That line is the entire integration. From the existing declaration:

| MCP requirement | Source |
|---|---|
| tool name | the action's export name, **verbatim** — `publishPost`, never `publish_post`. The one name `tools/call` accepts, `scopes:` is keyed on, and every published catalog spells. `As of 2026-08`: `openapi.json`'s `x-ultimate.mcpTool` and `describe().mcp.tool` published a snake_case name until then, and an agent that trusted either called a tool the server answers ToolNotFound for |
| JSON Schema for input | the `input` schema (Standard Schema → JSON Schema, via `introspect()`) |
| output schema | `output` — published as the tool's `outputSchema` when its root is an object ([below](#what-a-client-is-told-beyond-the-schema)) |
| description | `mcp.description`, ending `Declared refusals: <codes>.` when the primitive declares `errors:` — the same sentence on the MCP tool and the in-app agent's tool, on both protocol eras, so an agent plans around a refusal before it calls ([Actions](Actions#declared-refusals-errors)). `As of 2026-11` |
| title | `mcp.title` — omitted, none is published |
| annotations | derived from the kind, `mcp.annotations` overrides key by key ([below](#what-a-client-is-told-beyond-the-schema)) |
| **authorization** | the action's `policy` — unchanged, unwrapped, identical |
| idempotency | `idempotent: true` adds one optional argument, `idempotencyKey` (string, 1–255), to the tool's `inputSchema`. `tools/call` removes it from the arguments and passes it to `invoke` as the key — the `Idempotency-Key` header's MCP twin, filed under action, caller and key — so a retry with the same key replays the first result and the same key with other arguments is `X_IDEMPOTENCY_CONFLICT`. The action's input never sees it. An argument, not `params._meta`: a model-driven client cannot set `_meta`, and the retry that needs the key is the agent's |
| audit trail | the same OTel span and log line as an HTTP call |

The projected tool's `run` **is** `invoke` — the same entry point the HTTP route calls (`packages/mcp/src/projectable.ts`). Policy runs inside it, so there is nothing to keep in sync. The projection itself adds **no** MCP scope: a second gate hard-coded into the projection would sit in front of the only gate that matters, and the two would eventually disagree. `defineAppMcp`'s `scopes:` map may still attach one from outside — a property of the connection's token, never invented by the projection.

**An exposed LIST query answers one bounded page.** Its tool reads through the query's own
`.page()`: at most 500 rows (`MAX_WIRE_PAGE_SIZE`) and 256 KiB of JSON (`QUERY_LIMITS.maxBytes`),
`db.query`'s own ceilings. An answer that fits is the bare rows, as before. One cut short says so —
`truncated` (`'rows'` or `'bytes'`) and a `nextCursor` — and the agent asks for the next page by
passing that cursor back as the tool's optional `_after` argument, published in its `inputSchema`
(`packages/mcp/src/query-page.ts`). `As of 31.15.0`: a read with no `.limit()` dumped every row into
the model's context.

No MCP-specific permission table, no service account with broad rights. Exposure is opt-in; silence exposes nothing.

The user's own agents can therefore operate the user's product — refund an order, re-run an import, publish a post — with the exact permissions that user has in the UI. See [Admin dashboard](Admin-Dashboard) and [Actions](Actions).

### What a client is told beyond the schema

`As of 22.10`, MCP 2025-06-18. Every piece is optional for the app; the defaults come from the
declaration already written.

| Field | Where it comes from | Default |
|---|---|---|
| `initialize` → `instructions` | `defineAppMcp({ instructions })` — a string, or `(caller) => string \| undefined` for per-population advice (the same shape as `surface`) | none sent. A function that throws or answers blank sends none; the handshake still answers |
| tool `title` | `mcp: { title }` on the action/query; `title` on a hand-written tool | none |
| `annotations.readOnlyHint` | the kind | query `true`, action `false` |
| `annotations.destructiveHint` | the kind | action `true` — the spec's own default made explicit: the framework cannot tell an insert from a delete. Declare `false` for an additive write |
| `annotations.idempotentHint` | `idempotent: true` on the action | `false` |
| `annotations.openWorldHint` | `mcp.annotations` only | not published (only the author knows a write sends mail) |
| `outputSchema` | an action's `output` whose root is an object; a query's declared `rows` as `{ rows: [<row>] }` — or the row itself for a `single: true` read, which answers one row or `X_NOT_FOUND` as its route does (`As of 2026-10`) | none — text only |
| `structuredContent` | every successful call of a tool that publishes `outputSchema`: the serialized answer read back (a `Date` is its string). A LIST query's rows sit under `rows`; a `single: true` query's answer is the row object itself, with no wrapper | absent |

```ts
mcp: {
  expose: true,
  description: 'Tag a post. Adds, never removes.',
  title: 'Tag post',
  annotations: { destructiveHint: false },
},
```

An `outputSchema` is **structure only** — `type`, `properties`, `required`, `items`, `enum`,
`const`, `anyOf`. A client validates `structuredContent` against it and refuses the call on a
miss, so a bound, a pattern or `additionalProperties: false` on rows read from the database would
be a promise nothing enforces on the way out. The meta tools publish their own hints:
`list_resources` / `describe_resource` read-only, `manage_resource` a write (it reaches every
grouped tool); `manage_resource` answers the inner tool's `structuredContent` byte for byte.

**Split by effect** (`surface: 'meta-split'`, `As of 2026-10-18`): `read_resource` (queries,
`readOnlyHint: true`), `write_resource` (`mcp: { effect: 'write' }`) and `delete_resource`
(`mcp: { effect: 'delete' }`, `destructiveHint: true`; `{ resource, action, params, live,
confirmed_by_user }` — without `live: true` it answers a preview (the framework's runs nothing; an action declaring `live` answers its own), with it it runs
only on `confirmed_by_user: true`) replace `manage_resource`, for clients and directories that
refuse a dispatcher which both reads and writes. A grouped write without an effect fails boot
(`X_MCP_EFFECT_UNDECLARED`); an action called on the wrong dispatcher is `X_MCP_WRONG_TOOL`
naming the right one; an unconfirmed commit is `X_MCP_USER_CONFIRMATION_REQUIRED`. Both carry the call to make next as
`meta` (`As of 2026-12`, #1588), in `structuredContent` on the MCP wire and in the problem document
of an HTTP door that re-raises them: `X_MCP_WRONG_TOOL` has `{ resource, action, called, use_tool }`,
and `X_MCP_USER_CONFIRMATION_REQUIRED` has `{ resource, action, retry_with }`, where `retry_with` is
exactly the `delete_resource` arguments to send back and runs as it is: every top-level argument
the caller sent (its tenant, and the envelope fields an app's dispatcher declares with `split.fields`,
a required `ticket` included), its `params`, `live: true` and `confirmed_by_user: true`. The `fix` text
spells the same call. `retry_with` echoes only the caller's own input. Each part of it (the envelope fields, the params)
is left out when it holds a field the framework redacts BY NAME anywhere (`password`, `token`,
`currentPassword`, ...), is not plain JSON, nests deeper than eight levels, or when the envelope
fields and the params together exceed 2,048 UTF-8 bytes (the params go first): the text then says that
argument by its name alone, to be resent as it was. `X_MCP_WRONG_TOOL`'s text spells the right
dispatcher's call the same way, with the tenant and the fields it takes. The screen reads names and
shapes, never free-text values: a credential typed into a field
that is not named like one (a `note`) is echoed back to the caller who sent it, as the preview's
`params` already are. A tool that declares `live` or `confirmed_by_user` in its own input has that
nested field set to `true` in the echo, because the dispatcher reads the nested one first.
`delete_resource` is the stricter door (`As of 2026-11`): a `write` action sent to it is previewed
and confirmed the same way, and `write_resource` is never widened. `split: { fields, stricter, previewing, miss, commitParams }`
adds the app's own string fields to the dispatcher envelopes (a `reason`: validated there, handed
to a tool as `door.fields`, never in the action input) and a hook that sends one call to
`delete_resource` by its arguments — `X_MCP_WRONG_TOOL` naming it on the other two, and the one
way a read runs there. `split.previewing` (`As of 2026-12`) is asked with the same call before the
framework answers in the tool's place, by its preview or by the confirmation prompt of an unconfirmed
`live: true` call: a throw is the answer, rendered and audited as the same throw from the tool, so no
user is asked to approve a call that never runs; returning changes nothing, byte for byte. Throw what
the tool throws, from one function both call: a confirmed call is decided by the tool alone. It is
asked only once the policy's actor half has admitted the caller, and never for an action that declares
`live`: that one refuses in its own preview, so its unconfirmed `live: true` call gets the confirmation
prompt first. `split.miss` (`As of 2026-12`) is asked when `{ resource, action }` locates
nothing this caller can see, after the tenant step, with `McpSplitMiss` `{ caller, tool, resource,
action, params }`: returning keeps the hidden not-found byte for byte, a throw is the answer,
rendered and audited as a thrown refusal (its `callerFix` under `errorAudience: 'caller'`). It decides only from what the caller may already see plus
public data, or the answer becomes an oracle across tenants. `split.commitParams` (`As of 2027-01`) answers the params a commit still
needs (`{ _reason: '<why>' }`), so the preview's `commit_with` and the refusal's `retry_with` hold the whole call. `retry_with` has no `params` where the caller's and these together are over 2,048 bytes or hold a credential's name: the caller then sends its own params with what the `fix` text adds, a hint cut at 200 characters and, past 2,048 together, the rest counted with where to read them. The caller is told your words as they are: put nothing in them that it may not read. The audit line carries `door`. `X_MCP_SPLIT_INVALID` at boot. Full contract:
[`packages/mcp/README.md`](https://github.com/developerz-ai/ultimate/blob/main/packages/mcp/README.md).

**What the model reads is compact.** A tool's text block is one-line JSON (the 2-space form until
22.10 spent a third of a large answer on indentation). `list_resources` answers **plain text**, one
line per resource and one per action, each fact said once where it is cheapest (`As of 2026-10`):

| Rule | Rendered |
|---|---|
| a scope every action of a resource shares | once, on the resource line: `(scope posts)` |
| a scope every action of one KIND shares | once, per kind: `(query scope posts:read; action scope posts:write)` |
| any other scope, or an unscoped action among scoped ones | on the action itself: `(scope …)` |
| kind | `(action)` only, from `destructive`; untagged = read-only query — never inferred from the name |
| `confirms: true` | `(confirms)`, always on the action |
| params | every required field, then optional ones to 4 fields / 100 chars, then `…`; an enum past 8 literals ends `\|…` |

```text
2 resource(s). Run one with manage_resource({resource, action, params}); describe_resource({resources:["<name>"]}) has the full input schemas. Untagged = read-only query; (action) may write; (confirms) waits for a human; … = more in describe_resource.

org (scope app:use) — The organisation
  transferOrg (action) {} — Transfer the org

posts (query scope app:use; action scope posts:write) — Blog posts
  listPosts {status_eq?: string|number|boolean, title_cont?: string, sort?: "createdAt"|"-createdAt", …} — Posts, filtered
  publishPost (action; confirms) {postId: string} — Publish a draft post
```

**A catalog too big for that: `catalogDetail: 'compact'`**, once, in `defineAppMcp` (`As of 2026-11`). Each resource line stays; its actions become ONE line of names, grouped by kind tag, with `confirms` and an unhoisted scope still on the action. Descriptions and parameter hints move to `describe_resource`, which the header tells the model to read before a resource's first call. Measured on a 46-resource, 322-action catalog: 95,318 characters full, 13,085 compact. Refused on a server no caller reads `list_resources` from (`X_MCP_SURFACE_INVALID`).

**A resource too big to describe at once: `describeMaxChars: 40_000`** (`As of 2027-01`). An agent cannot know how long an answer is before it asks. Past that many characters, and only where the call names no `actions`, `describe_resource` answers each action by name, tags and first line, and the call that reads the schemas of some. Where that is too long as well the lines go, and last the names: then it says how many there are, and `list_resources` names them. At least 1,000, and then no answer to a call that names no `actions` is longer. What an agent has to know to read the descriptions of a resource goes into the group's `note`: it comes with every `describe_resource` of it, filtered or not, and never with the listing.

```text
posts (query scope app:use; action scope posts:write) — Blog posts
  listPosts; action: publishPost (confirms), archivePost
```

The same catalog as data, for a test: `mcp.server.catalog(caller)` — every action keeps its own
`scope` there. `describe_resource` stays compact JSON with the full schema — a schema is JSON. `describe_resource({ resources: ['github'], actions: ['github.get_issue'] })` (`As of 2027-01`) answers those schemas alone; `actions: []` is as if you left it out.

**Hold the standing surface to a number.** `tools/list` rides every step and `list_resources` sits
in the transcript all session:

```ts
import { type AppMcp, assertMcpSurfaceBudget, type McpCaller } from '@ultimat3/mcp';
import { unitTest } from '@ultimat3/testing';

declare const mcp: AppMcp;
declare const staffCaller: McpCaller;

unitTest('the staff surface stays small', async () => {
  // The derivation beside the number: the size measureMcpSurface reported, × a margin.
  await assertMcpSurfaceBudget(mcp.server, staffCaller, { toolsList: 4_000, listResources: 12_000 });
});
```

`measureMcpSurface(server, caller)` returns `{ toolsList, listResources, instructions }` in
characters, off the wire; the assert refuses every surface over its ceiling in one
`X_MCP_SURFACE_OVER_BUDGET`.

**Refusals speak to the caller.** `defineAppMcp` renders an error's `callerFix` — what a remote
agent can do — where the framework's own `fix` names a command only the app's developer can run:
`X_FORBIDDEN` says to ask the account owner for the permission, not `x policy explain`; a missing
scope says to ask for a token that carries it; an invalid argument says to correct the field
against the published schema. The developer's `fix` stays in the log line, `--json`, and on
`mcpServer` (the dev server), whose default is `errorAudience: 'developer'`;
`defineAppMcp({ errorAudience: 'developer' })` restores it for an app. **A 5xx cause is the
server's own business** (`As of 2026-10`): for the caller audience, a thrown 5xx code core's
`hasPublicCause` does not list (`X_DB_STATEMENT_FAILED` carries the Postgres message and the
statement) renders a fixed sentence as its `cause` and `x errors explain <code> --json` (or its
`callerFix`) as its `fix` — in a tool result and in a `resources/read` error's `data` alike, the
verdict a production problem document gives. The developer audience keeps both.

**A route that asks the server in its own process** (`server.handle(body, caller)`, `As of 2026-12`) raises
what `toolErrorOf(answer)` gives, never an error made from the answer: the monitor then counts a server fault
(a 5xx, or a throw with no code) once, with the tool's stack, and a refusal (a 4xx) not at all, as over HTTP.
For the caller audience it is a copy that says no more than the answer did, and it is
`undefined` when no tool threw or the answer came from another process.

An app's own error takes the same two fields, plus `docs` — declared once with `defineError`:

```ts
import { defineError } from '@ultimat3/core/page';

export const RefundWindowClosed = defineError<{ readonly ageDays: number }>({
  code: 'X_REFUND_WINDOW_CLOSED',
  title: 'the refund window has closed',
  status: 403,
  cause: (p) => `the payment is ${p.ageDays} days old; refunds are limited to 90 days`,
  fix: 'x policy explain refund:create --json',
  callerFix: 'issue a credit note instead',
  docs: 'docs://recipes/issue-a-credit-note',
});
```

A `docs` other than the framework's one Error-Codes page is a fourth line of the tool result —
`  docs:  docs://recipes/issue-a-credit-note` — and is the `docs` member of the problem document
over HTTP. A production problem document carries `callerFix` as its `fix`; a dev one keeps the
developer's.

### The app's own endpoint is mounted by the web role

`As of 2026-09-05`. `defineAppMcp({ …, resolveToken })` builds `mcp.route`, and `app.config.ts`
declares `ai: { mcp: { expose: true } }` **by default** (the path is `defineAppMcp`'s own, `/mcp` by default) — and until this date nothing
between the two served it: `POST /mcp` was `X_ROUTE_NOT_FOUND` under `x dev` and in every
container. The contract is one file per app directory:

| Piece | Where | Rule |
|---|---|---|
| the declaration | `apps/<app>/mcp.ts` | `export const mcp = defineAppMcp({ include: 'exposed', resolveToken })` |
| the switch | `app.config.ts` → `ai.mcp` | `expose` (default `true`). The path is each endpoint's own `defineAppMcp({ path })` (default `/mcp`) |
| several app directories | every `apps/<app>/mcp.ts` mounts (`As of 2026-11`) | `apps/web/mcp.ts` first — its first endpoint is the default — then the rest sorted. An admin surface's `apps/admin/mcp.ts` stands beside the web one; until 2026-11 the first sorted file mounted ALONE, so it silently took `/mcp` away. Two files claiming one route: `X_MCP_PATH_DUPLICATE` naming both |
| when it is built | at the top level of `apps/<app>/mcp.ts` | the boot scan evaluates that file after every `apps/*/{site,app,api,shared}` module has registered, so `include: 'exposed'` sees every exposed primitive. An endpoint projected earlier — in a module under `apps/<app>/app/` that `mcp.ts` re-exports — is `X_MCP_INCLUDE_EARLY` at the mount, naming the tools it lacks, never a short catalog. Never import the API index to fill the registry (`X_BOUNDARY_APP_TO_API`) |
| the mount | `x dev` **and** `runRole`, through one call | `POST <path>` → `mcp.route.handle(request)`; the boot log says `app mcp mounted`, `x dev`'s summary prints `mcp POST /mcp` |
| auth | the route's own | `auth: 'public'`, `enforcedBy: 'handler'` on the http route — the bearer token is read by `resolveToken`, never pre-judged by the pipeline |
| exposed and unmountable | `X_MCP_APP_UNMOUNTED`, logged once | no file exports `mcp`, or it was built without `resolveToken` (no `route`); the fix names the file to write |
| a new app | `x new` writes it | `apps/web/mcp.ts` over the `@<app>/mcp` catalog, `resolveToken` from `apps/web/app/auth/agent-token.ts`: an API key (`issueApiKey`, `x_api_keys`) is an agent in every environment; `dev-agent.<role>` is one under `x dev` alone, and only from a loopback address with no `Origin` (a page rebound to 127.0.0.1 sends one). No token, or one it does not know: 401 |
| the admin surface | `x new` writes it too | `apps/admin/mcp.ts`: `adminMcp({ app: admin, path: '/admin/mcp', include: 'exposed', actor })` — the admin's own tools and the app's exposed ones, the actor from the same `resolveAgentToken` (handed the request's `facts`). A key with scopes is held to its `admin:*` ones, a key with none is as strong as its actor → [Admin dashboard](Admin-Dashboard#an-admin-surface-serves-the-apps-tools) |

**A token from an external issuer** (`As of 2026-11-05`): an app whose agents present an IdP's JWT
rather than an API key hands `defineAppMcp` `jwtBearerResolver` from `@ultimat3/auth` — the twin of
`apiKeyResolver`. The signature, issuer, audience and time checks are `verifyWorkloadToken`'s; the
app keeps only its claim check and its actor:

```ts
// apps/web/app/auth/agent-token.ts
import { actorFromService, jwksClient, jwtBearerResolver } from '@ultimat3/auth';

const ISSUER = 'https://login.example.com/tenant-a/v2.0';
const TENANT = 'tenant-a';
const ORG_ID = '00000000-0000-4000-8000-000000000001';
const keys = jwksClient({ provider: ISSUER, jwksUri: `${ISSUER}/discovery/v2.0/keys` });

export const resolveAgentToken = jwtBearerResolver({
  keys: () => keys,                       // read per token: no network at import
  issuers: [ISSUER],
  audience: 'api://ledger',
  requiredScope: 'ledger.agent',          // optional; the scope name is the app's
  accept: (raw) => raw['tid'] === TENANT, // the app's own claim, after the signature held
  actorOf: (token) => actorFromService({ ...token.identity, orgId: ORG_ID }),
});
```

Every refusal is `null` — the mount's `401` — and one `auth.jwt_bearer.refused` line naming the
check (`signature`, `issuer`, `audience`, `expiry`, `not-before`, `scope`, `accept`, `key-set`),
never a claim's value. A key set that cannot be read and an unknown `kid` both fail closed.

#### Several endpoints, one per population

`As of 22.14.0`. `mcp` may be a non-empty **array** of `defineAppMcp` values — one endpoint per
population, each with its own catalog, `instructions`, `groups`, `scopes` and `oauth`. Same export
name, same file; the order is the contract:

```ts
// apps/web/mcp.ts
import { defineAppMcp, type DefineAppMcpInput, type McpOAuth, type McpScopes } from '@ultimat3/mcp';

type Input = DefineAppMcpInput;
declare const oauth: McpOAuth;
declare const groups: NonNullable<Input['groups']>;
declare const CUSTOMER_SCOPES: McpScopes;
declare const STAFF_SCOPES: McpScopes;
declare const AFFILIATE_SCOPES: McpScopes;
declare const customerToken: NonNullable<Input['resolveToken']>;
declare const staffToken: NonNullable<Input['resolveToken']>;
declare const affiliateToken: NonNullable<Input['resolveToken']>;
declare const staffTools: NonNullable<Input['tools']>;
declare const affiliateTools: NonNullable<Input['tools']>;

export const mcp = [
  defineAppMcp({ name: 'acme', include: 'exposed', scopes: CUSTOMER_SCOPES, resolveToken: customerToken, oauth }),
  defineAppMcp({ name: 'acme-admin', path: '/mcp/admin', tools: staffTools, surface: 'meta', groups, scopes: STAFF_SCOPES, resolveToken: staffToken, oauth }),
  defineAppMcp({ name: 'acme-afiliados', path: '/mcp/afiliados', tools: affiliateTools, scopes: AFFILIATE_SCOPES, resolveToken: affiliateToken, oauth }),
];
```

| Rule | Detail |
|---|---|
| endpoint #0 | mounts at its own `defineAppMcp({ path })` (default `/mcp`), exactly as a single export does, and owns the root `/.well-known/oauth-protected-resource` |
| every other endpoint | mounts at its own `defineAppMcp({ path })` (default `/mcp`), route name `mcp:<path>` |
| isolation | each endpoint is its own `McpServer`: a tool, resource or prompt of one is absent from another's `tools/list` and answers `-32601` there |
| two endpoints on one route | `X_MCP_PATH_DUPLICATE`, **thrown** at boot — a second endpoint that forgot `path` collides with the default `/mcp` |
| one endpoint without `resolveToken` | `X_MCP_APP_UNMOUNTED` names it; the others still mount |
| boot report | one `app mcp mounted` log line and one `mcp POST <path>` summary line per endpoint; `x dev --json` carries `mcp` (endpoint #0) and `mcpPaths` (all) |

The same discovery serves an app's `RuntimeOverrides`: `apps/<app>/runtime.ts` exporting `runtime`
reaches `x dev` (its middleware, rate-limit store and plain `routes`) and `runRole` when
`apps/web/server.ts` passes none — one middleware chain in development and in the container, not two.
`runtime.routes` (`As of 22.6.0`) is the one escape hatch for a URL no primitive projects to and a
wire format none speaks — an OAuth token endpoint answering RFC 6749 JSON to a form-encoded POST —
mounted after the framework's routes and before the pages, through the whole pipeline.

### Connect an AI client to a deployed app

`As of 2027-01`. An app that `x new` wrote is an MCP server at `https://<host>/mcp` once it is deployed,
unless its config says `ai: { mcp: { expose: false } }`. Three things are missing on the day it goes live: actions an agent may call, a key, and the client that holds it.

**1. Say what an agent may do.** A new app offers `health` and nothing else. Each action or query an
agent should have gets one line, and the description is what the agent reads to choose it. In
`apps/web/app/post/actions/create-post.ts`, of the example `x new` writes:

```diff
   policy: canPostCreate,
+  mcp: { expose: true, description: 'Create a post with a title and a price.' },
```

`bunx x manifest`, commit, push. The `permissions` beside that action in `x.manifest.json` are what
the key has to carry.

**2. Issue a key**, where the app runs: the host's shell page for the web service, or
`docker compose exec web sh`.

```sh
bunx x token create --name "My assistant" --user you@example.com --scopes post:read,post:write
```

```text
  ult_prod_648d30781b665b24_<43 characters, the secret>
  shown once: only its hash is stored, and no command prints it again
```

Take it to the computer your client runs on, and into a variable there, never into a command, which the
shell's history keeps: `IFS= read -rs MYAPP_KEY && export MYAPP_KEY`, paste, Enter (bash and zsh).

| Flag | Rule |
|---|---|
| `--user` | your account's address. The key acts in your org and never does more than you may. No account yet: [create the first user](Auth#create-the-first-user) |
| `--org <id>` in its place | a key no person owns, for an app with no sign-in. With neither, every tool that reads an org's rows refuses it |
| `--scopes` | permissions by name, never `*`. A tool whose permission is not here is listed and refused |
| `--days 90` | a key that ends by itself |

**3. Give it to the client.** Two values: the address and the key.

| The client wants | Give it |
|---|---|
| a form: name, URL, sign-in | the URL `https://<host>/mcp`; sign-in *API key*, sent as `Authorization: Bearer` |
| an `mcpServers` file | the block below. A client that fills in `${VARIABLES}` takes it as it is, with `MYAPP_KEY` in its environment; another needs the key itself there, in a file the repository does not track |
| a terminal command | `… mcp add --transport http myapp https://<host>/mcp --header 'Authorization: Bearer ${MYAPP_KEY}'` in the clients that have one. Single quotes: the client stores the name and reads the key from its environment |
| OAuth and nothing else | no key fits: mount [the authorization server](#oauth-discovery-for-remote-connectors) |

```json
{
  "mcpServers": {
    "myapp": {
      "type": "http",
      "url": "https://<host>/mcp",
      "headers": { "Authorization": "Bearer ${MYAPP_KEY}" }
    }
  }
}
```

**4. See it answer** before you blame the client:

```sh
printf 'Authorization: Bearer %s' "$MYAPP_KEY" |
  curl -s https://<host>/mcp -H @- -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

| You get | Because |
|---|---|
| `401` | the key is mistyped, revoked, past its days, or its owner is disabled. `dev-agent.<role>` works under `x dev` alone |
| a list without your tool | the action has no `mcp: { expose: true }` in the build that is live |
| `X_FORBIDDEN … actor lacks post:write` | the key does not carry that scope, or its owner's role does not grant it |
| `X_FORBIDDEN … predicate returned false` | the key has no org: issue it with `--user` or `--org` |

The key is a password. Take it back with `bunx x token revoke <id>`: the id is the part between
`ult_prod_` and the next `_`.

**An app from before 2027-01** takes a key that a person owns, lists the tools, and answers each call
with `X_FORBIDDEN` when that person holds only roles: in `apps/web/app/auth/agent-token.ts`, pass `apiKeyResolver` the `grantsOf` the
[auth README](https://github.com/developerz-ai/ultimate/blob/main/packages/auth/README.md) shows.

### OAuth discovery for remote connectors

`defineAppMcp({ oauth })` makes the endpoint an OAuth 2.1 protected resource per the MCP
authorization spec (`As of 2026-11`, served at modern `2026-07-28` and the legacy handshake
revisions `2025-11-25` / `2025-06-18` / `2025-03-26`) and RFC 9728 (`As of 22.6.0`). Discovery is
not the same in each: RFC 9728 protected-resource metadata is required from `2025-06-18` on;
`2025-11-25` made the 401's `WWW-Authenticate` optional with a `.well-known` fallback (SEP-985)
where `2025-06-18` required it; `2025-03-26` defines none, its discovery being RFC 8414
authorization-server metadata at the origin:

```ts
import { defineAppMcp, type DefineAppMcpInput, type McpScopes } from '@ultimat3/mcp';

declare const MCP_SCOPES: McpScopes;
declare const resolveToken: NonNullable<DefineAppMcpInput['resolveToken']>;

export const mcp = defineAppMcp({
  include: 'exposed',
  scopes: MCP_SCOPES,
  resolveToken,
  oauth: {
    authorizationServers: ['https://www.example.com'], // issuer(s); https, or http on localhost
    resourceName: 'Example',
    // resource: 'https://www.example.com/mcp',   // omitted: the request's PUBLIC origin + path
    // scopesSupported: [...],                     // omitted: Object.keys(scopes)
  },
});
```

| What | Answer |
|---|---|
| 401 (no token) | `WWW-Authenticate: Bearer realm="ultimate-mcp", resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"` |
| 401 (token did not resolve) | the same plus `error="invalid_token"` |
| `GET /.well-known/oauth-protected-resource/mcp` and `GET /.well-known/oauth-protected-resource` | `{ resource, authorization_servers, bearer_methods_supported: ['header'], scopes_supported, resource_name }`, public, `access-control-allow-origin: *` — mounted by both boots beside `POST /mcp` |
| several endpoints | each serves its own path-inserted document (RFC 9728 §3.1) — `/.well-known/oauth-protected-resource/mcp/admin` for `POST /mcp/admin` — with its own `resource` and `scopes_supported`, and its 401 names that document; the root document stays endpoint #0's |
| origin | `ctx.https` + host as the pipeline resolved them, so a TLS-terminating ingress yields `https://…` |

The authorization server is `mcpAuthorizationServer` (`As of 2026-11`): `@ultimat3/auth`'s
`authorizationServer` ([Auth](Auth#authorization-server)) bound to this endpoint. One call, one
consent page:

```ts
// apps/web/mcp-oauth.ts
import { postgresAuthServerStore } from '@ultimat3/auth';
import type { Actor, PgExecutor } from '@ultimat3/core';
import type { McpScopes } from '@ultimat3/mcp';
import { defineAppMcp, mcpAuthorizationServer } from '@ultimat3/mcp';

declare const executor: PgExecutor;
declare const MCP_SCOPES: McpScopes;             // the scope → tool names map, as above
declare function agentFor(subject: string): Promise<Actor | null>;

export const as = mcpAuthorizationServer({
  issuer: 'https://www.example.com',
  resource: 'https://www.example.com/mcp',
  store: postgresAuthServerStore({ executor }),
  consentPath: '/oauth/consent',
  lifetimes: { accessSeconds: 600, refreshIdleDays: 30 },
  scopes: Object.keys(MCP_SCOPES),
  registration: 'dynamic',                    // omitted: metadata-document client ids only
  actor: (grant) => agentFor(grant.subject),  // per call: a removed member is refused at once
});
export const mcp = defineAppMcp({ include: 'exposed', scopes: MCP_SCOPES, oauth: as.oauth, resolveToken: as.resolveToken });
// apps/web/runtime.ts: routes: [...as.routes]
```

| What | Answer |
|---|---|
| `resource` | every grant binds to it, a request naming none included; `resolveToken` refuses a token bound to anything else, or to nothing |
| `oauth` | `{ authorizationServers: [issuer], resource, scopesSupported: scopes }` for `defineAppMcp` |
| audit | each server decision is one `mcp.auth.<event>` line — `issued`, `refused`, `revoked` at `info`; `code-replayed`, `refresh-replayed`, `grant-disabled` at `warn` |
| the protocol | none of it here: every rule is `authorizationServer`'s, so a hand-written server and plain `oauth:` keep working |

Without `oauth`, the 401 is `Bearer realm="ultimate-mcp"` as before. Bad block:
`X_MCP_OAUTH_INVALID` at definition.

### Per-caller tools and one token across tenants

`As of 2026-11`. Two `defineAppMcp` options, both resolved per request and both behind the same
gates as every other tool:

| Option | What it does | Refusals |
|---|---|---|
| `catalog: (caller) => ({ tools, groups? })` | tools that exist per caller (a tenant's connectors), each a `runtimeTool({ name, description, inputSchema, permission, run })` borrowing a **declared** permission; asked on every `tools/list` and `tools/call`, never cached. Keep the tools you build: a server checks and describes the same `runtimeTool()` value once, and does not merge the same values in the same groups again while it keeps that set: the most recently used ones, up to 40,000 tools, groups and group entries together, and always the latest. With thousands of tools give `inputSchema` as a function, async if it has to read: it is asked once, by the first call that needs that schema (`As of 2027-01`) | `X_MCP_CATALOG_TOOL_DUPLICATE` (a name taken twice), `X_MCP_CATALOG_UNRESOLVED` (the resolver threw, or answered something unservable) — the request fails, never a smaller list |
| `tenant: { arg, resolve, list }` | the token resolves to a person; every call names its tenant under `arg`, stripped before validation; `resolve` builds the call's actor, so policy and tenancy guards see one org per call; `list_tenants` lists them | `X_MCP_TENANT_REQUIRED` (no tenant named — fix `list_tenants({})`), `X_MCP_TENANT_UNRESOLVED` (the lookup failed), a 4xx of your own thrown by `resolve` (told as itself, below), `X_MCP_TENANT_INVALID` (boot: a tool declares the arg) |
| `tenant: { …, discover: 'list_resources' }` | the named tool lists the tenants in place of `list_tenants`, which is then not registered: called with no `arg` it answers `{ tenants, next }` as the person, called with one it is the tool it always was. `list_resources` (surface `'meta'` or `'meta-split'`, never a function) or an ungrouped tool of `tools:` with no `visibleTo` | `X_MCP_TENANT_INVALID` (boot: the name is no such tool); `X_MCP_TENANT_REQUIRED` then points at the discover tool |
| `tenant: { …, optional: ['docs'] }` | the named ungrouped tools run as the person when a call names no tenant, and as the tenant actor when it names one; `tools/list` publishes the arg on them, not as required | `X_MCP_TENANT_INVALID` (boot: a name that is not an ungrouped tool of `tools:`, or the discover tool) |

A tenant the person is not in (`resolve` answers `null`) gets exactly the answer a hidden tool gets,
on the discover and the optional tools too. Only an absent `arg` reaches the tenant list or the
person: a present, unusable one is `X_MCP_TENANT_REQUIRED`.
Another caller's runtime tool is an absent tool. The audit line carries `tenant`.

**`null` hides the tenant, a 4xx of your own refuses it openly** (`As of 2026-12`). `resolve` may throw
a `defineError()` code with a 4xx status other than 404 to a person it has proven to be a member and
who may run nothing now (no paid plan, suspended, locked): the caller reads that code, its cause, its
`callerFix` and declared `meta`, on every call that names the tenant, audited `refused`. Any other
throw stays `X_MCP_TENANT_UNRESOLVED` and tells a remote caller nothing of itself: a plain `Error`, a
5xx, a framework code (`X_NOT_FOUND`, `X_FORBIDDEN`) or a remote service's answer, which code beneath the
lookup raises without knowing the caller, and a 404 of your own, which would tell a tenant that exists
from one that does not. To refuse with one of those, wrap it in your own.

**`tools/list` is person-scoped, and not a promise.** MCP's `tools/list` names no tenant, so `visibleTo` (function form), `can()` and `catalog` run there as the person; `tools/call` runs them as the tenant actor and is authoritative. A tool visible to the person but not the tenant actor is listed and answers as a hidden tool; one visible only through a tenant role or a tenant's catalog row is unlisted and still runs when called by name.

```ts
import { agentActor } from '@ultimat3/core';
import { defineAppMcp, runtimeTool } from '@ultimat3/mcp';

declare function roleIn(personId: string, org: string): Promise<string | undefined>;

defineAppMcp({
  include: 'exposed',
  tenant: {
    arg: 'org',
    resolve: async ({ person, value }) => {
      const role = await roleIn(person.id, value);
      return role === undefined ? null : agentActor({ id: person.id, orgId: value, roles: [role] });
    },
    list: () => [],
  },
  catalog: (caller) => ({
    tools: caller.actor.orgId === undefined ? [] : [
      runtimeTool({
        name: 'org_ping',
        description: 'Ping the acting org. Read-only.',
        inputSchema: { type: 'object', properties: {} },
        permission: 'org:read',
        destructive: false,
        run: ({ ctx }) => ({ org: ctx.actor.orgId }),
      }),
    ],
  }),
});
```

Worked example: Postly's `quote_<plan>` tools and its multi-org token —
`examples/dummy/packages/mcp/src/{quotes,tenants}.ts`, proven over its own endpoint by
`tenant.contract.test.ts`. Full rules: `packages/mcp/README.md`.

### Long tools: `jobTool()` and `job_status`

A tool whose work outlives a client's timeout. `tools: { reindex: jobTool({ job, policy, description, result, input?, jobInput?, resultInput?, inlineMs? }) }` — `resultInput` required beside a `jobInput`.

| Fact | Rule |
|---|---|
| Durable | enqueues at once (`job.as(caller)`); never an in-process promise |
| Input | the tool's `input` (default: the job's); `jobInput(input, ctx)` builds the job's from it and the caller — a member id read off the request, never an argument an agent fills in |
| Result input | `resultInput(jobInput)` builds the `result` query's input from the stored job input (default: unchanged). Beside a `jobInput` it maps **only the keys the result query declares** — the added member id is a key the query refuses: `resultInput: (input) => { const { orgId, postId } = input as { orgId: string; postId: string }; return { orgId, postId }; }` |
| Inline | polls `introspect.job(id)` every 250 ms up to `inlineMs` (default 5,000, ceiling 25,000), honours `ctx.signal`. Also bounded by the poll count, so a clock that does not move still ends the wait. `inlineMs: 0` answers `running` at once — right for a model run |
| Answers | `done` + the `result` query's rows, read **as the caller** · `running` + `poll: { tool: 'job_status', arguments: { jobId } }` · `failed` + the code it was thrown with (`X_INTERNAL` for an uncoded throw, as HTTP answers one), never the row's text |
| `job_status` | projected once beside any job tool; no scope (gated per row); another actor, another org and an unknown id are the same `X_JOB_NOT_FOUND` |
| Dedupe | the job's own `idempotencyKey`: a repeated call attaches to the live run |
| Refused | `X_MCP_JOB_TOOL_INVALID`: not a `job()` handle, `inlineMs` out of range, a driver with no `introspect`, a `jobInput` with no `resultInput` — keep the `jobInput`, add the `resultInput` above |

The reference app's `draftReview` (`examples/dummy/apps/web/mcp-tools.ts`) queues `reviewDraftLater` for the caller's own member (`jobInput`) and reads `postReview` back with `{ orgId, postId }` (`resultInput`); `mcp-tools.contract.test.ts` drives it over the wire.

### Recipes: `docs://recipes/<name>` and the `docs` tool

`defineAppMcp({ recipes: [{ name, title, description, steps: [{ tool, why, example? }], notes? }] })`.

| Fact | Rule |
|---|---|
| Checked at boot | every `step.tool` is one a caller calls on the surface served (`X_MCP_RECIPE_TOOL_UNKNOWN`), every `example` passes its published input, the tenant arg allowed (`X_MCP_RECIPE_EXAMPLE_INVALID`) — all offenders in one boot |
| On a meta surface | a step names a door — `list_resources`, `describe_resource`, `manage_resource` (`'meta'`) or `read_resource` / `write_resource` / `delete_resource` (`'meta-split'`) — or an ungrouped tool such as `docs`. A grouped tool by its own name still boots, as before, and is hidden from a meta caller, who cannot make that call. A door step with a literal `resource` and `action` is checked against that action: absent from the catalog is unknown (unless a per-caller `catalog:` may add it); the wrong split door, or `params` it refuses, is invalid. An address only a per-caller `catalog:` may hold is not resolved when listing (that would run the app's resolver on every `docs` and `resources/list`): such a recipe is listed, and the call itself is still gated. A per-caller `surface` function accepts either spelling |
| Served | an `McpResource` (`text/markdown`, rendered from the structure) and a read-only `docs({ name? })` tool |
| Visibility | only to a caller who can follow every step on the surface served to them: the tool or door, and a door's literal action, visible with its scope; hidden = unknown, byte for byte |
| The prefix | with `recipes:`, `resources:` may not hold `docs://recipes/` (`X_MCP_RECIPE_URI_RESERVED`) |
| Error links | `defineError({ docs: 'docs://recipes/<name>' })` must name a recipe some endpoint serves — `X_MCP_RECIPE_UNKNOWN` at mount; a throw-site link to none is dropped from the render and logged |

**From a markdown folder.** `recipes: await markdownRecipes({ dir: join(import.meta.dir, 'docs') })` reads one `*.md` per recipe and serves its body as written, line ends normalised to LF and outer blank lines trimmed. The file name is the recipe name. `title:`, `description:` and `aliases:` come from `---` frontmatter, else the title and description come from the first `# ` heading and the paragraph under it. A fence tagged `call` holds one step, `tool {"arg": "value"}`, and is checked at boot like any `step.example`. A whole `"<postId>"` value is a placeholder, so any value passes at boot. A `docs://<section>/` link in the text, into a section the recipes serve, that names no recipe is `X_MCP_RECIPE_LINK_DANGLING`; the link's whole path is checked.

**Sections.** A recipe's `section` (default `recipes`) is its URI prefix: `{ name: 'errors', section: 'ref' }` is `docs://ref/errors`. In a markdown folder, one sub-folder level is the section: `ref/errors.md` is `docs://ref/errors`, and `recipes/<name>.md` is the same URI as `<name>.md`. A section, like a name, is lowercase letters and digits in groups joined by single `-` (`ref-v2`; never `-ref`, `ref-` or `ref--v2`), so no section steps out of `docs://<section>/` (`X_MCP_RECIPE_URI_RESERVED`). Every section a declared recipe uses is owned by `recipes:`: a `resources:` URI under it is refused. A body link into a served section must name a recipe; a link to any other `docs://` prefix is not judged. Error links (`defineError({ docs })`) still name `docs://recipes/<name>` only.

| `docsTool:` | Effect |
|---|---|
| `description: '…'` | replaces the `docs` tool's default description |
| `index: 'map'` | `docs({})` answers plain text: `# <section>`, then one `<uri>  <title>` line per recipe, ` (yours)` (or ` (<label>)`) on a caller's own |
| `index: 'json'` (default) | `docs({})` answers `{ recipes: [{ name, title, description, uri, source }] }` |
| `miss: 'closest'` | a `docs({ uri })` / `docs({ name })` miss answers the closest URIs this caller can read and `Full list: docs({})` (on a `tenant:` server with the tenant the call named) instead of `X_MCP_TOOL_UNKNOWN` (default `'error'`) |

**Searching.** `docs({})` lists what this caller can follow. `docs({ name })` and `docs({ uri })` read one recipe; `name` is the bare name in `recipes` and `<section>/<name>` in any other section. `docs({ q })` inlines the best match (`q` at most 1,000 characters, else `X_INPUT_INVALID`; a miss compares its first 16 words, 64 characters each, for the nearest — `As of 2026-11-19`), scoring 3 for each word in the name, title or aliases, 2 in the description and 1 in the body, less where the body holds over 400 different words. A best match of over 16,000 characters is answered by the headings that match and the calls that read the rest (`As of 2027-01`), and a `q` that is an error code by that code's heading, begun and linked where it is over that size itself. `docs({ uri: 'docs://ref/errors#x_resource_busy' })` reads one heading. A caller's own recipe is never cut: `docs({ uri })` and `docs({ name })` answer all of it, and a search that finds one over 16,000 characters names the call that reads it and quotes nothing. On a miss it names the nearest recipes, so a caller with any visible recipe never gets an empty answer. A `docs({ uri })` or `docs({ name })` miss is `X_MCP_TOOL_UNKNOWN` pointing at `docs({})`; with `docsTool: { miss: 'closest' }` it is an answer instead: `No doc at that URI.` (`No doc named "<name>".` for a name), then `Closest:` and up to three URIs this caller can read when any is visible, then `Full list: docs({})`. On a `tenant:` server each of these calls names the tenant the caller's own call named.

**Per caller.** `extraRecipes: (caller) => recipes` adds the caller's own recipes, such as a tenant's runbooks. They are listed as `source: 'caller'` on `docs`, marked ` (yours)` or, when the recipe sets `label` (a runbook another member wrote), ` (<label>)`, and `label` on the JSON row; and on `resources/list` and `resources/read` to that caller only. They may use a section no app recipe uses; another caller reads it as not found, byte for byte. They are not checked at boot. A recipe that names a tool the caller cannot call is not shown.

**Replayed.** In a contract test, `await replayRecipes(server, recipes, { caller, placeholders, sections })` calls every step's example through the real server as `caller` and reads every link into a section `recipes` uses or `sections` names: replaying a subset, `sections` names the server's other sections, else a link into one only the rest use goes unread. Three answers fail it with `X_MCP_RECIPE_EXAMPLE_INVALID`: no such tool, refused arguments, and a policy that refuses that caller. A dangling link fails it with `X_MCP_RECIPE_LINK_DANGLING`. A tool's own refusal (`X_NOT_FOUND` for a sample id) counts as the tool working. The reference app replays its recipes as an org owner: `examples/dummy/packages/mcp/src/recipes-replay.contract.test.ts`.

### Consuming another server: `mcpTools()`

Remote MCP tools as this app's actions — the app's `policy`, rate limit, confirmation gate and manifest row; one tool list for an agent.

| Fact | Rule |
|---|---|
| Declared | `mcpTools({ name, url, auth, allow, policy, lock })` → `tools: Map<remoteName, Action>`, action names `<name>_<tool>`. `policy` is an app `resource:verb` permission, as a hand-written tool takes: the input is the remote's schema, so a predicate over it would decide nothing |
| Reviewed | `allow` is required; `lock` is the committed `tools.lock.json` written by `x mcp lock <name>`; `x mcp lock <name> --check` writes nothing and fails on drift |
| Drift | a missing, re-described or re-shaped tool is `X_MCP_REMOTE_TOOL_CHANGED` — at declaration against the lock, before the first call against the live server |
| Wire | `outbound()` (`dial: 'public'` by default, deadline, size cap `maxBytes`, default 16 MiB); modern era first, then legacy `initialize` + `Mcp-Session-Id`; JSON or SSE answers |
| Era fallback | the legacy handshake only when the first modern call is refused for its era: a `400`/`404`/`405`, JSON-RPC `-32022`/`-32601`/`-32600`/`-32602`, or a body that is no answer. Never on a `429`, `408` or `403`, a refusal of the moment. Concurrent first calls share one handshake; a failed handshake leaves the era undecided, so the next call tries again (`eraRefusal`, `packages/mcp/src/remote-era.ts`, `As of 2026-11`). A `400` whose body is an error only a modern server sends (`-32020` to `-32099`) is that refusal, `meta.rpcCode` |
| Legacy revision | the one the server answered `initialize` with goes out as `mcp-protocol-version` on every later request, the `GET` stream and a cancellation included: a server refuses one it does not know with a `400`. Spoken: `2025-11-25` (offered), `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07`. Any other ends the handshake as `X_MCP_REMOTE_REFUSED`, `meta.failure: 'malformed'`, and the cause names it. A result that names none is taken as the offered one. A test that stands in for a legacy server should refuse an unknown one too, or it hides this |
| Modern headers | `As of 2026-12`. Every request carries the `_meta` a 2026-07-28 server requires. A tool that marks parameters with `x-mcp-header` is called with their values in `Mcp-Param-*` headers, read off the listed schema: `mcpTools()` lists before its first call, and your own `mcpClient()` calls `listTools()` first. Refused for its headers (`-32020`), nothing is sent again; a tool whose marks are illegal is left out of the list and logged (`mcp.remote.tool_excluded`), the others stay. A header is seen by every proxy on the way: that is the server author's choice, and the lock shows it to the reviewer |
| Transport | `fetch` swaps the transport under `outbound()`, in production as in a test. The client keeps the dial screen, deadline, `maxBytes` and redirect refusal: the transport is handed the screened address and `redirect: 'manual'`, and an answer it reached by following a redirect itself is refused (`X_OUTBOUND_TRANSPORT_REDIRECTED` as the source). A transport that dials anywhere else takes the screen over — [Outbound HTTP → transport](Outbound-HTTP#depsfetch-the-transport) |
| Paging | `listTools()` follows `nextCursor` for at most 50 pages; a cursor still open past that is `X_MCP_REMOTE_REFUSED`, `meta.failure: 'malformed'`, never a truncated list. All pages together are at most `listMaxBytes`, 16 MiB by default or `maxBytes` where you set that higher, so a list that fits one answer fits: past it the read stops and `McpRemoteListTooLargeError` is thrown, the same code with `meta.listMaxBytes` and `meta.pages`. Its `callerFix` is written for the person who connected the server; `mcpTools()` takes the option too |
| Cancel | a legacy server hears `notifications/cancelled` for the aborted call's own request id, and only when the request was already sent |
| Answer | text blocks as written; an embedded text resource under its URI; a link as `[resource_link <uri>: <name>]`; an image, audio or a binary resource is named, never pasted |
| Untrusted | the answer arrives as `{ untrusted, isError }`, fenced `<untrusted source="mcp:<name>/<tool>">`, middle-cut past `maxResultChars`; invisible format characters stripped, then every `<` (and full-width `＜`, small `﹤`) written `&lt;` — no spelling of `</untrusted>` survives |
| Exposed | `expose` defaults to `false`: the actions are this app's, not its `/mcp`'s, so `include: 'exposed'` leaves them out; they are declared `agents: true`, so this app's own `agent()`s are offered them anyway. `expose: true` opts one remote server in, and this app's `/mcp` then answers for a third party's tools |
| Re-checked | the live list is held to the lock before the first call, on every `list_changed`, and again once a verdict is `reverifyMs` old (default 3,600,000) — a remote that changes silently is caught within the hour |
| Read-only | only when a reviewer sets `readOnly: true` in the lock — the remote's hint is never trusted |
| Failure | `X_MCP_REMOTE_REFUSED` (502), the cause names the status |

**Five outcomes of a call.** `meta.failure` tells them apart without reading a cause:

| Outcome | What the caller gets |
|---|---|
| success, text only | `{ isError: false, text }`. No `structuredContent` and no output schema is still a success |
| the tool's own `isError: true` | a RESULT `{ isError: true, text }`, handed to the model like any tool result |
| no answer (DNS, connect, deadline) | `X_MCP_REMOTE_REFUSED`, `meta.failure: 'transport'`. After a deadline the cause says that the call may have run. An abort from the caller's own signal passes through as `X_ABORTED` |
| an HTTP status | `X_MCP_REMOTE_REFUSED`, `meta.failure: 'status'`, `meta.status` |
| a JSON-RPC `error` | `X_MCP_REMOTE_REFUSED`, `meta.failure: 'rpc'`, `meta.rpcCode` |
| a body that is no JSON-RPC answer, or a protocol version this client does not speak | `X_MCP_REMOTE_REFUSED`, `meta.failure: 'malformed'` |
| `401` | `X_MCP_REMOTE_AUTH_REQUIRED`, `meta.resourceMetadata` from the `WWW-Authenticate` challenge (RFC 9728) when the server sent one |

**Streaming.** A server may answer any POST as JSON or as `text/event-stream`. The client takes the answer as soon as the message with its own id is in the stream, whether or not the server ends the stream then, and acts on any `notifications/tools/list_changed` that came before it, save in the answer to `initialize`: no list was read before that one. A legacy (2025-era) session also gets one long-lived `GET` stream for the server's own messages. It is opened after `initialize`, detached from the request that opened it, and lives `listenMs` (default 5 minutes) before the next call opens another. A `405` means the server offers no such stream, and the client never asks again. `client.close()` ends it, and so does one event of more than 1,048,576 characters. A modern server is stateless, so its changes ride response streams only. Either way, a change makes the next call re-list and hold the list to the lock again.

**OAuth to the upstream.** `mcpOAuthClient({ clientId, clientName, redirectUri, scopes? })` is the client half of the MCP authorization spec:

1. `begin(serverUrl)` reads the server's RFC 9728 protected-resource document, then its authorization server's RFC 8414 metadata. It answers `{ authorizeUrl, handshake }`, with PKCE S256 from `@ultimat3/auth` and `resource` per RFC 8707.
2. Redirect the person to `authorizeUrl`. Keep `handshake` server-side, in the person's session.
3. On the callback, `exchange(handshake, { code, state }, { iss })` answers `{ accessToken, refreshToken, expiresIn }`. Pass `iss` as `url.searchParams.get('iss')` gives it, `null` included: a server's metadata can name another server's sign-in page, and `iss` tells whose code came back (RFC 9207). Another issuer, or none where the metadata promises one, is refused and the code goes nowhere. Where something else trades the code, ask `mcpIssuerMatches(handshake, iss)` first. `refresh(handshake, refreshToken)` answers the same shape; when the server's answer carries no `refresh_token`, `refresh` answers the one it was passed (RFC 6749 §6), never `null`.
4. Store the tokens per connection. Return the access token from `mcpTools({ auth })`, which is read on every call, so a rotated token is never cached.

`begin` refuses, as `X_MCP_REMOTE_REFUSED`, metadata it cannot trust: a document that is not a URL,
resource metadata naming another resource (RFC 9728 §3.3), authorization-server metadata answering
for another issuer (RFC 8414 §3.3), no PKCE S256, and an `authorization_endpoint` or `token_endpoint`
that is not `https:` — `http:` only on a loopback host (`localhost`, `127.0.0.1`, `[::1]`, RFC 8252). The same rule holds for the server URL and the authorization-server issuer, checked before either's metadata is fetched (`As of 2026-11-19`).
`authorizeUrl` is handed to a person as a link, so a `javascript:` endpoint would run in the app's
origin. `As of 31.15.0`.

`clientId` is the HTTPS URL at which this app serves `metadata()` (a client ID metadata document), or an id the authorization server issued when the app was registered by hand. A `401` mid-session is `X_MCP_REMOTE_AUTH_REQUIRED`: run the handshake again.

**Proved on itself.** `examples/dummy/packages/mcp/src/remote-self.contract.test.ts` points `mcpTools()` at the reference app's own MCP route. It locks the live list, calls `seatReport`, and meets three refusals: the remote policy's `X_FORBIDDEN` as a result, a stolen token as `X_MCP_REMOTE_AUTH_REQUIRED`, and a schema moved since the lock as `X_MCP_REMOTE_TOOL_CHANGED`.

## Three outcomes, deliberately different

Role, scope and policy refuse in three distinguishable ways. The difference is the security property, not an implementation detail.

| Situation | Response | Wire |
|---|---|---|
| The actor's role can never invoke the tool | absent from `tools/list`; a direct call answers ToolNotFound | JSON-RPC `-32601`, message `tool not found: <name> — call tools/list to read the catalog this caller may use`, no `data` at all. The hint is the same sentence on both branches — absent and hidden — so it instructs without saying which |
| A tenant, resource or action in the arguments reaches nothing for this caller | the same not-found; with `defineAppMcp({ notFound: 'result' })` (`As of 2027-01`) a result the model sees, `X_MCP_TOOL_UNKNOWN`, naming the nearest of what `list_resources` shows this caller. Hidden and absent read the same | JSON-RPC `-32601`, or a `result` with `isError: true` |
| The role could invoke it, but the connection's scope does not include it | explicit refusal naming the missing scope | JSON-RPC `-32600`, `data: { code: 'X_MCP_SCOPE_DENIED', scope, fix }` |
| The tool was invoked and the policy denied this input | `X_FORBIDDEN` with the denial reason | a normal `result` with `isError: true` — identical to the HTTP answer for the same call |
| The caller may see and call it, and the arguments fail its published schema | `X_INPUT_INVALID`, each issue addressed by path | a normal `result` with `isError: true` (`As of 22.10`; a `-32602` until then, which clients hide from the model). `-32602` remains for a call that is not one — no `params`, a non-string `name` |
| A `tools/call` argument path exceeds 256 nested objects or arrays (As of 2026-12), and no earlier gate refused the call | `X_INPUT_INVALID` as for any other invalid argument; an unknown or hidden tool, a tenant the caller is not in and a missing scope read their own answer | a normal `result` with `isError: true`, audited once as `invalid-args` with the tenant's actor and the name called. A call routed through a dispatcher is a call of the dispatcher: its arguments are checked before the tool they name is looked up, so that tool's own gates do not answer |

Hidden means hidden: `Forbidden` on a hidden tool is an enumeration oracle — an agent, or an attacker driving one, walks a name list and reads the org's feature set, entity names and internal operations off the difference between "not found" and "forbidden". A scope refusal is the opposite case: a well-behaved client can legitimately fix it, so hiding it would only strand the caller.

| Rule | Detail |
|---|---|
| `visibleTo` takes two forms | a **role allowlist**, or a **predicate over the caller**. A tool that declares neither is visible to everyone |
| Both forms are **fail-closed** | a role list admits only the roles it names, so a caller whose role is not in it — including a caller with no role at all — is refused; a caller with no role sees only tools that declare no `visibleTo` |
| `tools/list` is per connection | answered per caller, never a static catalog |
| Visibility is input-independent | the predicate takes the caller and nothing else — it structurally cannot read call arguments, so existence cannot be probed by varying them |
| Depth is the first argument check | HTTP and stdio count the same way: `params.arguments` is container one; a dispatcher's nested `params` counts, but the outer JSON-RPC wrappers do not. Nothing after it, a hook of yours included, meets a deeper value |
| Gate order, as a caller reads it | tenant → visibility → scope → the policy's actor half → arguments → policy. Scope runs before the policy, so a refusal never depends on evaluating a policy against attacker-supplied input; a caller the policy refuses whatever they send gets the policy's `X_FORBIDDEN` (the tool's `admit`) in place of the refusal of their arguments, so an issue list never describes a tool they may not call; the rest of the policy runs after them |
| Every outcome is audited | one structured log line per `tools/call`: `surface: 'mcp'`, tool name, actor id, outcome. ToolNotFound, scope denials and policy denials log at `warn`, a successful call at `info` — ToolNotFound is `warn` on purpose, because an enumeration attempt is a detectable pattern |
| Audit lines carry no payload | tool name, outcome and error code only — never call arguments, never row data |
| No trusted-tool mode | there is no flag that skips policy evaluation, on any MCP surface |
| The actor cannot exceed the human | the actor is the signed-in user's session; an agent inherits exactly those permissions |

Where the first two outcomes are declared:

| Outcome | Declared | Property |
|---|---|---|
| Hidden (role) | `mcp: { visibleTo: [...] }`, on the action or query itself | `readonly string[]` — a role allowlist. A primitive declares the list form only: a declared fact stays static and serialisable. The predicate form of `McpVisibility` is for a surface that builds its catalog programmatically (`@ultimat3/admin` derives visibility from the actor's admin permissions) and hands `@ultimat3/mcp` a tool directly. Both are fail-closed: an unnamed role — including a caller carrying no role at all — gets ToolNotFound, never Forbidden. A catalog audience, not an authz rule; the primitive's `policy` still decides every call |
| Hidden (prompt) | `visibleTo` on an `McpPrompt` passed to `defineAppMcp({ prompts })` | the same `McpVisibility`, the same fail-closed evaluation: absent from `prompts/list`, and `prompts/get` answers exactly as for a prompt that does not exist (`As of 22.14.0`). Resources take the same field |
| Scope | `scopes:` on `defineAppMcp` | `Readonly<Record<string, readonly string[]>>` — scope name → tool names. A capability of the connection's token, so it is declared once per app rather than beside every primitive. A name the catalog does not contain, or one claimed by two scope entries, refuses at boot: `X_MCP_SCOPE_UNKNOWN`, `X_MCP_SCOPE_CONFLICT` |

Rationale for each: [`docs/architecture/11-ai-surface.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/architecture/11-ai-surface.md).

## Generated facts, hand-written conventions

| Artifact | Author | Contents | Rule |
|---|---|---|---|
| `x.manifest.json` | **generated**, every build | routes, entities, actions, mutators, queries, jobs, tasks, policies, cache tags, MCP tools, budgets, build ID | never hand-edited; drift is a `x verify` failure |
| `openapi.json` | **generated** | HTTP surface from action/query declarations | contract diff in `x verify` |
| `AGENTS.md` | **human-authored**, short | project-specific conventions an agent cannot infer | never generated, never auto-appended |
| `CLAUDE.md` | **human-authored**, short | same, compressed-config style, <600 lines | never generated, never auto-appended |

LLM-generated context files measurably reduce task success. A model writing "here is what this codebase does" produces confident, plausible, partly-wrong prose, and the next agent treats it as ground truth — errors compound and cannot be distinguished from facts. So: facts come from code (structured, verifiable, regenerated every build), conventions come from a human (short, opinionated, stable). Ultimate never generates prose documentation at runtime, and `x new` scaffolds `AGENTS.md` as a terse human-editable stub, not an essay.

## LLM gateway

One typed entry point for model calls — provider-agnostic, observable, cached, evaluated.

```ts
import { t } from '@ultimat3/action';
import { llm, type Prompt } from '@ultimat3/ai';
import { can } from '@ultimat3/policy';

declare module '@ultimat3/core' {
  interface CtxServices {
    readonly posts: {
      publish(id: string): Promise<{ id: string; orgId: string; title: string }>;
      like(id: string): Promise<{ likeCount: number; likedByMe: boolean }>;
      body(id: string): Promise<string>;
    };
  }
}

declare const summarizePrompt: Prompt<{ body: string }>;

export const summarize = llm({
  model: 'claude-sonnet-5-5',
  input:  t.object({ postId: t.uuid }),
  output: t.object({ summary: t.string, tags: t.array(t.string) }),
  prompt: summarizePrompt,                       // versioned artifact
  vars:   async ({ input, ctx }) => ({ body: await ctx.posts.body(input.postId) }),
  cache:  { semantic: { threshold: 0.97, ttl: '7d' } },
  budget: { tokensIn: 8000, costPerCall: { minor: 5, currency: 'USD' } },
  policy: can('post:read'),
});
```

| Feature | Behavior |
|---|---|
| Structured output | `output` schema drives tool-use/JSON mode; a parse failure retries once, then throws `X_LLM_OUTPUT_INVALID` |
| Streaming | `.stream()` on the returned action; policy, budget, cache and span unchanged; the `done` chunk carries the validated value |
| Cost + token accounting | per call, per tenant, per prompt version; exceeding `budget` throws before spending |
| Retries | typed on provider errors; a rate limit waits its `Retry-After`, or backs off when it names none; a content refusal, a 402 and any other request fault do not retry |
| Breaker | one per provider, on by default (`{ failures: 5, cooldownMs: 30_000 }`): a provider whose retries ran out five passes running is skipped, no call and no sleep, until one probe after the cooldown answers; a 400 never opens it. `providerGateway({ breaker: (provider) => breaker({ name: provider.name, failures: 3, cooldownMs: 10_000 }) })` chooses your own, `breaker: 'off'` declines. [Outbound HTTP](Outbound-HTTP#breaker-stop-paying-for-a-dependency-that-is-down) |
| Caching | semantic cache from [Caching and invalidation](Caching-And-Invalidation) |
| Provider prompt caching | the provider keeps a request's stable prefix; on by default for `agent()`, off for `llm()` → [Agents](Agents#provider-prompt-caching) |
| Tracing | one OTel span per call with model, tokens, cache hit, prompt version |
| Fallback | ordered provider list per model; the provider that answered is on the span as `gen_ai.provider.name`, never silent. Across models only through a declared `fallbackModels` chain → [Model fallback](#model-fallback-fallbackmodels). A refusal names a more capable model for the declaration to adopt — never an automatic swap |
| Provider parameters | `providerOptions: { openai: { top_p: 0.9 } }` — one bag per wire, keys screened → [Provider parameters](#provider-parameters-provideroptions) |
| Money | `Money = { minor, currency }` — never a float → [Money](Money) |

**A stream is the same action over a different transport, with one difference that is forced rather than chosen: there is no repair turn.** The non-streaming call retries once on a parse failure; a stream cannot, because the tokens are already on the reader's screen and a second answer is two answers to one question. So a stream yields **unvalidated** text increments plus one final `done` carrying the value that did satisfy `output`, and a schema disagreement is `X_LLM_STREAM_INVALID` naming the non-streaming call as the fix. A structured schema wants the non-streaming call.

**A call that stops early still costs what the provider billed.** Every budget — `tokensPerRun`,
`costPerRun`, the actor and org ceilings — is charged on these paths (`packages/ai/src/gateway.ts`,
`stream-bill.ts`). `As of 31.15.0`:

| The call | Recorded |
|---|---|
| reaches `done` | the provider's own counts |
| a stream abandoned, cut or aborted after its first provider byte | the running usage the wire reported: the prompt from `message_start` (OpenAI-format: estimated) plus the output streamed so far |
| aborted after its request left the process, before any answer (`generate` or `stream`) | the prompt's estimate (`estimateInputTokens`): the provider has read it |
| aborted before the request was sent, or refused by the provider (a 4xx) | nothing: the reservation is released |
| a `done` whose ledger record throws | never booked a second time from the running bill |

**Showing what a model wrote is `Markdown` from `@ultimat3/ui`**, never `innerHTML`: the text is
parsed to a tree and rendered as elements, so a `<script>` or a `javascript:` link in an answer is
text, and a streaming answer re-parses per token while finished blocks keep their nodes. Tool calls
and usage records are `JsonView`; a model's proposed edit against the original is `DiffView`
→ [UI components](UI-Components).

Long or multi-call chains are `job`s with steps, so a model call that fails on step 4 retries step 4 only. See [Jobs and workflows](Jobs-And-Workflows).

### Model fallback: `fallbackModels`

**A second model is asked only when the first fails with a declared class, and only because the
declaration named it** — on `llm()`, on `agent()` (every turn walks the chain; a run's own
`model()` pick is left out of it), or on a raw `GenerateRequest`. `As of 2026-11`.

```ts
import { definePrompt, llm, t } from '@ultimat3/ai';
import { allow } from '@ultimat3/policy';

const digestPrompt = definePrompt<{ postId: string }>({
  id: 'digest',
  version: '1.0.0',
  template: 'Summarise post {{postId}} in one sentence.',
});

export const digest = llm({
  model: 'claude-sonnet-5-5',
  fallbackModels: ['gpt-5.6-terra'], // tried in order; each one registerModel-ed
  providerOptions: { openai: { top_p: 0.9 } }, // read only by a chat-completions provider
  input: t.object({ postId: t.uuid }),
  output: t.object({ summary: t.string }),
  prompt: digestPrompt,
  vars: ({ input }) => ({ postId: input.postId }),
  policy: allow(),
});
```

| Falls over (`MODEL_FALLBACK_ON`) | Read from |
|---|---|
| `rate_limited` | 429 |
| `overloaded` | 529 |
| `timeout` | 408, 504, `ETIMEDOUT` |
| `unavailable` | any other 5xx, a refused or dropped socket, every provider's breaker open |

Never on a 4xx, a refusal, a truncation, a budget refusal, an abort, or a model no provider lists:
each fails the same way on every model. The verdict is reached after the gateway's provider retries
for that model ran out, and only when **every** failure had a class.

| Rule | Detail |
|---|---|
| billed per attempt | each model reserves its own estimate and settles on its own; the run meter (`meteredRun`, `meta.billed`) counts a failed model as an `unsettled` attempt, never as free — also when the chain's last model fails outside the class and that error is thrown as it stands |
| priced per model | a fallback's answer is billed at its own model's rate, never folded into the primary's; `onCall` / `onTurn` name the model that answered |
| one trace | the caller's span is the one parent; each model is an `ai.model.attempt` child with `gen_ai.request.model`, `ultimate.llm.fallback.index` and, on failure, `ultimate.llm.fallback.reason`. A call with no chain opens none |
| visible | `GenerateResult.fallbacks` lists each failed model, its class and cause |
| streams | fall over only before the first chunk reaches the reader; after it, the failure is thrown as it stands |
| the chain | screened before any request: an unregistered id is `X_AI_MODEL_UNKNOWN`, a repeated one `X_AI_REQUEST_INVALID` |
| all fail | one `X_AI_PROVIDER_UNAVAILABLE` naming every model, `a → b` |
| `retry.timeBudgetMs` | one clock for the whole chain, checked before every call after the first — the next provider, the next model; a call that ran out of time does not fall over |
| `Retry-After` | waited whole when it fits your `retry.max` (a minute under the default policy) and the caller's time left, `retry.timeBudgetMs` or the request's own deadline; longer, and the next provider, then the next model, is asked at once. With none left the error carries `retry: 'retry-after'` and `meta.retryAfterSeconds` |

### Provider parameters: `providerOptions`

**A wire parameter the framework does not model passes through one typed bag per wire, screened
key by key before any request.** The keys are the wire's own names. `As of 2026-11`.

| Wire | Keys (`PROVIDER_OPTION_KEYS`) |
|---|---|
| `anthropic` | `metadata` (`{ user_id }`), `service_tier` (`'auto'`, `'standard_only'`) |
| `openai` | `frequency_penalty`, `presence_penalty` (-2 to 2), `top_p` (0 to 1), `user`, `parallel_tool_calls`, `service_tier` (`'auto'`, `'default'`, `'flex'`, `'priority'`) |

An unknown wire, an unknown key, a wrong type or an out-of-range number is `X_AI_REQUEST_INVALID`:
at declaration on `llm()` and `agent()`, in the gateway for a raw `generate`/`stream`, and in each body builder for
a direct provider call. Each provider sends its own wire's bag only, so one request may carry both
when its `fallbackModels` cross formats. The bag is part of the response cache key. A key the
framework sets itself (`temperature`, `seed`, `max_tokens`, `tools`, …) is not in the table.

## Prompt caching on your own endpoint

**An endpoint the built-in table does not name gets no cache mark until its provider declares
one.** A self-hosted or company gateway speaking the OpenAI format says how it is told on its own
provider, never in a process-wide registry: the provider already is the wire and the host. `As of
2026-11`.

```ts
import { openAiProvider } from '@ultimat3/ai';

export const internalProvider = openAiProvider({
  baseUrl: 'https://llm.internal.example/v1',
  models: ['family/large'],
  promptCache: { rules: [{ model: 'family/', marks: 'parts', session: 'x-session-id' }] },
});
```

| Step | What decides the marks for one request |
|---|---|
| 1. the provider's rows | `promptCache.rules`, first match by model-id prefix (`''` is every model) |
| 2. the built-in table | `PROMPT_CACHE_RULES`: any Anthropic Messages endpoint, `openrouter.ai`, `api.openai.com` → [Agents](Agents#provider-prompt-caching) |
| 3. nothing | no mark and no session field: a field a self-hosted server has never heard of can be a 400 |

| Row field | `openAiProvider()` | `anthropicProvider()` |
|---|---|---|
| `marks` | `'parts'` (stable system part + the tail message's last part) or `'none'` | `'blocks'` or `'none'` |
| `session` | `'x-session-id'` header, `'prompt_cache_key'` body field, or `'none'` | `'none'` only |

A row the wire cannot speak — `blocks` on chat-completions, `parts` or a session on the Messages
wire, a row that is not `{ model, marks, session }` — is `X_AI_REQUEST_INVALID` when the provider
is built, never a 400 on every hinted call. The rows only say *how*; *whether* a call asks is still
`promptCache` on the declaration (`agent()` `'auto'`, `llm()` `'off'`), and the budget reserves the
cache-write rate exactly where a mark is sent.

## Agents, hives and agent jobs → [Agents](Agents)

`llm()` is one model call. A **tool-using loop** is `agent()`, and it is the same kind of thing — an action factory, not a ninth primitive. Everything the loop needs is a factory over a primitive already in the vocabulary:

| Factory | Over | Gives you |
|---|---|---|
| `llm()` | `action()` | one model call, streamable, semantically cacheable |
| `agent()` | `action()` | the turn loop: real actions as tools, forced structured output, `maxTurns`, a run budget, `ctx.signal`, `onTurn`. It streams turn by turn over its own route, to any request with `accept: text/event-stream`; the typed client's `.stream(input)` is one reader of that. The action itself has **no `.stream()`** |
| `hive()` | `action()` | one action fanned out over many inputs: bounded concurrency, split-order results, three-way `ok`/`failed`/`skipped` member outcomes |
| `agentJob()` | `job()` | an agent as durable, retried, cancellable queue work — `As of 2026-08` the only way an agent reaches a queue |
| `backfill()` | `job()` | the resumable, paced sweep those run over → [Migrations and backfills](Migrations-And-Backfills) |

A tool is one of two things. A real `action()` carrying `mcp: { expose: true }` — the **same** predicate an external MCP client is filtered by, so an in-app agent and an external one are offered exactly the same catalogue of actions and authorize identically. Or an `inProcessTool({ name, description, input, execute })`: a tool that is this process's alone, with no `mcp` flag, in no MCP catalogue, route or `openapi.json`, running as `ctx.actor` under the agent's own policy → [In-process tools](Agents#in-process-tools). An `agent()` returns an action, so an agent is a tool of another agent with no supervisor primitive anywhere.

A tool in `mcpConfirmations({ tools })` waits for a person on **both** surfaces: `X_MCP_CONFIRMATION_PENDING` over `tools/call`, on a server handed `confirmations` or not, and as an agent's `tool_result`. A name no tool answers to is `X_MCP_CONFIRMATION_TOOL_UNKNOWN` at the `manifest` step. One list, no second option → [A tool that waits for a person](Agents#a-tool-that-waits-for-a-person).

**Quorum and signed decisions** (`As of 2026-11`) are two more options on the same factory, never a second gate:

| Option | What it holds |
|---|---|
| `approvers: ({ args }) => ({ quorum, from })` | N of M distinct approvers matching `'role:<name>'` / `'actor:<id>'`, resolved per call from the validated arguments and stored on the row. The requesting actor never counts (nor an impersonated decider): `X_FORBIDDEN`. One approver counts once. Short of the quorum, the agent's repeat answers `X_MCP_CONFIRMATION_QUORUM_PENDING`, whose `meta.outstanding` names the selectors still able to vote (never the requester or one who already voted); a bar nobody can meet is `X_MCP_CONFIRMATION_QUORUM_INVALID` before a row opens |
| `evidence: { verify }` | every vote carries `signature` over the `signingPayload` the view returns (confirmation id, tool, keyed argument digest), checked by the app's `verify` against keys registered to the approver. A missing or failing one stores no vote; the stored row is re-verified before the call runs, so a row written around the decision runs nothing. Both are `X_MCP_CONFIRMATION_EVIDENCE_INVALID` |

`verifyConfirmationEvidence(row, { evidence, quorum, from, arguments })` is exported so a separate process that executes the action re-checks the stored evidence with public keys alone. `ttlMs` expires a partly approved row like any other; one rejection rejects. The full table: [`@ultimat3/mcp` README](https://github.com/developerz-ai/ultimate/blob/main/packages/mcp/README.md#quorum-and-signed-decisions).

Full reference, including the at-least-once trap that makes every mutating tool's idempotency your obligation: [Agents](Agents).

## Prompts as versioned artifacts

```
apps/web/app/posts/prompts/summarize.v3.md      # the prompt, plain markdown + typed slots
apps/web/app/posts/prompts/summarize.evals.ts   # evals attached to it
```

| Rule | Why |
|---|---|
| A prompt is a file with a version, not a string literal | diffable, reviewable, attributable in traces |
| Editing a prompt requires a version bump | invalidates the semantic cache; keeps A/B honest |
| Slots are typed | a missing variable is a compile error, not a `{{undefined}}` in production |
| **Every prompt has an evals file** — no evals is a `x verify` failure | an unevaluated prompt is untested code |
| Old versions retained | traces stay interpretable; rollback is a config line |

## Vectors and hybrid search

pgvector in the same Postgres. No second datastore.

| Piece | Detail |
|---|---|
| Embeddings | an `Embedder` value, never an entity option: `remoteEmbedder({ name, dimension, baseUrl? })` speaks the `/v1/embeddings` shape (`EMBEDDINGS_API_KEY`), `hashEmbedder()` is the offline default |
| Writing | `indexDocument({ store, embedder, document })` chunks, embeds, upserts and prunes the stale tail; a sweep over many rows is the app's `backfill()` calling it per page |
| Index | HNSW: `postgresVectorStore({ name, dimension }).ddl()` prints the table and both indexes, pasted into a migration by the app |
| Hybrid search | one `query` primitive fusing pgvector cosine + Postgres FTS with Reciprocal Rank Fusion; weights are config. The lexical leg (`searchText`, `hybrid`) matches **any** word of the query, one `phraseto_tsquery` per whitespace-separated word OR-ed, as `memoryVectorStore()` does (`As of 2026-11-19`; before, every word had to match, so a whole question matched nothing). Nothing typed is query syntax: `"quoted phrase"`, `-word` and `or` are plain text, and an identifier the parser splits (`x_vector_drift`) still matches as one phrase |
| Filtering | tenant + policy filters applied **in SQL**, so vector search cannot leak across tenants; a store with no tenant bound, read inside a request acting for an org, is `X_VECTOR_UNSCOPED` — a backfill opts in with `scope: UNSCOPED` |
| HNSW recall | a search returns `k` hits for a small tenant on a large shared table: on pgvector ≥ 0.8 it runs with `hnsw.iterative_scan = relaxed_order`, before that with `hnsw.ef_search` raised to `max(40, k × 10)`, capped at 1,000 — the setting scoped to a read-only transaction the search opens (2–3 round trips), or to the caller's own, put back after (`pg-vector-recall.ts`). Without it pgvector took the 40 nearest rows and filtered afterwards, so a tenant holding a small share of the table got fewer than `k`, often none. `As of 31.15.0` |
| Re-embed | `indexDocument` again: every chunk is embedded on each call, so a job decides when text changed |

## Evals as a test type

`eval` is one of the six test types in [Testing](Testing).

| Aspect | Detail |
|---|---|
| Shape | fixture set + assertions: exact, schema, rubric (LLM judge), or regression-vs-baseline |
| Agents | `defineEval({ agent, cases, tools })` runs the whole loop with each tool a double; an undoubled call is `X_EVAL_TOOL_UNDOUBLED` → [Testing](Testing#evals) |
| Determinism | temperature 0 where possible; judge model and prompt version pinned |
| Gate | `x verify` fails on a score drop beyond the declared tolerance, not on absolute score |
| Cost | reported per run; `x test eval --sample 20` for the fast local loop |
| Output | `--json` with per-case scores, so an agent iterating on a prompt sees which case it broke |

## Branch environments

The surface is `x db branch`, with three verbs. A whole branch environment with a preview URL is **not planned**, `As of 2026-11-16` ([Known gaps](Known-Gaps#open-by-decision)): the rest of a preview is one more container of the app's image with `DATABASE_URL` pointed at the branch, which the platform runs (axiom 7).

```bash
x db branch create feat-new-billing --json
x db branch list --json
x db branch delete feat-new-billing --json
```

| Property | Detail | `As of 2026-08` |
|---|---|---|
| DB | `CREATE DATABASE "<source>_branch_<slug>" TEMPLATE "<source>"` copy-on-write clone — cheap, isolated, disposable. `<slug>` is the name with every character outside `[A-Za-z0-9_]` replaced by `_` — a hyphen is not legal in an unquoted Postgres identifier — so `create feat-new-billing` clones into `myapp_branch_feat_new_billing`. Embedded: a copied `pgdata-<name>` directory, which keeps the name **as typed** | **shipped** |
| Migrations | `db.migrate` applies here, never to the shared dev DB (`X_MCP_NOT_BRANCH_DB`) | **shipped** |
| Preview URL | `http://<name>.localhost:<PORT>`, reported on `data.preview` | **the URL is computed**; nothing routes that subdomain for you |
| Teardown | `x db branch delete <name>` — it may only delete what `list` shows | **shipped** |
| **Build ID scopes the SW** | boot the preview container with its own `BUILD_ID`: the service worker's cache namespaces derive from it (`cacheNamespace(buildId, …)`, `packages/pwa/src/service-worker.ts:201`), so a preview cannot poison prod cache → [PWA and offline](PWA-And-Offline) | **not planned** as a command; an env var on what ships |
| Scoped MCP socket | `x mcp serve --transport http --port <n>` with `DATABASE_URL` naming the branch database: `db.migrate` reads the branch from that database's name | **not planned** as a command; what ships, pointed at the branch |
| Agent use | an agent can migrate, seed, test, and browse a preview without risking anything shared | |

## `--json` everywhere

Every command and every error has a machine-readable form. Same content, different encoding.

```
$ x verify --json
{"ok":false,"checks":[{"name":"budgets","ok":false,"failures":[
  {"route":"site/pricing","metric":"js","actual":"61kb","limit":"40kb",
   "cause":"chart.js via shared/ui/button.tsx",
   "fix":"x fix boundary site/pricing/page.tsx"}]}]}
```

| Surface | Machine form |
|---|---|
| CLI | `--json` on every subcommand |
| Errors | `UltimateError` serializes to `{ code, cause, fix, docs }` |
| HTTP errors | same JSON body, same codes |
| Dev overlay | the identical string a terminal shows |
| MCP | tool errors carry the same code + fix |

## Errors

| Code | Cause | Fix |
|---|---|---|
| `X_MCP_TOOL_UNKNOWN` | no visible tool answers that name (role-hidden and absent are indistinguishable) | `tools/list` to read the catalog this caller may use |
| `X_INPUT_INVALID` | `isError: true`, once the gates before the arguments let the call through, for arguments nested past the depth limit or failing the tool's published `inputSchema` with issues by path | for depth, reduce nesting to at most 256 containers including the arguments root; for schema issues, correct the named fields against `inputSchema` (`tools/list`, or `describe_resource` on the meta surface) and resend |
| `X_MCP_ARGS_INVALID` | not raised on the wire since 22.10 — invalid arguments answer `X_INPUT_INVALID` as a tool result; `McpArgsInvalidError` stays exported | — |
| `X_MCP_SURFACE_OVER_BUDGET` | `assertMcpSurfaceBudget` measured `tools/list`, `list_resources` or `instructions` over the budget declared for them | shorten what it names, group tools behind `surface: 'meta'`, or raise the budget with the measured size and the reason in the same diff |
| `X_MCP_IDEMPOTENCY_KEY_SHADOWED` | an `idempotent: true` action's input declares `idempotencyKey`, the tool argument reserved for the retry key — refused at boot | rename the action's input field |
| `X_MCP_SCOPE_DENIED` | the connection's token does not carry the tool's scope | reconnect with a token whose scopes include the one `cause` names — the app's `resolveToken(token)` is what returns them — or drop that scope from `defineAppMcp({ scopes })`. Scopes are fixed for the life of a connection, so a grant takes effect on the next one. A token's scopes are never widened, so there is no grant verb: issue one with the wider set, `x token create --scopes <a>,<b> --json`, then `x token revoke <old-id>` |
| `X_MCP_SCOPE_UNKNOWN` | `defineAppMcp`'s `scopes:` names a tool the server does not project | spell the name as one of the tools the server actually projects, or drop it from that `scopes` entry |
| `X_MCP_SCOPE_CONFLICT` | two `scopes:` entries claim the same tool | keep the tool under the single scope a token must hold for it, and remove the other entry |
| `X_MCP_QUERY_REJECTED` | `db.query` was not given one read-only statement | send exactly one **read-only** `SELECT`/`WITH`/`EXPLAIN`/`SHOW`/`TABLE`/`VALUES` — a data-modifying CTE is not a read |
| `X_MCP_NOT_BRANCH_DB` | `db.migrate` pointed at a database that is not a branch | `x db branch create <name>   # then retry db.migrate` — point the host at the database the create reported (`DATABASE_URL=…/<source>_branch_<slug>`). The target is read from the database's own name, so a shared one can never pass |
| `X_MCP_PROTOCOL` | malformed envelope, a JSON-RPC **batch** (an array — this server answers one request per message and never walks one), or an unsupported method — a client bug, not an authz outcome | send a JSON-RPC 2.0 body, one request per `POST /mcp` (one per line over stdio); the `-32600` carries `data: { code, fix }` naming which |
| `X_MCP_BODY_TOO_LARGE` | one message over `bodyLimitBytes` (HTTP, `413`) or `lineLimitBytes` (stdio) — on a JSON-RPC `-32600` with `data: { code, cause, fix, limit }` | send less in one message, or raise the cap where the route is built: `mcpHttpRoute({ bodyLimitBytes })` / `defineAppMcp({ bodyLimitBytes })` / `serveStdio({ lineLimitBytes })` |
| `X_MCP_RATE_LIMITED` | this caller spent its per-minute allowance for the request's class ([above](#rate-limits-on-the-http-transport)) | wait out the `Retry-After`, or raise it where the route is built: `mcpHttpRoute({ rateLimits })` / `defineAppMcp({ rateLimits })`. Never `X_RATE_LIMITED`'s buckets — they do not govern this route |
| `X_FORBIDDEN` | the action's policy refused this actor — identical to the HTTP denial | over an app's MCP: the caller's fix — ask the account owner or an administrator for the permission; a retry is refused the same way. As the app's developer: `policies.list` for the permission this tool enforces, then grant it to the actor's role in `apps/web/shared/policies.ts` |
| `X_LLM_OUTPUT_INVALID` | model output failed the `output` schema twice | tighten the prompt or widen the schema; bump the prompt version |
| `X_AGENT_TOOL_UNEXPOSED` | an `agent()` lists an action that is not MCP-exposed and is not an `inProcessTool()` — refused at **declaration** | `inProcessTool({ … })` for a tool only the agent may call, or add `mcp: { expose: true, description }` to the action, or drop it from `tools` |
| `X_AGENT_MAX_TURNS` | an `agent()` used every turn without answering | tell the template when to stop and answer through the respond tool, then bump its version |
| `X_HIVE_EMPTY` | a `hive()` split into zero members | return at least one member input, or guard the call site |
| `X_NOT_IMPLEMENTED` | a remote driver stub was reached | configure the local/PGlite driver, or wait for the release named in `fix` |

Full list: [Error codes](Error-Codes). CLI surface: [CLI reference](CLI-Reference).

## Rules

- One authz system. An MCP call and an HTTP call reach the same `policy` with the same actor resolution.
- One name. A projected tool is called the primitive's export name, verbatim, in `tools/list`, in `scopes:`, in the LLM tool list, in `openapi.json` and in `describe()`. There is no second spelling to derive.
- Exposure is opt-in per action; the projection carries no scope of its own — `defineAppMcp`'s `scopes:` map may still attach one, from outside the primitive.
- Visibility is fail-closed and computed per connection. A hidden tool answers ToolNotFound, never Forbidden.
- Gate order, as a caller reads it: tenant → visibility → scope → the policy's actor half → arguments (their depth first) → policy. Every outcome is audited. There is no trusted-tool mode.
- Write tools are branch-scoped. The dev server is never reachable in `ROLE=web`.
- Facts are generated every build; conventions are hand-written and short.
- Never generate prose documentation at runtime.
- Every command and every error has a `--json` form; budgets throw before spending, in `Money`.
- Every prompt is a versioned file with an evals file.

Source: [`packages/mcp/src`](https://github.com/developerz-ai/ultimate/blob/main/packages/mcp/src)

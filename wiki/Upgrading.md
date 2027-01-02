# Upgrading

**`As of 2026-08`. Semver applies from here.** A breaking change to a documented API needs a major. Every `@ultimat3/*` package moves in lockstep — never mix versions. `x new` declares them at the exact version and `x upgrade` rewrites every pin it moves exact (`20.1.0`, no caret), on purpose — a caret is how `^19.0.0` beside `^19.4.0` came to be mixed, and a range is a silent upgrade that skips the hop's codemods. `x doctor` reports a ranged pin (`X_FRAMEWORK_PIN_RANGE`), naming the exact version to write.

> **From v31, one major per 90 days.** The window, what semver covers, the support window and the security exception: [Stability](Stability). A removal now ships its `@deprecated` alias for at least one minor before a major takes it, so `x upgrade` across one major names no edit a minor did not already warn about. The 30 sections below stay as they are.

**This page walks every major upgrade** — 2.0.0's 33 entries joined it `As of 2026-08`, and `scripts/changelog-check.ts` now refuses a summary row whose section the page does not carry, which is how they were missing for six releases. [`docs/changelog/`](https://github.com/developerz-ai/ultimate/tree/main/docs/changelog) — one file per release, indexed by [`CHANGELOG.md`](https://github.com/developerz-ai/ultimate/blob/main/CHANGELOG.md) — is the source for the majors it still carries, and `git show v<tag>:CHANGELOG.md` for the ones it has archived. The current upgrade table identifies automated codemods. Older tables name the manual edits. **One section per major**, newest first — read the ones between your pin and your target, oldest first.

| From → to | Breaking entries | Read |
|---|---|---|
| 32.x → 33.0.0 | **1** — **Bun 1.5.0 as the floor** | [the `33.0.0` section](#32x--3300-entry-by-entry), in order |
| 31.x → 32.0.0 | **27** — Solid 2 support, stricter verification, signed live cursors, and removals of deprecated entity, realtime and CLI paths | [the `32.0.0` section](#31x--3200-entry-by-entry), in order |
| 30.x → 31.0.0 | **74** — plan 101 final hardening: an `AuthServerStore` with a required `getCode` and a `pollDevice` that takes the client; a drain that abandoned work exits 70; validation issues capped at 100 and causes at 4 KiB; storage keys, header values and revision-pinned reads; one policy gate for action and query; a paged read capped at 500 rows over the wire; a `PreferenceStore` asked once per 500 recipients; remote MCP tools not re-exposed unless opted in; **a `(tenant, pk)` index on every tenant table that needs one `x db gen`**; an `IsrStore` that may answer with a promise; `localhost` no longer admitted by a wildcard `allowHosts`; span exporters installed by subscribing to `span.end` on the one instrumentation bus; an app's own Sentry transport replacing the `SENTRY_DSN` one, local sinks marked; `jobs.queues` defaulting to `['default']`; OpenTelemetry's stable http, messaging and gen_ai span attributes; a `defineStorage` disk that reports on the bus; OTLP logs and the semconv histograms on every boot; db, entity, policy and cache observer slots replaced by bus events; a database span for every statement in production; a bus installed from `runtime.ts`, never a realtime setter; one `ADAPTER_PORTS` table and core installers on `@ultimat3/core/adapter`; a `SecretSource` port for the master key; `realtime.transport`/`urlEnv` removed from `app.config.ts`; job, event-bus, mail, idempotency, meter and notify installers on each package's `./adapter`, swapped from `runtime.ts`; the rate-limit store, auth limiters, TOTP guard and scrape driver installed the same way, `httpServer` taking no store; one core clock for scraping and flags; admin audit sinks typed by core's `AuditSink`; the AI gateway installed only as `aiGateway`, never through `configureAi`; factories with `belongsTo`/`hasMany`, `buildList`/`createList` and a `create()` that answers the stored row; `runtime.syncAuthenticate` removed, every port a `runtime.ts` field and `<app>/packages/db/factories.ts` linted on `unit`; the audit sink, error reporter and KDF gate installed on `./adapter`, `runtime.storage` a `StorageDriver` and the last four ports `runtime.ts` fields; port suites on `@ultimat3/testing/conformance` only; a malformed uuid refused before the statement; a push subscription that always names its person; no memory delivery ledger outside development; the embedder and semantic cache as `runtime.ts` ports, `configureAi` keeping `redact` only; metric exporters subscribing to `metric.export` on the bus; sign-in routes at `/auth/sso/:provider` for OAuth and SAML alike; the raw-CDP launcher imported from `@ultimat3/scraping/cdp` only; no framework mails — an app declares its own; `noopMetricExporter` deleted; `AuditPrimitive` gaining `'job'` for GDPR erases; the storage quarantine flow replaced by the scanner's `hold` verdict; one retry shape, core's `RetryPolicy`, for the AI gateway, realtime redials and job `jitter`; `setLogSink` replaced by `installLogSink`, which answers its release; realtime's `Row` renamed `LiveRow`; `Surface` and `SURFACES` imported from `@ultimat3/core` only; a `SearchIndex` with a required `list` and a `reindex()` that sweeps what the table lost; `defineApi` the one way to register actions and queries; `x g app`/`package` refusing slice flags; a searchable row's version strictly increasing, advanced by a custom store in its own write; a targeted upload grant refused while a scanner is installed; a write-path search document replacing a tombstone; an instant in a key spelled ISO 8601; every package's `.` barrel cut to the app API, ports on `./adapter` | [the `31.0.0` section](#30x--3100-entry-by-entry), in order |
| 29.x → 30.0.0 | **143** — plan 101 (ten waves), issues #990–#999 and two find-and-fix sweeps: a write past its deadline that rolls back, a closed-transaction refusal, a two-release column drop, **same-tenant composite keys that need one `x db gen`**, `upsertAll` overwriting only what it names, every agent and MCP call held by `mcpConfirmations`, `'null'` refused in `cors.origins`, `isr` and `static` that render as nobody, a query-free `isr` key by default, a pool that refuses past `acquireTimeoutMs`, an upload grant bound to its declared size, mail that refuses an unresolved key, a problem document with `retry`, a worker retire on by default, required `StorageDriver`, `JobDriver` and `PoolProfile` members, a `budgets` step that builds before it weighs, no `bin/check` in a new app, `ui`'s Standard Schema copies removed, no vendor link on the default error page, the render brands at `@ultimat3/core/render-node` only, a required `enqueueMany` on every `JobHandle`, `JobsFacade` and `JobDriver`, an outbox relay that claims 500 rows a pass, `'browser'` in `ERROR_SOURCES`, `assets` and `clientErrors` on `AppConfig`, `pwa`'s `retentionPlan` and `retainBuildIds` removed, a `DefineEvalInput` union, `MCP_PROTOCOL_VERSION` deleted, an MCP revision decided per request with `2026-07-28` the newest, a cross-origin `POST /mcp` refused with `'origin-refused'` in `McpAuthRefusal`, `x mcp serve` answering only a loopback Host, a raw `WorkloadToken` payload, a role that refuses a half-loaded app, a query's own MCP tool wording, no `QueryPoll.ms`, an exercise refused outside `bun test`, an accessibility audit on every `e2eTest`, factory values read off each column's declaration, a memory transaction that holds every write inside it, a 21st gate step that runs every primitive with no test written, a finding for an untenanted child of a tenant-owned table, a memory transaction that refuses a write after it ended and runs nested effects at the root's commit, required `failureCapture` and `time` on `AppConfig`, an `x_failures` table in the schema dump, a description on every page `/llms.txt` lists, a required `TimeZoneConfig.detectedCookie`, an MCP resource read handed its caller, a required `DevCapabilities.queryGraph` and `DevSources.mailTemplates`, an exercise step that plans every statement and reds an unindexed read or a loop over rows, an `OpenGraph` that is a hosted `image` or a captured page and never both, a `postgresAuthAdapter()` that reads the ambient client per call, a `refetch()` that returns a promise, 48 more `UI_KEYS` in a module namespace, charts that draw `null` and negative values and refuse a series that does not match its keys, a two-mode `TabsProps`, a command palette that ranks, two more contrast pairs on `bg-soft`, every `mock.module` put back at its file boundary, a static export that writes image variants as files, `/assets` answering only the variants it declares, an island `mount` that must return its disposer, passkey storage on every `AuthAdapter`, a per-call rate limit split from the fixed one, a signed vote in `McpConfirmationStore.decide`, a meter in the manifest and its contract diff, a hand-rolled websocket refused, bad-token counting on every `PushDeviceStore`, exact history images on Postgres, a policy on every multipart part and completion, `LiveHandle.retry`, a Bearer-only CSRF exemption, no `enqueueInTx`, and an event id from `EventLookup.find` | [the `30.0.0` section](#29x--3000-entry-by-entry), in order |
| 28.x → 29.0.0 | **2** — **Bun 1.4.4 as the floor**; a `WORKER_QUEUES` entry the app does not know refuses the worker's boot | [the `29.0.0` section](#28x--2900-entry-by-entry), in order |
| 27.x → 28.0.0 | **2** — **Bun 1.4.3 as the floor**; `@ultimat3/ui/jsx-probe` and its `probe`/`unprobe` removed | [the `28.0.0` section](#27x--2800-entry-by-entry), in order |
| 26.x → 27.0.0 | **2** — `AsyncContext.exit` required; **`/_storage` and `/media` refuse a key outside every `org/<id>/` prefix unless `defineStorage({ shared })` lists its prefix**, and `Storage.isShared` required | [the `27.0.0` section](#26x--2700-entry-by-entry), in order |
| 25.x → 26.0.0 | **6** — an OAuth login that verifies the id token's signature against the provider's published key set by default; Apple out of the OAuth built-ins; `ServerHandle.describe()` deleted; no `api/**/route.ts` file kind; `recover: 'agent'` deleted and scraping at tier 4; one CLI verb per command (`list`, `show`, `delete`) | [the `26.0.0` section](#25x--2600-entry-by-entry), in order |
| 24.x → 25.0.0 | **40** — Bun 1.4.2 as the floor; a closed `app.config.ts` that refuses an undeclared key and every deleted one by name, the locales in `defineCatalogs()`; `assertEnvExample`, `resolveSpeculation` and `normalizeAuditRecord` removed, `AuditRecord.name` / `.primitive` required, every value imported from the package that declares it; one spelling per factory, never `create<Thing>`; one `Page` (`entity`'s `Page` and `storage`'s `ListPage` removed), `http.drainTimeoutMs` and `http.buildIdHeader` removed, a `bearerMount` catch-all; one MCP projection (`toolFrom`), one page shape (`nextCursor`, `hasMore`), a per-action rate limit that is the action's own, a redaction-keeping `IdempotencyStore`, `SQL_*` statements off the barrels, the NATS job driver stub deleted, required `WebhookLedger.isDisabled` and `ChangeEvent.write`; one MCP block in core with `McpExposure` and its `name` removed, `contentHash` removed, a scopes map that names every tool, a required `DigestAppend.appender`; **no model chosen for an app — it registers its own and names one**; a widened `Menu` `aria-controls`, a private `FakeElement.listeners`, offline scrapes that state their robots reason, `nearest` removed, a `--cdp-url` capture that fails closed, a page that may not import a repo, ai's `contentHash` renamed `promptHash`, one meaning per value name, every job ack counted; a per-queue `jobs.concurrency`, the framework's own secrets in `.env.example`, an e2e app that inherits no `DATABASE_URL`; a two-argument `resolveGrants`, `WORKER_QUEUES` as the exact set, a `jobWorker` default of 8 slots, and `ChangeEvent.table` | [the `25.0.0` section](#24x--2500-entry-by-entry), in order |
| 23.x → 24.0.0 | **202** — a calendar check on `t.date`, `t.url` refusing what the parser would cut, plain objects only, a default its own schema must accept, decimal-only coercion, a stricter `defineConfig`, an unknown `LOG_LEVEL` refused, `retry` and `createFlightGate` refusing a bound that is not one, a child context that aborts with its parent, compound credential names redacted, error `meta` under `extra.meta` in the monitor envelope, per-signal OTLP headers, a sampler that ignores a leftover ratio, wildcard host rules that stop at the network edge, an empty cursor secret counted as unset; then tier 1 — `t()` always interpolating, interval crons through both passes of a fall-back hour, exact cron names, `formatRelative` requiring a zone, a transaction that rejects when its body swallowed a failed statement, `X_DB_COMMIT_UNKNOWN`, nested transaction options refused, sibling nested scopes run in turn under a 30 s wait, a `changed-primary-key` drift kind, `introspect()` reporting catalog types, flag expiries that must be ISO; then an `e:<entity>` purge key on every tagged response, WebP-only `responsiveImage()` by default, `promoteAttachment` requiring its policy, a required `StorageDriver.stat()`, an optional `lastModified`, a `get()` ceiling, image variant keys that keep the source extension, `v2` signed URLs that name their disk; then a required `Driver.transactor()`, `dbDrift` leaving entity, a preload ceiling, `assertAllowed` throwing the decision's own code, a 401 for a denial with no actor, a malformed policy decision that denies; then `ctx.peer` behind its own switch, anonymous browser writes held to same-origin, failed sign-ins metered to a 429, health bodies trimmed for strangers, a `max-age` treated as a shared-cache offer, a body refused without a `content-type`, an awaited browser `close()`; then auth — **a sealed MFA secret that needs `x auth seal-mfa` run once**, a retired `x_auth_failures` table, a reservation-shaped `AuthLimiter`, API keys bound to their owner and its grants, `X_MFA_REQUIRED` carrying a challenge, eight more required `AuthAdapter` members, `oauthLogin` requiring `APP_URL`, an e2e `offline()` that rejects when a page refuses the switch; then `compareValues` removed from query, a `.limit()` that bounds every page, a `single` read answering one row over MCP, `admin:*` declared by `defineAdmin()` rather than by import; then `mutator()` requiring `idempotent: true`, a regenerated `openapi.json` and schema dump, idempotent actions and cache busts that settle with the commit, a `manifest` step that fails on a stale `openapi.json`; then jobs — a final-attempt lapse buried instead of re-claimed, `cancel` refusing finished jobs, step writes fenced on the claim, a uuid-only `runId`, an awaited `purgeExpired()`, `x_job_events` swept; then realtime — **three operator steps: `APP_URL` on the `sync` role as the whole origin allow-list, `REPLICA IDENTITY FULL` for channels with params, and a replication connection that refuses a weak password without TLS** — rows revived across the bus, five interfaces with new required members, stricter channel re-authorization, and an offline queue abandoned when the principal changes; then a catch-all route that answers its bare prefix, a zero-length ISR `ttl` refused, `NativeReason` gaining `'unparsable'`, CSS-module classes scoped in selectors only with every scoped name changed once, a positional `CompiledPattern.specificity`, and a notification tap that opens this app only; then ui — two required `ThemeEnv` members, a fixed `theme.defaultMode` that a "System" pick and an OS change no longer override, the deprecated theme inline script removed, a `Popover` trigger whose `aria-controls` can be absent, and file controls that post only the files they accepted; then a required `peek` on every rate-limit store and an address refused on required routes once its failed credentials are spent; then mcp — a 5xx cause hidden from a remote caller, `db.query` refusing SQL run as text, a meta tool without `destructive` listed as a query, list calls held to their whitelist, failed tokens metered per address; then a `send()` that waits for its transaction's commit and one recipient rule on every mail driver; then `x_notify_digests` in the schema dump, queries publishing `input`, a non-finite manifest fact refused, and a dropped NOT NULL default classed as breaking; then ai — an atomic `BudgetStore.take`, a required `Gateway.callLedger(keys)`, **gateway `actor` and `org` ceilings that count every model call's caller**, a 5xx tool cause hidden from the model, `fnv1a` removed and `HashEmbedder` vectors changed, an unknown finish reason read as truncated, an unscoped vector read refused inside an org's request, a required `VectorStore.prune`, `chunk()` owning `source`, and `numericTolerance` refusing a bound that is not one; then testing — a coded `app()` before boot, `assertDeterministic` by canonical form, `frozenClock` announcing its moves, one module instance per island mount; then scraping — a proxy switch in launch args refused, a required browser-level `target()`, a jar-less browser refused, `burnSession` comparing `savedAt`, `maxDrop` held to a fraction, credential-shaped URL redaction, a declared header that replaces the session's, wildcard hosts resolved and pinned, robots redirects screened per hop, and an undated recording read as stale; then admin — a nullable keyset bound, **edit forms that post `_version` and a 409 for a stale edit**, a required `AdminFormProps.version`, a `'stale'` `CrudResult`, creates and updates decided on what they write, tenant-scoped audit screens, actions and batches that commit with their audit entry, `?scope=*` for no scope, and stricter list filters; then a split sitemap's parts under `/sitemaps/`, a permission's declaration site restored with it, then cli — an export directory a build must prove is its own, a static build that fails on a module that does not load, unread build flags refused, a `--dry-run` that is the write plan, generator names and API bindings refused before writing, an unowned path read as root-wide, test discovery anchored at the root, guards and app entry files under `filesize` and `errors`, SEO answers kept an hour, a scaffold pinned to the repository's `solid-js` and typechecking the root program, **a permission only `defineAdmin()` declared refused by the `policy` step**, **an unrecorded `REPLICA IDENTITY FULL` refused by the `drift` step**, and a registry snapshot that carries permission sites; then a handler's own CSP kept beside the app's, `x routes --json` in every route fix, **serving roles that leave the framework schema to `ROLE=migrate`**, decimal-only ports and proxy hops, stored files served as sandboxed downloads, no readiness grace off the listening roles, a replicator ready only while its stream runs, and cli commands that exit 1 on an unknown name or any finding, a `/_x` SQL panel that runs only a same-origin POST from this machine, and stricter `x doctor`, `x jobs`, `x shot`, `x dev`, `x verify merge`, `tests.run`, `x mcp serve` and `x routes`; then `checkErrorCodesThrown` waiving only the codes a list names; then **a chart that renders a NetworkPolicy per role, a bounded `/tmp` and a Secret every role must have**, and a sync listener on its own port at port 0 | [the `24.0.0` section](#23x--2400-entry-by-entry), in order |
| 22.x → 23.0.0 | **66** — an image line that prebuilds the island store, a worker that imports less of the app, a committed schema dump, a stated coverage floor, step deadlines, raw browser requests refused by the gate, a typed-handle repo with `list(limit)` and a generated query with no `orgId` input, admin label keys the `i18n` step now checks, every hand-written job driver and store fenced on its claim, `runJobs` through a real worker, a framework-served admin that replaces the host's pages and now serves the jobs dashboard, an async `AuditLog`, admin writes held to the row scope, and sealed scraping sessions that discard what was stored before | [the `23.0.0` section](#22x--2300-entry-by-entry), in order |
| 21.x → 22.0.0 | **23** — two date readers that refuse a non-ISO string instead of reading it in the host's zone, a `helm` release named after the app, `channel()` requiring a policy, a per-mutation outbox, a `sync` role that refuses to boot with nothing to deliver, boot-owned auth tables, `x shot` on raw CDP with no `puppeteer-core`, `realtime.transport` deciding the bus, and removed exports: `Result`, realtime's `backoffDelay`, the e2e driver's move to `@ultimat3/testing`, `startLiveReplicator` leaving it, unreferenced package internals and 236 of the CLI's, a one-time `x db gen` for a re-stamped schema hash, and a query that filters on a column its loader never selected refusing instead of answering `[]` | [the `22.0.0` section](#21x--2200-entry-by-entry), in order |
| 20.x → 21.0.0 | **27** — `AsyncState`'s import path, `custom(merge)` over rows rather than outputs, realtime's second conflict vocabulary removed, `isSuperseded` widened, one error path for every typed client, the record envelope on actions that return entity rows, the service worker's outbox flush replaced by a message to open tabs, a third client-scope answer, `last-write-wins` refused without a clock, the realtime client rebuilt around one page store and one read hook, Compose requiring `SYNC_URL`, `x verify`'s duration as wall time, and channels served by declaration only. The client data layer, one entry per removed surface | [the `21.0.0` section](#20x--2100-entry-by-entry), in order |
| 19.x → 20.0.0 | **2**, both `@ultimat3/ui` component behaviour and neither a type change — a `DataTable` that keeps its rows while reloading, and a `Button` whose `loading` no longer sets the native `disabled`. Nothing fails to compile; what changes is what a screen does | [the `20.0.0` section](#19x--2000-entry-by-entry), in order |
| 18.x → 19.0.0 | **2**, both from the same hole — the service worker had no build behind it, so the config key that steers it and the route it falls back to both had to move | [the `19.0.0` section](#18x--1900-entry-by-entry), in order |
| 17.x → 18.0.0 | **5** — a runtime floor that was a minor behind what the CLI emits, two PWA config surfaces that had to grow before an app could be installable, a `--json` shape, and one scraping interface | [the `18.0.0` section](#17x--1800-entry-by-entry), in order |
| 16.x → 17.0.0 | **3**, all one sweep — a numeric option that used to accept `NaN` refuses it, at boot or at the call boundary rather than mid-request | [the `17.0.0` section](#16x--1700-entry-by-entry), in order |
| 15.x → 16.0.0 | **1** — `matches(/re/)` refuses a construct the two regex engines read differently, at `entity()` time | [the `16.0.0` section](#15x--1600-entry-by-entry), in order |
| 14.x → 15.0.0 | **1** — `DriftKind` gains a member, so an exhaustive `switch` with no `default` stops compiling | [the `15.0.0` section](#14x--1500-entry-by-entry), in order |
| 13.x → 14.0.0 | **8** — two are security fixes with a behaviour change (a frame verb, a session key), four are types that refused what the runtime already did, and two remove API nothing called | [the `14.0.0` section](#13x--1400-entry-by-entry), in order |
| 12.x → 13.0.0 | **2**, both narrow: a service factory's parameter type, and one deleted `PageLike` member with zero call sites anywhere in the repository | [the `13.0.0` section](#12x--1300-entry-by-entry), in order |
| 11.x → 12.0.0 | **16**, from the widest sweep since 4.0.0 — a keyset defect that dropped rows, a name that reached the DDL unchecked, and eight interfaces that gained a member | [the `12.0.0` section](#11x--1200-entry-by-entry), in order |
| 10.x → 11.0.0 | **7** | [the `11.0.0` section](#10x--1100-entry-by-entry), in order |
| 9.x → 10.0.0 | **19** | [the `10.0.0` section](#9x--1000-entry-by-entry), in order |
| 8.x → 9.0.0 | **5** | [the `9.0.0` section](#8x--900-entry-by-entry), in order |
| 7.x → 8.0.0 | **6** | [the `8.0.0` section](#7x--800-entry-by-entry), in order |
| 6.x → 7.0.0 | **4** | [the `7.0.0` section](#6x--700-entry-by-entry), in order |
| 5.x → 6.0.0 | **7** | [the `6.0.0` section](#5x--600-entry-by-entry), in order |
| 4.x → 5.0.0 | **2**, over six surfaces, each a declaration that promised what the code did not do | [the `5.0.0` section](#410--500-entry-by-entry), in order |
| 3.0.0 → 4.0.0 | **25**, from a sweep that closed every known gap | [the `4.0.0` section](#300--400-entry-by-entry), in order |
| 2.0.0 → 3.0.0 | **10**, all from a five-agent bug sweep | [the `3.0.0` section](#200--300-entry-by-entry), in order |
| 1.x → 2.0.0 | **33** | [the `2.0.0` section](#1x--200-entry-by-entry), in order |
| 11.x → 20.0.0 | **47** | every major section `docs/changelog/` still carries, oldest first |

An entry is a line a release file in `docs/changelog/` marks `BREAKING —`. The count is derived, never curated:

```sh
cat docs/changelog/[0-9]*.md | grep -cE '^(- \*\*|### )BREAKING —'
# 662 As of 2026-12-20 — every RELEASED section (`unreleased.md` is left out), which is the
# sum of every row above whose section docs/changelog/ still carries.
```

How that total is counted, and why the pending notes are left out: the header of [`scripts/changelog-check.ts`](https://github.com/developerz-ai/ultimate/blob/main/scripts/changelog-check.ts).

Each entry changes a surface the table below covers.

> **Move to whatever `latest` is** — only the [footer](_Footer) stamps the number, because a version written into a page goes stale on the next tag. All 32 workspaces resolve at one version — 29 `@ultimat3/*` plus the unscoped `create-ultimate`, `@ultimat3/scraping` and `@ultimat3/flags` included — and every tarball since 3.0.0 was published by the release workflow with a provenance attestation. Resolve before you pin, never take it from this page:

| Check | Command | Answer that means "go" |
|---|---|---|
| what `latest` is | `npm view @ultimat3/core version` | the version you are pinning |
| that a package resolves at it | `npm view @ultimat3/scraping@<version> version` | that version, not `E404` |
| that the tarball is attested | `npm view @ultimat3/core dist.attestations` | a `provenance` object |
| every name that must move together | `bun run scripts/release-workflow.ts --json` | the 30 derived names — check each |

**A hop's gate, handed to CI in part.** `As of 2026-11-19`. A bare `x upgrade --json` runs the full `x verify` and is the default. On a loaded machine, `x upgrade --only <step>[,<step>…] --json` runs the hop's `x verify` on those steps alone — the list `x verify --only` takes, refused the same way — and every other stage of the hop unchanged. It is **not the full gate**, and the report says so: `proof: "verify-only"`, `verify.only[]` the steps run, `verify.notRun[]` the rest, a summary reading `NOT THE FULL GATE`, and `then` naming `x verify --only <the rest> --json`. Commit the hop on a branch and let CI run the rest; the hop is proven when that is green.

```sh
x upgrade --only typecheck,lint --json   # here: two steps, and the hop
# then, in CI on the hop's commit: x verify --only <data.verify.notRun, comma-joined> --json
```

To leave only `unit`, `live` and `e2e` to CI, name every other step: `x help verify` lists them in the gate's order.

## 32.x → 33.0.0, entry by entry

**One entry** — `docs/changelog/33.0.0.md`'s breaking entries in their order, grouped by
package, lowest tier first. No legacy path, no shim; one codemod, `runtime-pin`, for the Bun pins.
**Entry 1 is the whole upgrade for almost every app**: Bun 1.5.0 everywhere your app runs — laptop, CI, image. Each row's line in
`docs/changelog/33.0.0.md` names it as `(#N)` after the dash.

Why 1.5.0 is a floor: the floor names the one patch the release was tested on, and every pin site
moves with CI's (`scripts/bun-pin.test.ts`). The framework drops three 1.4.x workarounds that
1.5.0 makes moot, so it no longer runs on 1.4.x.

### The upgrade, top to bottom

| # | Do | What you see until you do | Entries |
|---|---|---|---|
| 1 | install Bun 1.5.0 (`bun upgrade`, or `curl -fsSL https://bun.sh/install \| bash -s bun-v1.5.0`) and pin it where your app pins Bun: `.bun-version`, `packageManager`, `engines.bun` (`>=1.5.0`), `@types/bun` (`1.5.0`), CI's `setup-bun` `bun-version`, every `oven/bun:` base image (`1.5-alpine` / `1.5-slim`, by digest). `x upgrade` (codemod `runtime-pin`) moves the pins `x new` wrote — every Dockerfile `FROM oven/bun:` onto the scaffold's digest, every workflow `setup-bun` `bun-version:`, `engines.bun`, `.bun-version` and `packageManager` — and reports a pin you chose that is still below 1.5.0, with its diff; one you chose that is already in the 1.5 series or newer is left as you set it. It leaves `@types/bun` alone: every `@ultimat3/*` source typechecks under 1.4.x and 1.5.0 types alike, so moving it is optional and by hand | `X_BUN_VERSION` from `x` and `x doctor` on 1.4.x | 1 |
| 2 | pin every `@ultimat3/*` to the one new version, `bun install` | nothing yet — a mixed install is untested | — |
| 3 | delete a `releasePluginsAfterIsolatedFile()` call from your test preload, if you copied one: it is a no-op now and leaves in a later major | nothing — it installs no hook | — |
| 4 | `x verify` — a route or island over its budget by a few bytes moved with 1.5.0's bundler, not your code: re-measure and raise it by the measured amount, the reason in the same diff | green, or a finding whose `fix:` is the edit | — |
| 5 | read what Bun 1.5.0 itself changed under your code, below: none is Ultimate's, each was met in an app moving to 1.5.0 | a red test or a different string, named below | — |

### What Bun 1.5.0 changes under an app

`As of 2026-12`, measured while moving apps to 1.5.0. Bun's, not Ultimate's: no codemod moves them.

| Change | What you see | Fix |
|---|---|---|
| a process with no live handle whose top-level `await` never settles EXITS (code 13, `Warning: Detected unsettled top-level await`) instead of idling | a child script that holds a lock with `await new Promise(() => {})`, and has no open server, socket or timer, dies at once; a script with a listening server keeps running | keep it alive with a handle: `setInterval(() => {}, 1 << 30)` before the await, only where nothing else holds the loop |
| `spawnSync(...).exitCode` is typed `number \| null` (`@types/bun` 1.5.0) | a typecheck error where it is passed, returned or computed with as a `number`; `exitCode === 0` still typechecks and already reads `null` as a failure | where a `number` is needed, read `null` as a failure: `exitCode ?? 1` |
| `bun build` defaults to a production build | a dev bundle loses its dev-only checks | `--development` where you build for dev |
| `bun test` sets `import.meta.env` (`DEV`, `MODE: 'test'`) | code that branches on it takes a different path under test | branch on your own env value |
| fake timers: `advanceTimersByTime` no longer drains microtasks, and `Date.now` is faked | a test that awaited a timer's promise inside the advance hangs or reads a moved clock | `await` between advances; read time through your `Clock` |
| ICU data: es-CO abbreviates September `sep` (was `sept`) | a snapshot of a formatted date changes | update the expected string |
| `mock.module` re-runs every already-loaded module that imports the mocked one, even indirectly | in one test process, a module that registers on load (`defineMail`, `defineJob`, …) registers twice and throws its duplicate code (`X_MAIL_DUPLICATE`) | test the export directly instead of mocking a dependency of a module that registers on load |

### Entry by entry

Every package (1).

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `engines.bun` `>=1.5.0`, `REQUIRED_BUN`, the scaffold's images | you run any Bun below 1.5.0 anywhere: `x` and `x doctor` refuse it with `X_BUN_VERSION`. Step 1 |

### 33.7.0: not breaking, but you will see it

`As of 2027-01`. A minor: nothing here stops your app booting or compiling. **Migrate before the new
pods start**, as on every deploy: `x_admin_audit` gets two nullable columns and three indexes, each
built `concurrently` on a table past 8 MB, and a new pod in front of the migrate step fails on the missing
column. An app that commits the framework's schema dump runs `x db gen` once.

| What | You see | Do |
|---|---|---|
| a `withTransaction` for one tenant, or under `crossTenant()`, inside one opened for another tenant or for none (**33.7.0**) | it runs as it did. `db.transaction.tenant_changed` says so once for each place in your code (`at`): at `error` with `database.rowSecurity: true`, where Postgres goes on judging by the outer tenant, so an insert is refused with `42501` and an update matches no row and answers as done; at `warn` without. **34.0.0 refuses it in both, `X_DB_TENANT_CHANGED`**, also where the scope only touches tables without a tenant and does what it says today | search the log of a production day for the name. Open the tenant's transaction outermost, its actor installed before it. An admin action's handler runs inside the admin's transaction: declare [`savesAsItGoes`](Admin-Dashboard#what-an-action-saves-and-when) |
| `/admin/audit` and a row's history (**33.7.0**) | each entry says why, and which request it belongs to | an `AuditLog` of your own honours two new `AuditQuery` fields, `requestId` and `unfinished`: one that ignores them draws a short page. It stores `started` and `startId` too: without them a start reads as `Allowed`. And it answers `unfinished: true` on a start that no entry names in `startId`, or `?unfinished=1` is empty |
| an admin batch whose handler throws (**33.7.0**) | a refusal is shown per row in its own words. A fault is logged as `admin.batch.row_fault` and reported, where nothing said it | nothing. Words a caller may not read belong in `meta`, never in a 4xx's cause |
| an admin write refused while the audit log is down (**33.7.0**) | the refusal, where the log's own error stood in its place; `admin.audit.end_lost` and `admin_audit_ends_lost_total` say what the trail lacks | alert on the counter |
| a test with `toMatchObject` that turns red (**33.7.0**) | the message names a `Date`, `Set`, `Map`, `RegExp`, `Error` or function of the expectation that differs, and where it stands. Bun 1.5.0 never compared those, so the assertion passed whatever it said. One that is red for an ordinary key prints Bun's own diff, and was red before | read which side is wrong: the expectation, or the code it was meant to watch. Where the value does not matter, write `expect.any(Date)` |
| a route whose `budget.js` has no room left (**33.7.0**) | the client router is 161 B larger on every `app/` page: `X_BUDGET_EXCEEDED` where that is over | raise the budget by what the finding measured, with the number and the reason above it |
| an `onSessionEvent` listener that takes longer than a minute (**33.7.0**) | it is told again while the first call still runs, six times at most: no answer in a minute counts as a failure | make it bear being told twice, or enqueue a job in it |
| a repository write nobody awaited, or the loser of a `Promise.all`, in a nested transaction that has rolled back (**33.7.0**) | `X_DB_TRANSACTION_CLOSED` also for a write that needs several statements (`insertAll` of many rows, an update judged by `c.satisfies`). On Postgres those were committed with the outer transaction | await the write inside the transaction it belongs to |
| `countBy(column, { where: null })` from code without types (**33.7.0**) | `X_AGGREGATE_UNSUPPORTED`. It counted every row | leave `where` out for no filter |
| an agent with its own `budget` and a deferred tool (**33.7.0**) | with too little left for the turn that would read the answer, the run ends as `X_AI_BUDGET_EXCEEDED` at once and nobody is asked. It waited for the answer, and ended so after it | raise `costPerRun` or `tokensPerRun` if somebody should be asked |
| a warning in the log that names a picture of the web app manifest (**33.7.0**) | an icon, screenshot or shortcut icon under `/assets/` that no file of the build answers. The manifest named it without a word, and the install sheet got a 404 | correct the path in `app.config.ts`, or put the file into `apps/web/site/assets/` |

### 33.6.0: not breaking, but you will see it

| What | You see | Do |
|---|---|---|
| a committed schema dump, in an app with an entity that declares `partitionBy` (**33.6.0**) | `X_SCHEMA_DUMP_DRIFT` until the first `x db gen`, which `x upgrade` runs for you. `04_tables/<table>.sql` loses the `<table>_p<date>` lines of the months the calendar made, their files in `10_policies/` go, and `11_partitions/<table>.sql` comes, with the call that makes them. A partition that a migration names, or that holds something of its own, stays. After that the first of a month changes nothing, unless a migration changes the partition of the day it runs on: that one stays in the dump, and is another one next month. No migration is written for this; an app that has never run `x db gen` on 33.4 or newer gets that release's function first, once, and its dump changes only then | commit `packages/db/schema/`. Two branches that both regenerated it: merge, then `x db gen` |
| `x db reset` and `migratedDatabase()` in such an app (**33.6.0**) | the migrated template is built again on the first use of a day, a few seconds. One made months ago was laid down with its old partitions, and refused every row of today | nothing |
| shipped guard `hardcoded-secret` reads JSON (**33.6.0**) | a credential in a `.json` under `apps/` or `packages/`, a path with `fixture` in it below the app or the package left out, is listed as a warning on `boundaries`, also where `guards/shipped.json` gates the rule. A copy in `guards/` keeps the rule from before until the command of its `X_GUARD_VENDORED` removes it | as for any other: revoke it, `x secrets set <NAME>`, read it from `env` |
| a CI job that caches `*.tsbuildinfo` (**33.6.0**) | `x verify` uses a stored typecheck only for the install it was made against, which `.x/typecheck-install` records. Without that file every run is a cold one | cache `.x/typecheck-install` with it |
| a page that reads `.stream()` of an action, an `llm()` or an `agent()` (**33.6.0**) | left for the browser's back/forward cache, its read fails with `X_ABORTED`, where it went on for nobody. Coming back shows what your `catch` left. A call with an `idempotencyKey` to an action declared `idempotent: true` still runs to its end on the server; an `llm()` and an `agent()` are no such actions | show the call again in that `catch`, as for a connection that broke. Asked again under its key, a keyed one is answered with the output alone and runs no second time; until the first has ended that is `X_IDEMPOTENCY_CONFLICT`. [A page that is left](Actions#a-page-that-is-left-ends-its-streams) |
| `onSessionEvent` listeners, where your own transaction changes a password, disables somebody or renews a session (**33.6.0**) | they are told after the COMMIT, and not at all after a rollback. One that throws is told again and no longer fails the call. Everywhere `rotated` is told after the old session is deleted, where it was told before, and a listener that has not answered after five seconds is waited for no longer: the session ends without it, with `auth.session.listener_slow` in the log | a listener that was meant to stop the write: check before it instead. One that reads the session `from`: read what you keep under that id, the session is gone. One that takes longer than that: enqueue a job in it |
| a route whose `budget.js` has no room left (**33.6.0**) | the client router is 72 B larger on every `app/` page, and an island that calls an action 541 B, for the stream that ends with its page: `X_BUDGET_EXCEEDED` where that is over. Solid 2.0.6, if you take it, is 405 to 886 B more on a page with a Solid island in the reference app | raise the budget by what the finding measured, with the number and the reason above it |
| a script that compares the exit code of `tsc` with `1`, once the app is on TypeScript 7.1 (**33.6.0**) | with `--noEmit`, 7.1.2 exits 2 where 7.0.2 exited 1 for the same error. `x verify` reads only zero or not | compare with `0` |
| a test without Postgres that races two calls for one `lock()` or `lockKey()` (**33.6.0**) | the in-memory driver hands the lock on a little later than 33.5 did, two turns of the promise queue. A first call whose faked outside call answers at once has written its result before the second one reads: `done`, where the test saw `charging`. The lock in Postgres is as it was | hold the first call's outside call until the other one is back: the fake awaits a promise (`Promise.withResolvers()`) that the test resolves after `await second` |

### 33.5.0: not breaking, but you will see it

`As of 2026-12-30`. A minor: nothing here stops your app booting or compiling. Two things first:

1. **Migrate before the new pods start**, as on every deploy. `x_notify_deliveries` and `x_notify_inbox` each get a nullable `tenant_id` and `own_id`, `x_users` gets `session_epoch`, `x_sessions` a nullable `user_epoch` and `x_admin_audit` a nullable `actor_class`, which the migrate step adds; a new pod in front of it fails on the missing column. An app that commits the framework's schema dump runs `x db gen` once.
2. **Alerts on log lines and counters.** A stopped scrape, a cancelled job and a refusal marked with `routineRefusal()` are no errors any more: see the table.

| What | You see | Do |
|---|---|---|
| a notifier that answers the same `key` in two orgs (**33.5.0**) | each org has its own delivery, inbox row and SMS key. The second org's audience was never told. It holds once every pod runs this release, for every key 33.4 left no record of. What 33.4 recorded names no org and counts for all of them: a sent delivery, on every channel, for as long as the ledger keeps it (24 hours by default), an inbox row until it is deleted | nothing. The two releases name a text message differently: one the provider took without its answer arriving, tried again by a pod of the other release, is sent twice, with one org too. Under `tenant: 'none'` the name is the same in both, except for a digest. While pods of both releases run, one org can be told the same notification twice: the first org's attempt on a new pod failed or died, a new pod then told the second org, and that delivery is repeated on an old pod, after a crash before its step was recorded or because the event was enqueued twice. `InboxRow.key` and `InboxRow.notifier` read as your app said them, for every org. SQL of your own on `x_notify_inbox` finds the second org's row under an empty `key`, with `["<notifier>","<org>","<key>"]` in `notifier`: read it through the inbox store, or look for both |
| a digest for a person whose `recipient.to` differs between two orgs, or changed while the window was open (**33.5.0**) | one delivery for each address, holding the events whose own run had it. All of them went to the address of the run that opened the window. An event whose run had no address is skipped, `notify.address_missing` | nothing. A `DigestStore` of your own keeps the `event` it is handed whole: one that rebuilds it from known fields drops the address, and the event goes where it went before |
| a `scoped()` condition whose `value` is `undefined`, such as `actor?.orgId` for somebody in no org, or holds one, `{ org: undefined }` (**33.5.0**) | with `eq`, `in`, `gt`, `gte`, `lt` or `lte`: no row, on every read. `eq` showed the rows whose column is empty on live screens and in memory, and `in: [undefined]` showed them everywhere. `neq` still shows every row that has a value, and logs `policy.scope_no_value` once | you meant the empty rows: write `op: 'is-null'`. For `neq`, write `op: 'is-not-null'` to keep its rows, because the next major shows none |
| one node of a scope or of `andWhereNode()` that holds two things: a condition and an `or`, an `and` beside an `or`, a `via` beside either (**33.5.0**) | the read is refused, `X_POLICY_PREDICATE_NON_ANSWER` from a `scoped()` policy and `X_ENTITY_PREDICATE_NODE_INVALID` from `andWhereNode()`. Only one of the two was read, silently, so rows the other keeps out were answered, another org's included. TypeScript accepts the literal, so nothing said so | one thing a node. Where both must hold: `{ and: [{ column: 'orgId', op: 'eq', value: orgId }, { or: [ … ] }] }`; where either may: `or: [ … ]`. At the top of a scope, two entries of the list say the same as the `and` |
| a password reset or `disableUser` with `postgresAuthAdapter()` (**33.5.0**) | the sessions before it end in the same write. A listener hears one `ended-for-user`, right after it. A sign-in inside a transaction of yours still open at that moment has to be made again | nothing. An adapter of your own, or one that wraps ours, does what it did. While servers of 33.4 still run, somebody whose password changed on a new one and who then signs in on an old one signs in once more. An `insert into x_sessions` of your own sets `user_epoch` to `(select session_epoch from x_users where id = …)`, or its sessions are refused once that person's password, authenticator or disabled state has changed |
| a shared Redis whose value keys carry no build id, `redisTier({ buildId: null })` for example (**33.5.0**) | each tagged entry an earlier release wrote is loaded once more | nothing |
| `lruTier()` full of small answers (**33.5.0**) | fewer entries for the same `maxBytes`, which now counts what holding them costs: 60,000 to 115,000 tiny ones in the default 64 MiB, where a gigabyte of memory went | a hit rate that falls: raise `maxBytes` |
| an alert on `scrape.step.failed`, or on `scrape.failed` at `error` (**33.5.0**) | a failed run is one line, `scrape.failed`, with the step in it; `scrape.step.failed` is `debug`. A run somebody stopped is `info` | alert on `scrape.failed`; `scrape({ failureLogLevels })` sets the level of a code |
| a dashboard on `jobs_total` or `jobs_retried_total`, and a job cancelled while it runs (**33.5.0**) | a cancelled attempt is counted in neither and is no dead letter in the error tracker; `jobs.settle.cancelled` is its line. On Redis, which cannot tell a cancel from a lost lease, it still counts as what its body came to | nothing |
| `job({ onSettled })` that throws on all three tries (**33.5.0**) | it is told once more about 90 s later, with `redriven: true` | a hook that must not run twice after a failure reads `redriven` |
| `x jobs retry` of a run that had been undone (**33.5.0**) | the undone steps run again, whichever step is named; a cancelled run goes forward | nothing: an order whose charge was refunded used to ship |
| `impersonate()` inside `impersonate()` (**33.5.0**) | `onBehalfOf` names the person who started it, where it named the identity in between | a test that pins the second name |
| a test or a script that reads why an environment variable was refused (**33.5.0**) | the text names the rule: `CODE is not a non-empty string matching /^[A-Z]{3}$/`. A `url` variable whose own `pattern` does not match logs `env.unusable`; the next major refuses it | fix the pattern or the value |
| a `live: true` query, or its `scoped()` policy, that compares text with `gt`, `gte`, `lt` or `lte` (**33.5.0**) | `query.live.range_collation`, once | declare the column `collate('C')`, or compare something that is not text |
| a table of the framework's with millions of rows: `x_admin_audit`, `x_notify_inbox`, `x_notify_deliveries`, `x_verifications` (**33.5.0**) | the migrate step adds seven indexes. On a table of 8 MB or more each is built `concurrently`, so writes go on; the step logs `ultimate framework index building` and takes about a second for each million rows. A build that was cut off is dropped and built again by the next migrate step | nothing by hand. The build waits for every transaction that was open before it, so do not deploy during a dump or an hour-long report: the migrate step waits for it to end. `DATABASE_POOLER=transaction` on a command that applies the schema by itself builds as before, and writes wait |
| a write after a Postgres failover (**33.5.0**) | the first one a demoted server refuses makes the pool open new connections, and the next reaches the new primary. Every write was refused until a restart | delete a restart you wired to `25006` |
| a scraper that goes through a proxy with a password (**33.5.0**) | nothing: only the proxy is told the password. Any site that answered 401 was sent it too | change the proxy's password if you scraped sites you do not trust |
| new shipped guard `hardcoded-secret` (**33.5.0**) | a credential known by its issuer's prefix, in the code, a workflow, `docker/`, `.env.development` or `.env.example`, is listed as a warning on `boundaries` with `X_HARDCODED_SECRET`, never its value. A new app fails on it | revoke the value where it was issued, `x secrets set <NAME>`, read it from `env`. A value that is public on purpose: an `allow` row with its `why`. To gate it, add the row under `severity` in `guards/shipped.json`: `{ "severity": { "hardcoded-secret": "error" } }`. An app runs it from the installed CLI: there is no copy for `x upgrade` to migrate |
| a dependency patched with `bun patch`, and the Dockerfile `x new` wrote (**33.5.0**) | the image builds. It failed, because the file's first stage dropped `patches/*.patch` before the install | nothing: the codemod `docker-patches` edits a `docker/Dockerfile` that still has the shipped line; elsewhere add `! -name '*.patch'` beside `! -name '*.tgz'` |
| code that acts on a stream's `tool-call` chunk (**33.5.0**) | the chunk comes just before `done`, and not at all for a turn that was refused or cut | read `stopReason` and `toolCalls` on `done` for those |
| a test that calls `definition.run`, `auth.login`, `auth.validate` or a `RecoveryHook` by that type, with a page of a type of its own (**33.5.0**) | it does not compile: the page these are handed has `popup()`, `dialogs()`, `dialogsDropped()` and `answerDialogs()` for certain. A function typed with `ScrapeRunArgs`, `AuthContext` or `RecoveryAttempt` takes the page it took | type the page `Required<ScrapePage>`, or cast it as before |
| a `recover` hook that tests `instanceof` on an error that is not an `UltimateError`, or reads a field of its own off it, in a scrape with `secrets:` (**33.5.0**) | the error is built again from redacted text: its `name`, `message`, `code` and cause as a line, and no other field | test `failure.name`, or throw an `UltimateError` with what the hook needs in its `meta` |
| a driver, an auth adapter, a transport or a cache tier of your own under a `…Conformance` suite (**33.5.0**) | a `test warning` for what it does not do yet: the `none` hop, `aggregateBy`, `countDistinct`, how long a key lasts. Red with the next major | build what it names |

### 33.4.0: not breaking, but you will see it

`As of 2026-12-25`. A minor: nothing here stops your app booting or compiling. Look at four things first, in this order:

1. **Pages and live screens that can show fewer rows.** Yours when the policy of a `live: true` query reads `row` or holds `scoped(`, or the policy of any query holds `scoped(` inside `and(`. `x queries list --json | jq -r '.data[] | select(.live) | .name + "  " + .capability'` lists the live queries; `grep -rnF 'scoped(' apps packages --include=*.ts` finds the scopes. No such policy: nobody loses a row; how often a live query reads your database changes all the same, in the table below. **Before the upgrade**, [a test names the rows that will be gone](#3340-which-rows-go).
2. **Search content to index again.** Yours when `grep -rnE 'chunkDocument|indexDocument' apps packages --include=*.ts` finds a call. Nothing fails until you do it: the old text is searched, cited and handed to the model as it is.
3. **`x db gen` once, for partitioned tables and for row security.** Yours when `grep -rnF 'partitionBy:' apps packages --include=*.ts` finds an entity, or `app.config.ts` has `database: { rowSecurity: true }`. It is urgent only with `rowSecurity`: there no new partition is made until it has run, and on a database made by Postgres 14 or older every role may create in your schema until then. With `rowSecurity`, run `x doctor` as every role that writes to your tables before you deploy: that migration stops when one of them owns something in the schema.
4. **Tests that look for a button in a command palette.** Yours when `grep -rlE 'CommandPalette' apps packages --include=*.tsx` finds a file: its rows have the role `option` now, so `getByRole('button', …)` finds none.

Then what an app has to do or decide, what may turn a test red, and what you will only see.

| What | You see | Do |
|---|---|---|
| a `live: true` query whose policy reads `row` (**33.4.0**) | its page, its MCP tool, `.page()` and a call on the server leave out the rows the rule refuses, as its live screen always did. A `single: true` one answers 404 for such a row. A row on which the rule throws an error about that row (a `TypeError`, `RangeError`, `SyntaxError`, `URIError`, or a money, date or schema error) is left out, on the live screen too, and the error is logged and reported per query, rule and code or class, `query.policy.rule_threw`, again every ten minutes with how many rows were left out; one such row used to fail the whole subscribe. Any other error still fails the read, and so does a rule that throws on more rows than it lets through: one row without the column a rule reads fails the page of a reader who may see none of the others, so write the rule for such a row too (`row.reviewers?.includes(actor.id) ?? false`). Each page costs one whole read, up to the `.limit()`, and the cache entry is the actor's whatever `cache.scope` says. The rows of a rule that never reads `row`, and of a `sql` that already narrows to what the rule admits, stay as they are | [find the rows](#3340-which-rows-go). To keep one, widen the rule, not the `sql`: the live screen does not show that row today either. You alert on `onGateFailed` for a rule that throws: alert on that log line too |
| a `live: true` query whose policy holds a `can(permission, predicate)` that reads no `row` (**33.4.0**) | the same rows, for more work: nobody can tell that the predicate ignores the row it is handed, so it is asked about each one, a page reads up to the `.limit()`, and the cache entry is the actor's | `canActor(permission, predicate)` where it decides on the actor alone, `canInput(permission, predicate)` where it reads the input too: both from `@ultimat3/policy`. A rule of these and `can(permission)` alone, and no `scoped()`, is asked once for the read: [canInput](Policies-And-Authz#caninputpermission-predicate) |
| a `live: true` query under `scoped(rule, conditions)` (**33.4.0**) | the live screen leaves out the rows the conditions leave out, as the page always did, also when a change takes a row out of them. The window is cut by its `.limit()` before anyone's conditions, so a live screen can hold fewer rows than `.page()` answers. **A person whose scope holds an `or:` group or a `via:` hop, or compares a whole `money()`, `arrayOf()` or `bytes()` column or the order of a `json()` one, gets no live screen at all**: the subscribe is refused with `X_QUERY_SCOPE_UNCOMPOSABLE`, where it was served without the scope | [find the rows](#3340-which-rows-go). To keep one, widen the conditions. For a refused one: read the query with `.page()` (not over a whole money, which a page refuses too, `X_INVARIANT_VIOLATED`), or give it a scope of conditions on columns that hold one value. An admin whose scope is `[]` subscribes as before |
| `scoped()` inside `and()` (**33.4.0**) | a query under it that returns rows, live or not, is narrowed by that scope; a download returns no rows, so none is applied to it. `and()` dropped it, so such a query can answer fewer rows | the search under 1 finds them. Nothing if the narrowing was meant; else take `scoped()` off that clause. Under `or()` and `not()` a scope is still dropped, and `policy.scope_discarded` names the read: scope the outermost policy |
| every `live: true` query (**33.4.0**) | **more reads of your database.** A change that moves a window reads the window again, where the patch used to be cut from the changed row, so a value that `sql` masks, shortens or computes could arrive as it is stored. Count one read per window (one `(query, input)` per org) and per `sync` node that has it open, however many screens show it: ten changes a second to one list, open on three nodes, are at most thirty reads a second. Changes that arrive together share one, a node runs eight at once and four of one query, and a change that moves no window reads nothing; a row that leaves one is a read like any other change. Beside the reads each node asks `select pg_current_snapshot()` when changes arrive, once for all that wait. The screens still get patches | `x queries list --json \| jq -r '.data[] \| select(.live) \| .name'` lists yours. Give each `sql` the index its `.where()` and `.orderBy()` ask for, put in `.where()` what its screens share (the room, the run), and read the database in it, not a cache: [what a change reads](Queries-And-Live-Queries#what-a-change-to-a-live-query-reads). After the deploy the span `live.rerun <query>` counts them. A test that hands a change to a live registry by hand writes the row first; the `subscribe` fixture needs nothing |
| a `live: true` query whose policy reads `input` or `row.id` (**33.4.0**) | on the live screen too the rule reads the input as the query parsed it, defaults filled in and values coerced, and the `id` as the table has it. It was handed the input as sent, and a number `id` as text. An input the query refuses is `X_INPUT_INVALID` before the rule reads it, as over HTTP; somebody who may not subscribe whatever they send is told that first | nothing for a rule that was right over HTTP. One written for the live screen that compares `row.id` with text compares numbers now |
| a query whose `scoped()` policy has a `via:` hop, and whose `from()` function never looks into `window.nodes` nor says `appliesNodes: true` (**33.4.0**) | `X_QUERY_SCOPE_UNCOMPOSABLE` on every read of it, for whoever the hop holds for: its rows were served without that scope. Yours when `grep -rnE '\bvia: ?[[{(]' apps packages --include=*.ts` finds a scope; a query that reads `window.nodes` already is unchanged | in the `from()` function: `(window.nodes ?? []).reduce((chain, node) => chain.andWhereNode(node), <the chain>)`. One that applies them without looking says so: `from(name, provider, { appliesNodes: true })` |
| a rule that reads `row` on a query neither live nor scoped; a rule that reads a column `sql` did not select (**33.4.0**) | one log line each, once per query: `query.policy.row_unasked`, `query.policy.column_unselected`. The rows served do not change. A third, `query.policy.live_scope_after_cut`, names a live query under `scoped()` whose `.limit()` may have left somebody fewer rows than its page has | the line's `fix`: for the first two, until then the rule does not decide what is served |
| content indexed with `indexDocument()` or cut with `chunkDocument()` (**33.4.0**) | what is stored keeps the text the old chunker made: `$19. 99` for `$19.99`, `docs. example. com` for a link, one space for a blank line. A chunk is a slice of your text now. Old and new chunks are found side by side | `indexDocument({ store, embedder, document })` once per document, with the `id` it has: it embeds every chunk again (the embedder bills it), replaces the old ones and removes those left over. A chunk is told by its `metadata.source`, the document's `id`. Where your own `metadata` once held a `source`, old chunks carry that one, and those past the new count stay. Index such an app into an empty store and switch to it: that value may be the `id` of another document, so never remove by it. Many documents: from a `backfill()`. You store chunks yourself: write them again the same way |
| an entity with `partitionBy` (**33.4.0**) | your next `x db gen`, whatever it is for, writes the function `ultimate_maintain_partitions`, once, and leaves the `ultimate_partitions` you have as it is: a comment in the migration holds the line that drops it once every pod runs 33.4.0. A later `x db gen` writes it again when `ahead`, `retain` or the set of partitioned entities changes. Without `database.rowSecurity` that is all. With it, the `partitions()` job goes on failing until that migration has run, now with the command to run in its error, and `partitions()` with `from` is refused there: the error is the line to run as the migrator. A partition another role owns, which the migrator may not alter, fails the job once the due ones are made, and a migration that calls the function, with `X_DB_ROW_SECURITY_DRIFT`. A partition made by hand counts by the range it holds, no longer by its name: it expires when that range ends, and one that has the name of a due period and does not hold all of it is an error (`42P07`), where inserts into that period failed without a word from the job. So is one whose `detach … concurrently` was cut short (`55000`) | `x db gen "partitions"`, commit, `x db migrate`. For a partition of another role, run the `alter table … owner to` the error prints, as a superuser, and the migrate again. Under `42P07`, rename that partition or drop it. Under `55000`, run the two statements the error prints. Under `rowSecurity`, grant `insert` on the table to the role of the worker before the migrate: the function is granted to each role that has it, and refuses one that may not insert into the table it asks about (the job's error is the `grant`). SQL of yours that names a partition names the table instead: a partition alone shows no row and takes none |
| `database: { rowSecurity: true }` on a server where PUBLIC may create in your schema, and any other tool that creates tables or functions there (**33.4.0**) | yours when `psql "$DATABASE_URL" -c "select has_schema_privilege('public', 'public', 'CREATE')"` answers `t` (the first `public` is PUBLIC, the second your schema), as on every database made by Postgres 14 or older. What a role put there could run with the migrator's rights during a migration, and the migrator is under no tenant rule. The migration your next `x db gen` writes, whatever it is for, takes the right from PUBLIC, once; where PUBLIC has none it changes nothing. **The other tool is refused from then on**, `permission denied for schema public`, unless it has a grant of its own. That `x db migrate` waits for the transactions the serving roles have open; one that outlasts the migration's lock timeout and its retries is `X_DB_LOCK_TIMEOUT`, naming the role and its pid | for the other tool first. Its role may have the right by name only where it can insert neither into a table under a policy nor into one of the framework's `x_*` tables, nor gets `insert` by default on the tables the migrator makes, and where no role your app serves with is in it, directly or by another role: as the owner of the schema, `grant create on schema public to <its role>`. Any other, such as an importer, a tool that enqueues jobs, or a role your app's role may `set role` to, serves or hands the right to one that does, and it is what this migration takes away: give the tool a schema of its own and move there what it made, as the next row shows. Then `x db gen "row security"`, commit, `x db migrate`: one run covers the row above as well. Then `x doctor` with the `DATABASE_URL` of a serving role: `X_DB_ROW_SECURITY_BYPASSED` among the warnings, with "may create in schema" in its cause, means that a right to create is still there: PUBLIC's, where your migrator does not own the schema, or one that a role was given by name, which the migration leaves. Its `fix` revokes both kinds, as the owner of the schema |
| `database: { rowSecurity: true }`, and a role that serves owns a table, a function or anything else in your schema (**33.4.0**) | **that same migration stops before a statement of its file runs**, `X_DB_ROW_SECURITY_BYPASSED`, naming each object, and a deploy that migrates first stops with it. PUBLIC keeps the right to create then; it is gone already only where the object was made while the migration ran. Your app's role serves, and it counts as the owner of what belongs to a role it may act as (`set role`). So does another tool's role that may `insert` into a table under a policy, or into one of the framework's `x_*` tables, by a grant to it or to a role it is in, or that gets `insert` by default on the tables the migrator makes (`alter default privileges`): an importer, a form service. One that only reads does not | **before the deploy**, from a checkout on 33.4.0, once per such role: `DATABASE_URL=<its url> bunx x doctor` names each object and prints the lines that hand it over or drop it. The tool's owner moves what is the tool's into a schema of its own, as a superuser: `create schema <tool> authorization <its role>; alter table public.<its table> set schema <tool>; alter role <its role> set search_path = <tool>, public;`, and `alter function … set schema` for a function. If the migration has stopped already: do the same, and run `x db migrate` again |
| `x db gen` after a column or an entity was renamed (**33.4.0**) | a column that left while one of the same type arrived is asked about, with every flag: exit 1, nothing written. `--allow-destructive --rolling-unsafe` dropped the old column and its values unasked | name the migration `rename <old> to <new>` or `drop <old>`: [Renaming a column](Migrations-And-Backfills#renaming-a-column). A renamed entity: `table: '<old name>'` on it; a migration named `rename <old table> to <new table>` drops no table, `--allow-destructive` or not |
| a test that drives a `CommandPalette` (**33.4.0**) | a row is a `<button>` with the role `option` in a `listbox`, and the field is a `combobox`. `getByRole('button', …)` finds no row. Tab no longer stops on the active row: focus stays in the field, and Enter there runs it | ask for `getByRole('option', …)`; press the arrows and Enter in the field |
| an island that refuses an edit in a `@ultimat3/ui` form field (**33.4.0**) | the edit stays in the field. A bound `value` or `checked` was written again when an attribute beside it changed, which put the old one back by accident. A form reset gives the value first drawn, where it emptied the field | write it back in the handler: `event.currentTarget.checked = before` |
| a mounted `SearchableSelect` in a form (**33.4.0**) | its picks are sent by an unseen native `<select multiple>`, no longer by hidden inputs. A `disabled` one sends nothing, as every native control does and as it did with scripting off, and a `required` one is refused in the browser's own words | a test that reads `input[type="hidden"][name="tz"]` reads `select[name="tz"]`. A handler that needs the value of a disabled one takes it from the record, or you leave the control enabled |
| a job with steps side by side, `Promise.all` over `step.run`, `step.sleep` or `step.waitForEvent` (**33.4.0**) | the job goes back to the queue once the steps beside a sleep, a wait or a failure have ended, so one that finished is on the record and does not run again. **A step behind a call of your own that is in no step no longer starts** beside a sleep or a wait: if it asks the question that wait is for, nobody answers and the wait times out. `jobs.step.not-started` names it. One that fails after the sleep or the wait has ended the body is not counted, as before; its error is on the row now (`x jobs show <id> --json`), `jobs.step.failed-unheard` names it, and it runs again when the run wakes. Several sleeps: the run wakes at the earliest | put the call before a step into a `step.run` of its own; put a step that may fail on a line of its own, before the sleep, and declare a `timeout` past the slowest branch. With none the steps get one lease, 30 s; what it cuts runs again at once, and if it is cut again, when the run wakes, and `jobs.step.abandoned` names it. [Steps side by side](Jobs-And-Workflows#steps-side-by-side) |
| a job that races steps, `Promise.race` over `step.waitForEvent`, `step.sleep` or `step.run` (**33.4.0**) | a race between steps answers on every replay what it answered first. It could answer "paid", and after a later sleep of the same job "late". Three races can still change, with every worker upgraded: one whose body catches a step's failure, since that step runs again; one against work that is no step, a timer or a `fetch`; and one with a `step.waitForEvent` whose `schema` refuses the stored event on a replay or takes longer than 30 s to answer. **During the rolling deploy from 33.3.0 such a job that is in flight can still answer differently on its next replay, as it could before** | nothing for a race between steps. In the other three, put the timer or the `fetch` in a step, the `catch` inside the function you hand to `step.run`, so that the step completes, and keep that `schema` free of calls that can stall or change their mind. Where a changed answer would cost you money, let those jobs finish before you deploy: `x jobs list --name <job> --state suspended --json` shows the ones that sleep or wait |
| a job body that goes on after its run was cancelled, timed out or lost its lease (**33.4.0**) | its next step does not start: `X_ABORTED`, before the step's function is called. It ran, and its record was refused | look at each `catch` around a step that takes any failure for the end of the work and then marks a row, sends a mail or calls a service: a deploy that stops the worker is no such end. Open it with `if (isUltimateError(error) && error.code === 'X_ABORTED') throw error;`, with `isUltimateError` from `@ultimat3/core`, and the next attempt goes on from there. Work that has to land all the same goes in `runToCompletion(fn)`, from there too |
| a job with steps side by side inside a `withLock`, a `withLimiter` or under `job({ limiter })` (**33.4.0**) | when one of them fails or sleeps, the place is held until the others have ended; it went back at once. A branch that starts a step after that is refused, `X_ABORTED`: it would run beside the next holder. So is one that a `withLock` or `withLimiter` left behind when it answered, a race's loser or a branch nobody awaits | where every branch has to finish, write inside the call: `const branches = [a(), b()]; await Promise.allSettled(branches); return await Promise.all(branches)`. The second line keeps the place, the third passes a sleep or a failure on: with `allSettled` alone the job completes without its sleep. [Steps side by side](Jobs-And-Workflows#steps-side-by-side) |
| a script or a CI job that names an e2e file to `bun test` (**33.4.0**) | exit 1, `X_TEST_FIXTURE_UNAVAILABLE`, when no test in the file could run for want of a browser. It exited 0, and still does on Windows, and on macOS where the command line can be read two ways. `x test`, `x verify`, a plain `bun test` and one over a directory report a skip as before | `bunx x test e2e --filter <file>`. A script that reads the counts itself sets `ULTIMATE_TEST_COUNTED=1` |
| an e2e test that counts `session.requests()` or `session.sockets()` of a service worker (**33.4.0**) | one line per request, where each open tab added one | stop dividing. [What the two logs hold](Testing#counting-what-the-e2e-browser-sent) |
| an admin action with `batch: { threshold }` whose rule, `rows` scope or handler reads one of the operator's `facts` (**33.4.0**) | past the threshold it is refused, `X_ADMIN_DENIED`: in the request when the batch is admitted by one, else row by row on the worker, audited as a denial, and a chunk whose rows were all refused is a failed `admin.batch` job. The worker answered `undefined` for the fact before. A batch whose rules read no fact runs as it did | `grep -rnF 'threshold:' apps --include=*.ts`, then look for `actorFact(` and `.facts` in the policy, the `rows` scope and the handler of each. `batch: true` on such an action runs it in the request, up to 200 rows at a time; or raise its `threshold`. A service that reads a fact while it is built has the batch refused as well, before anything is queued |
| a seed that `upsert`s with a `null` in `by` (**33.4.0**) | the stored row is updated. Until now each run after a changed value inserted one more and said `updated`. Two first runs at once leave one row too | look for the copies, with the columns of your `by`: `select region, code, count(*), array_agg(id order by id) from plans group by region, code having count(*) > 1`. Then decide which row stays. The seed goes by the lowest id: it keeps that row up to date, and where that one is soft-deleted it writes none of them and says nothing. So make the row that stays the lowest that is left, and undelete it if it is to be live: move what points at the others, then delete those for good. A seed you run in a transaction of your own at REPEATABLE READ or SERIALIZABLE is refused at the first row of such a key, `X_INVARIANT_VIOLATED`: `withTransaction(() => seed.run({ driver }), { isolation: 'read committed' })`. `x db seed` is not concerned, unless your database's default is stricter |
| an eval that scores with `llmJudge()` (**33.4.0**) | only a reply that is a decimal from 0 to 1, and nothing else, is a score. `8/10`, `90%` and `7` each scored a perfect 1 and score 0, so the eval goes red with `X_EVAL_THRESHOLD` | have the judge prompt ask for the bare number, then `ULTIMATE_EVAL_RECORD=1 x test eval`: the recorded baseline was no measurement |
| a `null` or `undefined` inside a list your typed client sends to a query, or `query.url()` mints (**33.4.0**) | the call is rejected with `X_QUERY_INPUT_UNENCODABLE`, naming the member. It was sent as the word `null`, so the read answered other rows than the same call on the server | send it as a member of its own, `{ unowned: true, owners: ['ana'] }`. A call on the server reads the list as before |
| a filter on a `json()` column written with `JSON.stringify(value)` (**33.4.0**) | answered as before, and `entity.json.text_operand` is logged once per column: the next major finds a stored string only | pass the value: `andWhere('settings', 'eq', { theme: 'dark' })`. Both drivers take it now |
| a filter on a `json()` column with a key that is `undefined`, such as an optional field: `contains` with `{ theme, lang: undefined }` (**33.4.0**) | answered as before, without that key, so for more rows than it looks. `entity.json.unset_key` is logged once per column; 34.0.0 refuses it. **An `updateAll()` or `deleteAll()` by a `contains` or a `neq` in which an object lost every key it had, `{ lang: undefined }` or `{ account: { id: undefined } }`, is refused**, `X_WRITE_UNFILTERED`: it reached every object | leave the key out, `{ theme, ...(lang === undefined ? {} : { lang }) }`, or write `null` where JSON's null is meant |
| `or()` when one of its clauses throws (**33.4.0**) | the clauses after it are asked: `or(ownRow, can('post:admin'))` admits an admin to a row `ownRow` throws on. When no clause allows, the error is raised as before | nothing |
| `actor.facts`, beside a query with `cache:` or an `llm()` with a cache kept per actor (**33.4.0**) | the facts are part of the key, so the entries of people who have some are filled anew once. For one whose fact holds a function or a class instance or, all facts together, more than 1,048,576 characters, nothing is kept, and `actor.fact_unrendered` names the fact | put a plain object, list, `Set`, `Map` or `Date` in that fact, or a shorter one |
| a scope or a rule that writes to `actor.facts`, and a request whose `ctx.actor` is replaced while a read of it waits (**33.4.0**) | the read is asked again for the facts as they are then, and always answers for the actor it was admitted for. A scope or a rule that changes the facts every time it is asked, four times over, is refused, `X_QUERY_SCOPE_UNCOMPOSABLE` | `grep -rnE 'facts[^=]*\.(add\|delete\|set\|clear\|push\|splice)\(' apps packages --include=*.ts` finds most writes: move them before the read. To read as somebody else use `.as()`, not a write to `ctx.actor` |
| a machine with 8,320 MB or more to give out, where `x verify` or `x heavy run` queue (**33.4.0**) | 2,496 MB of it are a line of their own for `--short` runs, so everything else shares that much less. `lint` and an app's `typecheck` reserve more than before, so a small machine runs fewer things at once. The top-level figures of `x heavy status --json` are the whole ledger, as before; `data.main` and `data.short` are the two lines | nothing |
| a csv export with exact negative numbers (`decimal()`, `bigint()`) (**33.4.0**) | `-12.50`, where the cell was `'-12.50` | nothing; an importer that strips the `'` reads both |
| an app locale the framework ships in another region, such as `pt` or `pt-PT` (**33.4.0**) | the framework's strings in that language, where they were `⟦ui.dismiss⟧`. The shipped Portuguese is Brazil's | your own catalog wins. A test that asserts the miss asserts the string |
| a workflow that runs the gate over a checkout of one commit or, on a push, over fewer than 100 (**33.4.0**) | advice, and no edit is owed: your gate is as green as before. `x upgrade` and `x doctor` name the file and the job: `contract-diff` has nothing to compare with in a checkout of one commit, and none on a push that is longer than the checkout is deep, so a break of the published contract is green there. The advice goes by the workflow's text and not by the push: a short push over two commits is compared all the same. The workflow `x new` wrote before 33.3.0 is one. A hop that starts on 33.3 or older prints it as a doctor warning, `X_MANIFEST_BREAKING` | to have breaks seen, paste the step the `fix:` prints above the one that runs the gate. Where the checkout has `persist-credentials: false`, that step brings the job's token and needs `gh` on the runner. A workflow that fetches its base, or checks out the whole history, is not named |
| `contract-diff` on a push to the default branch (**33.4.0**) | a push of several commits is compared with the commit it started from, so what the push as a whole takes away is a warning (`steps[].warnings` of `x verify --json`), whichever of its commits did it; only the last commit was compared before. What one commit breaks and a later one of the same push puts back is no warning. `X_MANIFEST_BREAKING` with `not judged` says what could not be read: the checkout holds one commit or does not reach the start of the push, or the manifest there is damaged. The last commit alone is compared then, `not judged as a whole`; where the commit before `HEAD` is not there or holds no manifest that can be read, nothing is, `not judged, nothing was compared`. The step stays green | a break: raise your app's own major, or take the change back. `not judged`: a checkout of one commit gets the line its workflow is missing; a start that was not reached, the fetch of that commit by its name, one a force push took off the branch too. A damaged manifest gets `git show`, to look at the file: no fetch mends it, and the next push is judged by the manifest this one leaves. A line that deepens by a number is a limit again, for a push longer than that; the whole history, `fetch-depth: 0` at the checkout, has none |
| new shipped guard `frozen-clock-limit` (**33.4.0**) | a test that puts an upper limit on `Date.now() - started`, or states it in an error message, is listed, as a warning on `boundaries`, with `X_FROZEN_CLOCK_LIMIT`: the test preload freezes that clock, so the difference is how far the test itself moved it, 0 where it never does, and never the time the work took. A file that moves the clock (`advanceClock`, `clock.advance`, fake timers) is left alone. A new app's `guards/shipped.json` gates it with an `"error"` row | read both ends from `performance.now()`, or call `advanceClock(ms)` and expect the exact value; to gate it, add the row under `severity` in `guards/shipped.json`: `{ "severity": { "frozen-clock-limit": "error" } }`. An app runs it from the installed CLI: there is no copy for `x upgrade` to migrate |
| the shipped guards `fixture-in-image` and `image-excluded-import` read the ignore file of the Dockerfile the app builds from (**33.4.0**) | an app that builds from another Dockerfile than `docker/Dockerfile`, or whose Dockerfile has only the root `.dockerignore`, gets other warnings: those about files its image does not hold are gone, and one about a file it does hold may be new. They report only, unless `guards/shipped.json` says `"error"` | nothing for an app with one Dockerfile. With several, name the one you build in a workflow or a script (`docker build -f <dockerfile>`): a warning that ends on `(judged by …)` could not tell. A copy still in `guards/` keeps the old rule: `x doctor` names it (`X_GUARD_VENDORED`) with the command that removes it |
| `offline: 'precache'` on a `site/` page (**33.4.0**) | nothing changes: every visitor still fetches it ahead, once per locale. A page with params never was: each is kept at its first visit, so it opens offline only once seen, whatever the word says. New pages are written with `'runtime'` | `grep -rn "offline: 'precache'" apps`. Keep it on the offline document and on a page that has to open unvisited; make the others `'runtime'`, and the same word in a `page.test.ts` that pins it. `x build --target static` prints the number of files, before and after |
| the stylesheet, or a framework script, of a surface with no precached page (**33.4.0**) | a first visit no longer fetches it ahead. It is kept when a page first asks for it | nothing. A test of yours that looks for one in the `x-precache-<build>` cache finds it in `x-runtime-<build>`, once a page has asked |
| a page with a live read, a channel or an offline write whose budget is close to its size (**33.4.0**) | the script such pages share, 96.1 kB in 33.3.0, is 100.4 kB in an app that has a `useMutation`, a `useOutbox` or a `useRefusedWrites` in any island, or an island that loads code the build did not make: `X_BUDGET_EXCEEDED` where less than that was left. In an app that has none it is 81.3 kB | set the budget to the figure the `fix:` prints, with the measurement and the reason above it. A page that got lighter keeps its budget, or takes a lower one |
| scripts, stylesheets and icons of the build, served behind a proxy (**33.4.0**) | their `assets` limit is counted by the visitor's address in the memory of each process, no longer by the signed-in person in the shared store. An app that does not know its proxy sees one address for everybody, and one allowance: `429` for a script, and its island waits as long as that answer says | set `TRUSTED_PROXY_HOPS` to the number of proxies before your `web` role ([Configuration](Configuration)). Set already, or no proxy: nothing |
| a page you drive on `x dev` with a browser test or a script of your own (**33.4.0**) | a save reloads it, in the middle of a step too: an open tab refreshes itself once the new code is served. `x verify` and `x test e2e` are not concerned | start the server under test with a build id: `BUILD_ID=still bunx x dev` |
| a test that posts a form as the browser sends it, without the client router, and expects the address of another origin in `Location` (**33.4.0**) | `303` to `/_x/leave?id=<id>`, a page of your origin that leads on by itself: a payment page, an identity provider, an OAuth client's callback. The baseline `form-action 'self'` stopped that redirect after the action had run, so with scripts off the person stayed where they were. A request without a cookie is answered `200` with that page, and no `Location`. `http://localhost` and `http://localhost:3000` are two origins | follow it: a `GET` of the `Location` with the cookie the answer set holds the address. Where the test meant its own origin, give the request the port of `APP_URL` |
| a page file outside `site/` and `app/` (**33.4.0**) | `x routes`, `x manifest` and `x doctor` name it, as `x dev` does: a warning, none of them exits 1 for it. Its address was a 404 before too | run the `mv` the line prints |
| the next slice you generate, and a new `x g sign-in --password` (**33.4.0**) | each input of the form sits in `Field`, the page declares `'104kb'` for the default two columns and a number of its own for columns you name, the tests install a queue in memory, and there is no `ui.tsx` and no card. The sign-in run writes a seed with the first person | nothing: what you generated before keeps its files and its form. A budget of your own stays, and so does `'95kb'`; an older stock one, still as it was generated, is raised by `x upgrade`: `'66kb'` and `'92kb'` to `'104kb'`, and on `/posts` of `--shape offline` `'155kb'`, `'156kb'`, `'157kb'`, `'182kb'` and `'188kb'` to `'204kb'` (`'191kb'` stays) |
| a script that reads what `x` prints (**33.4.0**) | the cause of `X_TYPECHECK_FAILED` counts the errors and quotes the first; the `fix:` of a 404 opens with `x routes --json`; `x i18n check` lists no key as unused that a mounted admin or a framework component draws | match the code, not the sentence |
| the `fix:` of the shipped guards `undeclared-env` and `unzoned-date` (**33.4.0**) | the same findings with another `fix:`. Where the edit is plain it prints a line to paste, with the import it needs, and that line compiles as it is. Elsewhere it says in words what to do: in a file that has a name `env` already, or for a date call whose arguments are more than a locale and a literal. An entry of a `defineEnv` record moves as it is, type and all, and `unzoned-date` keeps the arguments you wrote | nothing. A copy still in `guards/` keeps the old text: `x doctor` names it (`X_GUARD_VENDORED`) with the command that removes it |
| shipped guards (**33.4.0**): `animated-layout-property`, `animated-layout-script`, `bare-error`, `dialog-light-dismiss`, `effect-without-fallback`, `error-declared`, `fixture-in-image`, `focus-visible`, `frozen-clock-limit`, `image-dimensions`, `image-excluded-import`, `internal-href`, `island-mount-clears`, `legacy-jsx-attribute`, `motion-adapter`, `motion-reduced`, `native-confirm`, `raw-breakpoint`, `raw-colour`, `raw-fetch`, `raw-frame-loop`, `raw-interval`, `raw-length`, `raw-motion`, `raw-motion-script`, `raw-shadow`, `raw-z-index`, `repo-await-in-loop`, `repo-raw-sql`, `repo-unbounded`, `semantic-interactive`, `state-colour`, `unawaited-enqueue`, `unbounded-fanout`, `undeclared-env`, `undefined-style-class`, `untranslated-string`, `unzoned-date` | they share blanked source within a `boundaries` run. Findings, warnings and exit status are the same for it | nothing for the installed ones. A copy in `guards/` keeps its own scanner: migrate it with `x upgrade` when crossing 31.28.0, or by the `X_GUARD_VENDORED` fix from `x doctor`. An unedited copy that you remove gives way to the installed rule only where that is on: `"off"` under `severity` in `guards/shipped.json` becomes `"error"` first |
| test services that stay up between runs (**33.4.0**) | nothing turns red. Each is asked every second whether it is healthy, for as long as it runs, and that costs about a tenth of a processor for each service. A new app asks each second only until the service answers, then twice a minute | in `docker/docker-compose.test.yml`: replace `interval: 1s` and the `retries:` of each `healthcheck` by `start_period: 60s`, `start_interval: 1s`, `interval: 30s` and `retries: 3`. Clones and worktrees whose file has the same `name:` share one stack, and two that disagree replace each other's Postgres: change those together, before the next `x verify` in any of them. The next `up -d --wait` starts new, empty services. It needs Docker Engine 25: with an older one Compose refuses the file by name, or ignores the line and `--wait` returns after 30 s |
| a test database that a killed run of 33.3.0 or older left behind (**33.4.0**) | `X_TEST_DB_NOT_OURS`, once for each worker: the clone carries no mark that says the framework made it, and what carries none is no longer dropped | look at the name, then run the line the `fix:` prints, once per worker |

#### 33.4.0: which rows go

Run it on 33.3, once per live query whose policy reads `row` or is `scoped()`, as an ordinary member and with other people's rows in the tables. Only there: once you have upgraded, `rowsThatGo(…).page` is empty, whatever has gone.

```ts
import type { Ctx } from '@ultimat3/core';
import { evaluate } from '@ultimat3/policy';
import { type AnyQuery, kindsOf, matchesFilter, runQuery, sourceFor } from '@ultimat3/query';
import { parseAsync } from '@ultimat3/schema';

/** The rows this person loses: `page` off the page, the MCP tool and a server call, `live` off the live screen. */
export async function rowsThatGo(read: AnyQuery, sent: unknown, ctx: Ctx) {
  const input = await parseAsync(read.input, sent);
  const admits = (row: object, given: unknown): boolean =>
    evaluate(read.policy, { actor: ctx.actor, input: given, row, ctx }).allowed;
  const before = await sourceFor(read, sent, { ctx, unenforced: 'the window before the policy' });
  const under = await sourceFor(read, sent, { ctx, surface: 'live' });
  // The conditions the policy adds: the live screen of 33.4 asks them of each row as it is sent.
  const { entity, filters } = under.shape();
  const scope = filters.slice(before.shape().filters.length);
  const kindOf = kindsOf(entity);
  // The live screen of 33.3 asks the rule alone, with the input as sent and a number in `id` as text.
  const shown = (row: object): boolean => {
    const id: unknown = Reflect.get(row, 'id');
    return admits(typeof id === 'number' ? { ...row, id: String(id) } : row, sent);
  };
  const stays = (row: object): boolean =>
    scope.every((condition) => matchesFilter(row, condition, kindOf)) && admits(row, input);
  const page = await runQuery(read, sent, { ctx });
  const window = await (before.total?.() ?? before).execute();
  return {
    page: page.filter((row) => !admits(row, input)),
    live: window.filter((row) => shown(row) && !stays(row)),
  };
}
```

`expect(await rowsThatGo(liveFeed, input, ctx)).toEqual({ page: [], live: [] })` is green when nothing goes, and names the rows when something does. Two failures are answers too: `X_QUERY_SCOPE_UNCOMPOSABLE` is the refusal this person's live screen gets, and the rule's own error means that it throws on a row. Repair the rule and run this again: 33.4 leaves out a row it throws on, and fails the whole read where it throws on more rows than it lets through, or with an error that is not about the row. Two things it does not see, so read those policies: `scoped()` inside `and()`, which 33.3 drops before anything can ask it; and a scope over a column the rows do not carry, over a whole `money()`, `arrayOf()` or `bytes()`, or over the order of a `json()`: 33.4 refuses that live screen at subscribe.

### 33.3.0: not breaking, but you will see it

`As of 2026-12-24`. A minor: nothing here stops your app compiling or booting. In this order:

1. A framework table of yours holds millions of rows: [build the six indexes ahead](#3330-build-the-six-indexes-ahead).
2. Before the deploy, look at three things: a single sign-on that moves people between orgs, API keys that belong to a person, and operators who type amounts in `/admin`. Each has its row below.
3. `x upgrade`, `x verify`, deploy. Read the gate's warnings for a line that opens with `LEAK`.
4. In the **next** deploy, add the form key to the forms that need one: [One submission per rendered form](Actions#one-submission-per-rendered-form).

What an app has to do or decide comes first, then what may turn a test or a budget red, then what you will only see.

| What | You see | Do |
|---|---|---|
| a query, an action or a mail that shows users out of the framework's `x_users` with no `org_id` in the read | a warning that opens with `LEAK`, first in `x exercise` and in the `exercise` step: `X_TENANT_LEAK` or `X_TENANT_WRITE_CROSSED`, naming `x_users`. Green on 33.x, red on 34.0.0. No app changes colour: a query 33.2.0 called `unproven` still counts toward `exercise.unprovenMax`, whose red now names the leak | add `where org_id = ${ctx.actor.orgId}`, or read through `auth.adapter.listUsersByOrg(orgId)`. A directory every tenant may read on purpose says why in `apps/web/exercise.ts`, `globalUsers: '<why>'` on its entry, which excuses the read and never a write. An entry that is `{ off }` because this could not be judged comes back on |
| **security:** a single sign-on whose `resolveGrants` or `toActor` answers another `orgId` than the account has, or `null` | the person arrives with the `roles` and `scopes` your mapping names and nothing else, and direct `permissions` are cleared. It used to keep whatever the mapping left out. A mapping that names the `orgId` without the `roles` leaves them signed in and able to do nothing until a role is given. With `null`, their API keys that name an org are revoked for good. Not affected: a first sign-in, an account in no org that joins its first, one that stays in its org | name the `roles` whenever you name the `orgId`. The log line `auth.oauth.org_change_cleared_grants` says whom it happened to and which fields. Direct permissions the new org should give: `updatePrivileges` after the sign-in |
| **security:** API keys issued with both a `userId` and an `orgId` | `X_API_KEY_INVALID` while the owner's account is in another org; it works again if they come back. A member removed with `memberInvite.revoke` loses their keys that name an org for good. Not affected: a key with no `userId` (what `x new` and `issueKeyFor` write), and an app that leaves `x_users.org_id` empty | see who it is: `select k.prefix, k.name, u.email from x_api_keys k join x_users u on u.id = k.user_id where k.revoked_at is null and k.org_id <> u.org_id`. Membership in a table of your own: `apiKeyResolver(() => store, { memberOf: async (owner, orgId) => …, grantsOf: (owner, orgId) => … })`, both answering for THAT org. A key that must outlive a person: issue it with no `userId`. You take members out yourself, with `updatePrivileges(auth, id, { orgId: null, … })`: revoke their keys in the same place ([why](Auth#an-api-key-ends-with-its-owners-membership)) |
| a member invite your app accepts for a visitor who is not signed in, when the account at the address never verified it and holds a password, a passkey, a linked provider, a live session or an API key | `X_UNAUTHENTICATED`, and the link still works. Verified accounts, and accounts your app created for the invite with no way to sign in, join as before. What `x g invite` writes asks for a signed-in person already. In a job, a task, a seed, a script or a test's setup it still joins, and logs `auth.member_invite.accepted_without_session` | sign the person in first and pass it: `memberInvite.accept(auth, { orgId, token, userId, session })`. A page that registers a person and accepts in one request signs them in between: [the example](Auth#who-accepts-an-invite-without-a-session). Find your calls: `grep -rnF '.accept(' apps packages --include=*.ts`. Accepting in a job: accept in the request instead, or queue the request's own `ctx.actor.id` and accept as that person, `withChildContext({ actor: userActor({ id: userId }) }, () => memberInvite.accept(auth, { orgId, token, userId }))`. Do not queue the `session`: `accept` rotates it, and a job cannot set the new cookie. An account that holds `scopes` loses them when it joins, or is removed with `memberInvite.revoke`, as roles and permissions already were: grant them again with `updatePrivileges` |
| a money field in an `/admin` form | the box holds `19.99`, not `1999`, and what is typed is read the same way, in the operator's locale. The post says so in `<field>.scale`. A form opened before the deploy and sent after it still means what it showed; one of the new release that reaches an old pod with a changed amount is refused and stores nothing | tell operators who learned to type cents. A test that fills the box types `19.99`. A post of your own with `price=1999` and no `price.scale` is still minor units, whole digits only: `price=25.00` stored 25 cents, and is a 422 now. A page of yours that draws `<AdminForm>` or `<Widget mode="edit">` and reads the post itself reads `<field>.scale` first: a locale there means decimal text for `parseAmount()` |
| your app has the invite pages of `x g invite`, or a form of `x g resource` or `--shape offline` | a double click on Accept joins the org and then locks the person out: they sign in, are back at Accept, and are sent to sign in again. On "Send invite" two mails go out, and the second link kills the first. On Save two rows are stored | three small edits, one of them in the deploy after the upgrade: [the edits](#3330-a-double-click-on-what-the-generators-wrote). `x upgrade` leaves the files alone |
| a form can carry a key (`useFormKey()`) | nothing until a form carries it | upgrade in one deploy and add the hidden field in the next. A pod still on the release before refuses the field as undeclared (`X_INPUT_INVALID`), and the visitor cannot see why; a rollback does the same to every page still open |
| a scraper that clicks or is redirected to a path robots.txt disallows | it still runs, and logs `scrape.robots.disallowed` once per scraper, origin and rule. One more request per origin first reached by a click: its `/robots.txt` | on `scrape()`: `robots: { ignore: '<the written reason this run is permitted>' }`, or stop opening the page. The next major refuses it |
| the CI workflow `x new` wrote before 33.3.0, or one of yours that checks out one commit | `contract-diff` compares the change with itself and is green. 33.3.0 says so in a warning on a pull request and in the step's output on a push. 33.4.0 prints `X_MANIFEST_BREAKING` with `not judged, nothing was compared` and the line to add, on both, and stays green; its `x upgrade` names the workflow | copy the step `if: contains(matrix.only, 'contract-diff')` out of a new app's `.github/workflows/ci.yml` into your `gate` job, before the step that runs `bun run verify --only`. Where your workflow has no such matrix, leave the `if:` out: it is false there and the step never runs. The rest of the step serves a push and a pull request alike, and a private repository. Or one line of your own before `x verify`. On `pull_request`: `git fetch --no-tags --depth=1 origin "+refs/heads/$GITHUB_BASE_REF:refs/remotes/origin/$GITHUB_BASE_REF"`. On `push`, where `GITHUB_BASE_REF` is empty and that line fails: `git fetch --no-tags --deepen=100 origin $(git rev-parse HEAD) '+refs/heads/*:refs/remotes/origin/*' && git remote set-head origin --auto`, whatever your default branch is called. That reaches a push of up to 100 commits. Of a longer one the last commit alone is compared, and the step says `not judged as a whole`; its `fix:` has the line that fetches the commit the push started from. The whole history has none: `fetch-depth: 0` at the checkout, and then `git remote set-head origin --auto` alone. A force push takes its start off the branch, so no depth holds it: the `fix:` fetches that commit by name. From then on a break is red on a pull request and a warning on a push (`steps[].warnings` of `x verify --json`) |
| an s3 disk, and code that catches `X_STORAGE_PUT_FAILED` | a write that got no answer (a dropped connection, a timeout, an endpoint that is down) is `X_STORAGE_WRITE_OUTCOME_UNKNOWN`: the object may be stored | catch both codes. Before writing again, compare `disk.stat(key)` with `meta.sentSize` and `meta.sentEtag` |
| code that catches `X_MONEY_NOT_INTEGER` from `parseAmount()` | an amount too large to hold is `X_MONEY_INPUT_INVALID` | catch that one code. `fromDecimal()` and `fromMinor()` are unchanged |
| an `AuthAdapter` of your own | it compiles and works. The `web` role logs one line at boot naming what is missing. Each method keeps one promise of this release: `replacePasswordHash`, that a password reset is final; `removeFromOrg`, that a removal takes the person's keys with it; `findVerification(purpose, identifier, tokenHash)`, that a wrong invite token learns nothing. `postgresAuthAdapter` and `memoryAuthAdapter` have all three | add them, and honour `updateUser`'s third argument: [the seam](https://github.com/developerz-ai/ultimate/blob/main/packages/auth/README.md#adapter-seam). Over `@ultimat3/db` with a read replica, wrap its reads in `withPrimaryReads` |
| you change a password or disable an account inside a transaction `withTransaction` did not open (`BEGIN` by hand, another library's) | a sign-in that finished beside it keeps its session, as before: the package cannot see that commit | call `revokeUserSessions(auth, userId, reason)` after it has committed, or use `withTransaction` |
| an idempotency store of your own, or one that wraps another | the old behaviour, and forms with a key are not protected (`action.form-key.store-unfit`, logged once) | implement `endLost` and take `leaseMs`; a wrapper passes both on |
| an app that sets `APP_VERSION`, with `REDIS_URL` | the shared cache moves from `x:<APP_VERSION>` to `x:dev`, the build in each value's key. While pods of both releases run, each clears its own copy on the other's broadcast. Old keys expire by ttl | nothing on the way up. A write made after the last 33.2 pod stopped has not cleared that pod's keys, so before a rollback to 33.2 within their ttl: `redis-cli -u "$REDIS_URL" --scan --pattern 'x:<APP_VERSION>:*' \| tr '\n' '\0' \| xargs -0 -r redis-cli -u "$REDIS_URL" UNLINK`. Before you upgrade again within the ttl, the same with `'x:dev:*'` |
| an invariant's `eq()` given a column of another entity, `c.used.eq(whereColumns(orgs).seats)` | logged once per declaration as `entity.invariant.foreign_column`. The CHECK is unchanged: it compares this table's own `seats` | `c.used.eq(c.seats)` for the same rule; a rule over two tables belongs in the action that writes |
| an app that writes, reads or deletes in its own `isrStore` by `isrKey(…)`, or a script that resets a caller in the shared rate limit by its key | in a container a stored page's key ends in `&__x_build=<id>`; a bucket is `rl2:<key>`, `<prefix>:rl2:<key>` in Redis | take a page down with `invalidateTags`, which reaches every build's copy, and a bucket with `store.reset(key)`, unchanged |
| a mail address with no domain, or object metadata outside printable ASCII | `fake.mail.recipient` and `fake.storage.metadata` in the log, in production too. Refused from 34.0.0 | search production's log for both names. Mail: one `local@domain` per entry, `replyTo` left out rather than `''`, `MAIL_FROM="App <no-reply@yourdomain.test>"`. Metadata: `encodeURIComponent(value)` at the `put()`, `decodeURIComponent(value)` where it is read |
| new lines in the log, each once | `env.unusable`: a required variable is only white space, or still `<value>`. `jobs.driver.in-process`: production runs on a memory queue. `webhook.no_timeout`: a `webhook()` declares no `timeout`. `channel.tenant_unchecked`: a channel's policy admitted an actor of another tenant. `cache.value.lossy`: a value no cache tier can store. `jobs.scheduler.key-shared`: two entries of one occurrence share a key, and the second never runs. `scrape.page_timeout.unreadable`: a `pageTimeout` that names no length of time. The next major refuses the first two, `channel.tenant_unchecked`, `cache.value.lossy` and an unreadable `pageTimeout`, and gives `webhook()` a default | set the variable. Drop the queue from `runtime.ts`, or pass `postgresJobDriver({ executor })`. Set a `timeout` below the drain budget (`'10s'`). Compare `actor.orgId` in the policy, or say `allow('public')`. Cache plain data. Put what differs into the job's `idempotencyKey`. Write `'30s'` |
| a job no `defineApi()` lists is enqueued on Postgres or Redis | `X_JOB_UNREGISTERED` at `warn`, once per job and process, naming its file. The work never ran before either. The next major refuses the enqueue | `import '../apps/web/api/index';` in the script that enqueues, or list the job's module under `jobs: [...]` in `apps/web/api/index.ts` |
| a page body that calls `useRecords`, `useRecordChanges`, `usePresence`, `useOutbox` or `useRefusedWrites` | a warning on `budgets`, `X_LIVE_ROUTE_NO_ISLAND`; nothing turns red. The page never showed what the hook reads | move the read into an island: the warning prints the `x g island` command |
| a page with live reads | its framework script is 8.8 kB larger, 3.2 kB gzipped (`As of 2026-12-25`); an island that shows a price, a date or a component is about 5.9 kB smaller, one with a typed call 3.2 kB. A tight `budget.js` may go red with `X_BUDGET_EXCEEDED` | [raise it by the measurement](#3320-raise-a-budget-by-the-measurement) |
| your test Postgres stays up between runs, and your template names carry a hash of the migrations | old templates go by themselves from now on, and `x clean` drops the rest. The ones created before the upgrade carry no mark and stay. A `migrate` that remembers it ran (`done ??= run(url)`) leaves a rebuilt template empty: `relation … does not exist` | have `migrate` do its work on every call. Then, in **every** checkout of the app and before the next `x verify` in any of them: add `shm_size: 256mb` above `tmpfs:` of `postgres` in `docker/docker-compose.test.yml`. The checkouts share one stack, and two that disagree replace each other's Postgres. Then once `x clean --services`; the next `x verify` starts a new, empty one |
| a script that greps `input schema changed` or `output schema changed` out of `x verify` | those texts are gone: each change names its member. Several that were a break are additive now, none the other way | read `steps[].findings[].meta.changes` of the finding `X_MANIFEST_BREAKING` in `x verify --json`: `{ path, detail }` for every change. Decide by the step's `ok`, never by the code: a green step carries it for what 34.0.0 will refuse |
| a client in another language that refuses members it does not know | a member added to an action's output no longer fails `contract-diff`, unless it is the first entity row in it: the body becomes `{ data, records }`, and that is a break | generate that client so that it ignores unknown members, or bump your major yourself when an output grows |
| a committed `x.manifest.json` from before **33.3.0** | nothing at the upgrade: it is not drift. It does not say which answers carry entity rows, so the first change to the output of an action that carries some is a break, as every output change was on 33.2 | `x manifest` right after the upgrade, as a commit of its own on the branch you compare with (`main`), before a pull request changes an output. A pull request that is red with `too old to say` is repaired the same way: merge that file first, not by a major |
| a query that starts or stops answering entity rows or dates, or answers one row instead of a list, or whose rows hold a record (`t.record`) with other values than before | `contract-diff` stays green and prints `X_MANIFEST_BREAKING`: `1 change(s) that @ultimat3 33.x lets pass and 34.0.0 refuses: queries.feed.rows: …` | if a client that is deployed reads it, raise your app's own major with it, or take the change back. `x manifest`, committed, ends the message |
| an `enum` in a union of an action's, a query's or a job's input gains a word | the same message where another variant may take that word, naming both: `"team" added at actions.send.input.to`. A value your callers send already may be read by the other variant and lose a member. In a `t.discriminatedUnion`, or beside `null`, nothing is said | send such a value once and look at what the handler gets. Tag the variants with `t.discriminatedUnion('kind', …)` in your next major: from 34.0.0 the change is red otherwise |
| a container on `ROLE=web` whose boot fails after its server is up | it exits 1, not 0, with one `ultimate boot failed` line that names the error (0 since 27.11). `restart: on-failure`, a pod with `restartPolicy: OnFailure` and an alert on a non-zero exit now act on it | nothing. If such an alert is new, its `ultimate boot failed` line is a failure that was there before |
| an alert or a log search on `ultimate boot failed` | a failure while a container stops is `ultimate stop failed` now, with the same exit code 1. `ultimate boot failed` means the boot alone | match both texts if you want both |
| a committed picture of a list with tick boxes as cards, or of a table whose rows start with a row header | a line fewer under the box, beside it, and under the last header | take the picture again |
| an offline scraping test over `fakeBrowser()`, `fixtureBrowser()` or `queryHtml()` | a test that asserted a value no browser gives goes red. Matches come in document order; an unclosed `<li>`, `<td>`, `<p>` or `<option>` is one element each; `&amp;` is `&`; a `<table>` has its `<tbody>`, so `table > tr` matches nothing; nothing inside `<noscript>` or `<template>` matches; an `<option>` with no `value` answers its text, a `<select>` its first option, a checkbox `on` | take the new value: it is the one production reads. `queryHtml()` on a body the HTTP leg fetched answers the same, in production too: remove your own `.replace('&amp;', '&')`, or text is decoded twice |
| a browser test that plays the server for a **queued** write (`route.fulfill`, a mock service worker) with a bare `200` | the write stays queued: nothing tells that answer from a proxy's | answer with `x-ultimate-replayed: 0`, as the server does. A `fetch` double that returns `new Response()` needs nothing, nor does an online write. A test that fails a write's `fetch` and waits 15 s sees it sent again: `resetPageRealtime()` between cases ends that |
| text of `formatRelative()`, `<RelativeTime>` or the admin's `relative-time` column that a test or a snapshot asserts | the most common change: 65 % of the dates 7 to 13 days away read `in 1 week` where they read `next week`, and `1 week ago` for `last week`. "Next" and "last" are said only where the calendar agrees, for weeks, months and years. Under 24 hours `formatRelative()` is unchanged, and `<RelativeTime>` no longer rounds up: 59 minutes and 36 seconds is `59 minutes ago`, where it was `1 hour ago` | update the text. The rule is one table in the [README of `@ultimat3/time`](https://github.com/developerz-ai/ultimate/blob/main/packages/time/README.md) |
| `formatMoneyDecimal()` in `fr-CH`, or in `en-DE`, `en-NL` and the like with EUR | `19.99` in place of `19,99` | only a test that asserts it |
| `/admin` links, or a `canonical`, `og.url` or `alternates` written `//host/a`, that a test asserts | an id is percent-encoded (`/admin/posts/a%2Fb`), a home tile of a resource with a default scope links to `?scope=*`, and the tag names that host. An id of letters, digits and `-` is unchanged | update the address |
| a test that compares an exported csv byte for byte, with an empty string in it | red: the empty string is `""` now, and nothing is `null` | update the expected text |
| a test that counts statements | after a write, a loop of `findById` over a page reads its rows back 8, 64, then 512 at a time: three statements for 50 rows, where it was two. A cached query built from others reads what they share once more on a cold cache | update the count |
| a budgeted page weighed in its not-found state, or without an island that takes it over | an `X_BUDGET_UNMEASURED` warning from `x build --target static` and the `budgets` step; the verdict does not move | name a row your `dev` seeds write: `budget: { js, params: { id: seedId('<label>') } }`; `query: { … }` for what only a query shows; answer `withStatus(404, …)` where there is no row, which is how the build knows |
| the shipped guard `untranslated-string` lists more (**33.3.0**) | warnings on `boundaries` for a string typed inside `{…}`, beside a child element, or in a tag with an arrow in its attributes. None fails the gate, a `guardBaseline` does not count them, and an `"error"` row in `guards/shipped.json` does not make them fail | give each a key: the warning prints the edit. One that is right as typed: an `allow` row with its `why` in `guards/shipped.json`. A copy still in `guards/` runs in its place and keeps the rule from before 33.3.0: `x doctor` names it (`X_GUARD_VENDORED`) with the command that removes it |
| the shipped guards `fixture-in-image` and `image-excluded-import` read `docker/Dockerfile.dockerignore` as Docker does (**33.3.0**) | they may name a file they passed before, when the ignore file holds braces or a `!folder` line. They report only, unless `guards/shipped.json` says `"error"`: then the gate is red over an image that would not have started | write `**/*.test.ts` and `**/*.test.tsx` as two lines; name the files a `!` line lets back in (`!pkg/keep.ts`), not their folder. A copy still in `guards/` keeps the rule from before 33.3.0: `x doctor` names it (`X_GUARD_VENDORED`) with the command that removes it |
| the shipped guards `unawaited-enqueue` and `internal-href`, and `X_NATIVE_FORM_UNANSWERED` | they report less: a web stream's `enqueue()`, a link ending in a value with a slash, and a form whose handler calls `setRedirect()` are gone. So is a job `unawaited-enqueue` cannot recognise: an untyped callback's parameter, a default import, a handle from an npm package. Nothing new is reported | nothing: the guards run from the installed CLI. A copy still in `guards/` runs in their place and keeps the rule from before 33.3.0: `x doctor` names it (`X_GUARD_VENDORED`) with the command that removes it |
| an action or a job that reads `x_sessions`, `x_passkeys`, `x_push_devices` and the like, or a job that reads `x_users` | a warning, "the tenant proof did not judge n primitive(s)". Each is still `proven`, with `unjudged` naming the tables the pass could not look in | test each with two tenants of your own |
| a schema dump somebody forgot, in an app with an e2e suite | a warning on the `e2e` step, `X_SCHEMA_DUMP_DRIFT`. The step's own `x db reset` repaired it unseen | `x db gen`, and commit `packages/db/schema/` |
| six indexes on the framework's own tables: `x_accounts (user_id)`, `x_api_keys (org_id, created_at desc, id)` and `(user_id)`, `x_passkey_evidence (user_id)`, `x_audit (on_behalf_of_id)`, `x_admin_audit (actor_id, at desc, id desc)`. Two columns on `x_idempotency`, `lease_ms` and `settled_at` | no migration of yours. The migrate step (`ROLE=migrate`, `x db migrate`, the next `x dev`) applies them, the columns nullable and with no rewrite. Until it has run, a serving role of this release waits, then refuses with `X_FRAMEWORK_SCHEMA_UNAPPLIED`, as after any release that changes a framework table. Writes to a table wait while its index builds: 0.5 to 2.6 s each at a million rows a table, 6.6 s for all six (`As of 2026-12-24`). `x upgrade` rewrites a committed schema dump; a version bumped by hand sees `X_SCHEMA_DUMP_DRIFT` | commit `packages/db/schema/framework/`; bumped by hand: `x db gen` writes it. Millions of rows: [build them ahead](#3330-build-the-six-indexes-ahead) |
| `database.rowSecurity: true` on tables an older release gave their policy | nothing at the upgrade, and no check reports it. The old policy guards a statement whose tenant stays the same while it runs, which is every statement the framework sends. It lets rows out where SQL of your own changes the tenant half way, in a function the statement calls or between two fetches of a cursor: from there on the rows are the other tenant's, and once `x.cross` is on they are everybody's (`As of 2026-12-24`, Postgres 17 and 18) | `x db gen "row security"`, commit, `x db migrate`. Do it now if `grep -rni -e set_config -e "set local x\." -e setLocal apps packages` names such SQL; otherwise your next `x db gen`, whatever it is for, writes the same `<id>_concurrently.sql`: one `alter policy` per tenant table, each locking its table for a moment. Old and new pods run on either policy |
| SQL of your own that sets `x.tenant` or `x.cross` inside a statement, or while a cursor is open, on the new policy | a statement keeps the tenant it had at its first row. A report that sets the tenant per row counts the first tenant right and every other as 0, with no error. A cursor opened under `x.cross` goes on answering every tenant after the switch is off, where the old policy narrowed it at once | the report: one statement, `select org_id, count(*) … group by org_id`, in a transaction opened inside `crossTenant(reason, fn)`. The cursor: close it before you narrow |
| the text of the policy `ultimate_tenant` changed by hand | `x db gen` leaves it as it is, and names the table and what to run each time (`UNRENDERED`) | keep your rule in a policy of its own, `create policy "own_rule" on "posts" as restrictive using (<your rule>);`, then the `alter policy` it prints. Never without `as restrictive`: Postgres adds the rows of a plain second policy to the tenant's, so yours would let other tenants' rows in |
| a `tenant:` that moved to another column under `database.rowSecurity` | nothing at the upgrade: the policy stayed on the old column, and still guards by it. Your next `x db gen` moves it, in the migration's transaction | `x db gen "row security"`, commit, `x db migrate` |
| rows in `x_verifications` | the first hourly sweep after the deploy deletes every link that expired more than a day ago, up to 50,000 rows a pass | nothing. Keep them longer: `auth: { verificationRetentionMs: 30 * 86_400_000 }`. An app that writes rows of its own there with a past `expires_at` loses them |
| a policy built with `and()`, `or()` or `not()` | nothing at the upgrade: the committed `x.manifest.json` stays right. The next `x manifest` adds `policyTree` to those operations | commit it with that change |
| new filters on an admin list | columns your entity already indexes. A version bumped by hand sees `X_MANIFEST_DRIFT` once; `x upgrade` rewrites the manifest itself | `x manifest`, and commit it. To leave one out: `fields: { <name>: { filterable: false } }` |
| a unique index, a check or a foreign key that no entity declares | the same `X_DB_INDEX_UNDECLARED` warning or red `X_DB_SCHEMA_UNDECLARED`, whose fix now leads with the declaration to put back | paste it into the entity, then `x db gen`. Removed on purpose: the `x db gen 'drop <name>'` the same line ends with |
| `seo.sitemap.lastmod: 'git'` and an image | pages lose the wrong `<lastmod>` they had. They get git's when the image is built by `x build --target docker` from a full clone | `git fetch --unshallow` before it, or `fetch-depth: 0` in CI. For `docker/build-push-action`, or a `docker build` of your own, from 33.4.0 on: `bunx x build --record-lastmod` in a step before it, and `context: .` on the action, which otherwise clones the repository without the file ([the workflow](CLI-Reference-Ship#an-image-x-does-not-build)). An image with no recorded date logs `seo.sitemap.undated` once, on the web role |
| jobs, while workers of 33.2 and 33.3 run side by side | what this release repairs holds once the last 33.2 worker and scheduler is gone: until then a scheduled occurrence on Redis can run twice, a finished `compensates` run can be undone, and a step recorded as a lease lapses can be missed on Postgres, each as before | nothing. Ship the upgrade before the release that gives a step its `compensate`: a 33.2 worker writes that step without the mark |
| an `idempotent` action whose input a parse changes (a default, a date, a trim), during the roll | a 33.2 pod cannot compare what this release keeps of such a request: it replays the saved answer, logs `action.idempotency.fingerprint-unverifiable`, and does not notice another payload under the same key. The same after a rollback, for 24 hours | ship the upgrade before a release that changes an action's input. Never drop a conversion and add a default in one deploy: a day apart, or 1000 sent may be taken for the 10 that was kept as 1000 |
| the first deploy of this release | the shared cache tier and a shared page store are cold once. While it rolls, a caller answered by both releases has two rate-limit buckets, at most twice the limit | nothing. Size `storageIsrStore`'s `maxEntries` for two builds: each keeps its own copy of a page |
| a streamed action's handler | it waits at its `yield` while the client does not read, with at most 64 KiB made ahead. A client that stops reading is cut after the request deadline plus 2 s, as before, and the handler's `ctx.signal` now aborts there | a `yield` inside `withTransaction` holds the connection as long as the reader takes: read first, then yield. Work that must finish whoever reads belongs in a job |
| `promoteAttachment` on a key the app named itself, one name for two uploads | another file attached under that name AFTER the upload began, or in the same second, is `X_STORAGE_OBJECT_CHANGED` and both files are kept; it was written over. One attached before the upload is still replaced | a name of its own for every upload: `grantUpload` mints one |
| a write queued offline that the server refuses, or that nobody can say landed | a final refusal, a `409` included, leaves the queue at once and `useMutationQueue().failed` counts it; it used to stay for ever and hold back everything behind it. One with no answer, or a proxy's error page, for 22 hours leaves it as refused with `mayHaveLanded: true` and `X_CLIENT_TRANSPORT_FAILED`: the server knows its key for a day. One that never left, or was turned away, still waits | show them: `useRefusedWrites()`, each with its input and the server's error. With `mayHaveLanded`, have the person look before sending again |
| a retry whose first attempt was killed | a 500 `X_IDEMPOTENCY_REPLAYED_FAILURE` after 75 s, where it got a 409 `X_IDEMPOTENCY_CONFLICT` for 24 hours. A key a killed 33.2.0 process left behind still answers 409 until it expires, and a retry after that runs again | nothing. A client that waited for the 409 to clear may now stop: read whether the write landed, then use a fresh key |
| a command run beside a live `x dev` on the embedded database | `x jobs list`, `x status`, `x tasks list` and the dev MCP server's reads are answered by that `x dev`. `x token`, `x cache clear`, `x explain` and any other that would open the database are `X_DEV_ALREADY_RUNNING`; opening it twice could empty it | `x stop`, the command, then `x dev`. Or an external Postgres, `DATABASE_URL`, which takes both |
| a script that reads `.x/dev.lock` or `.x/pgdata`, or deletes them | while `x dev` restarts, the lock names its supervisor's pid; it gains `supervisor`, `dir` and `command`. `.x/` gains `pgdata.lock` and `pgdata.next`, which mean nothing when nothing runs. An `x dev` whose `.x/pgdata` is deleted stops with exit 1 instead of serving on | `x stop` before a script deletes `.x`, and `x db reset` in place of deleting it |
| an `agent()` with thinking (`@ultimat3/ai`) | more input tokens a turn, and `costPerRun` or `tokensPerRun` may be reached sooner: its thinking is sent back, billed as input, a cache read on later turns | raise the ceiling if a run now stops early |
| `pageTimeout` written as `'1m30s'`, `'2 min'`, `'1d'` or `'PT45S'` | that length, where it was 30 seconds: a hung page is given up later | nothing, or write the time you have been running with: `'30s'` |
| an MCP server or a bearer mount whose `tenant.resolve` throws a 4xx of the app's own, other than 404 | the caller reads that error, its cause and its fix, where it read `X_MCP_TENANT_UNRESOLVED` or a 500 | throw one only after the membership check, and answer `null` to a non-member. To keep the old answer, throw a plain `Error` |
| a cached query read inside `withTransaction` | a statement each time the transaction has written since; nothing is stored. One read before AND after a transaction the request reads in costs one statement more. A test that wraps itself in a transaction and asserts a cache hit inside it sees a miss | nothing. To keep the cached answer, read it before the transaction opens |
| an `isr` page, and a `static` one a server renders into memory | its `load` is not cut short by the visitor it runs for: `ctx.signal` and `ctx.deadlineAt` are the render's own, 30 s, or `requestTimeoutMs` where that is longer | nothing, unless a page takes longer than 30 s to build: raise `requestTimeoutMs` above that, or it is never kept (`X_TIMEOUT`) |
| a read replica (`DATABASE_REPLICA_URL`) | the misses of cached queries and `isr` pages on a tag are read on the primary: one read per key, per lease, per web process. A query with the default `scope: 'actor'` misses once per actor | nothing. `client.stats` counts them. A query that may be `ttlMs` old declares no tag and stays on the replica |
| hidden tabs of a page with live reads | they hold their live reads and channels on the `sync` node, and stay in a channel's presence. They were dropped after about 30 s and came back when looked at | nothing |
| an app with an external `searchIndex` | a stopping process waits for index writes still queued. An index that hangs holds the drain to its own deadline: `X_SHUTDOWN_TIMEOUT` says so, and one `entity.search-index.write-failed` line (`op: 'stop'`) says what to rebuild | nothing |
| `<textarea value>`, `<select value>`, the `default…` props, `class={[…]}` and `textContent` on a server page | they show, where nothing or `card,false,open` was shown | nothing. Children written beside `value` on a `<textarea>` to work around it give way to the `value` |
| a notification with a digest and channels listed after it | those channels arrive sooner: they waited for the digest's window to end | nothing |
| `live.change_gap` with `desynced: 0` and `channelGaps: 0` | `info`, not `warn` | nothing. An alert on the line at `warn` fires only when a page owed a re-read |
| a network with nobody signed in, on its 2,049th distinct channel topic on one node | `X_SUBSCRIPTION_LIMIT`, scope `actor`. Before this cap, two such networks (8,192 topics each) could take all 10,000 topics of a node. A signed-in actor never meets the cap: it grows with `realtime.maxSocketsPerActor` | nothing |
| codemods say what they left | `x upgrade` from 33.2.0 runs `advisory-overrides`, `ci-dead-plan`, `ci-frozen-install`, `dev-session-secret` and `dockerignore-tests` again. On 33.2.0 each could leave a file as it was without a word; now it changes the file or lists it under "left". None fails the hop, and an app that owes nothing sees no change | read each line once: it names the file, the reason and, where there is one, the change |
| the codemods of releases before 33.2.0 | they list what they left too, but a hop from 33.2.0 does not run them | `x upgrade codemods --from 31.0.0 --to 33.3.0 --dry-run` lists it and writes nothing. Without `--dry-run` it also makes changes your app may have decided against since: read the list first |
| `allow` rows missing from `guards/shipped.json` | `motion-guards-error` and `repo-unbounded-error` dropped them when they removed a `warning` row. No ordinary `x upgrade` could: `allow` came with 32.1.0, and both run on the way to 32.0.0. Only `x upgrade codemods --from <a release before 32.0.0>`, run by hand on a file that held `allow` rows, did | only if you ran that: `git log -p -G'"allow"' -- guards/shipped.json`, and put back the rows a commit took out |
| people who sign in through SAML with a NameID that has a no-break space, or another that XML does not count as white space, around it | the name is kept as issued, so it is a new name to your app. A verified address links the person to their account again at the next sign-in | nothing, unless the provider sends no verified address: then `select provider_account_id from x_accounts where provider = '<id>'` and compare with the provider's own list |

#### 33.3.0: build the six indexes ahead

Only with millions of rows in `x_accounts`, `x_api_keys`, `x_passkey_evidence`, `x_audit` or `x_admin_audit`. Run it once
`x upgrade` (or `x db gen`) has written `packages/db/schema/framework/`, and before the deploy:

```sh
cat packages/db/schema/framework/05_indexes/x_{accounts,api_keys,passkey_evidence,audit,admin_audit}.sql \
  | sed 's/^CREATE INDEX /CREATE INDEX CONCURRENTLY IF NOT EXISTS /' \
  | psql "$DATABASE_URL"
```

Writes go on while they build. **Let the script end before the deploy.** The migrate step then finds the six by name and
builds nothing. If it starts sooner, or a build failed:

| The migrate step finds | What it does |
|---|---|
| an index still being built or repaired (`reindex`, `vacuum full`), by any role | leaves it to its builder and goes on |
| an index the script has not reached | builds it itself, and writes to that table wait. On `x_api_keys`, which gets two, it cannot while the first is being built: it tries for 20 to 25 s, then stops with `X_FRAMEWORK_SCHEMA_FAILED`. Run it again once the script has ended |
| an index left `INVALID` by a build that failed | drops it and builds it again. Under a vacuum of that table, autovacuum included, it tries for 20 to 25 s and stops the same way: run it again once the vacuum has ended. Beside another build on that table it goes on, and the next migrate step repairs it |

#### 33.3.0: a double click on what the generators wrote

`x upgrade` does not touch these files: they are yours. New apps have the edits.

**Accept an invite.** `apps/web/app/auth/actions/accept-invite.ts`. Whoever is stuck now gets in with their next press:

```diff
 if (isAnonymous(ctx.actor)) throw …
+if (ctx.actor.orgId === input.orgId) return { ok: true, next: AFTER_JOIN };
```

**Save, in a form of `x g resource`.** `<name>-form.island.tsx`. The same text again within a second is a double click. An
edited form is sent, and so is a second try at a save that failed:

```diff
+let last = { text: '', at: 0 };
+
 const send = async (): Promise<void> => {
+  const save = { text: '', at: performance.now() };
   try {
-    await clientTransport({
-      method: 'POST',
-      url: props.endpoint,
-      body: {
-        // … your columns
-      },
-    });
+    const body = {
+      // … your columns
+    };
+    save.text = JSON.stringify(body);
+    if (save.text === last.text && save.at - last.at < 1_000) return;
+    last = save;
+    await clientTransport({ method: 'POST', url: props.endpoint, body });
     setState('saved');
   } catch {
+    save.text = '';
     setState('failed');
   }
 };
```

A form of `--shape offline` takes the same lines: there the body is what it hands to `create(…)`. A test that saves one text
twice in a row changes the text in between.

**Send an invite.** `apps/web/app/auth/invites/page.tsx`, in the deploy **after** the upgrade, because a pod on the release
before refuses the field:

```diff
-import { derivePath } from '@ultimat3/action';
+import { derivePath, useFormKey } from '@ultimat3/action';
+import { FORM_KEY_FIELD } from '@ultimat3/core/page';

+export const load = async () => ({ formKey: useFormKey() });
+
 export const config = defineRoute({
+  load,

-export function Page() {
+export function Page(props: { readonly data?: Awaited<ReturnType<typeof load>> }) {

   <!-- first in the form that posts at inviteMember, not in the one that withdraws -->
+  <input type="hidden" name={FORM_KEY_FIELD} value={props.data?.formKey ?? ''} />
```

### 33.2.0: not breaking, but you will see it

`As of 2026-12`. A minor: nothing here stops your app compiling or booting, unless a page already
lost its gate (the first row). Bump, `bun install`, `x manifest`, then `x verify`.

| What | You see | Do |
|---|---|---|
| a route whose `policy` is present and names no permission (`undefined`, `null`, `{}`), or whose `cache` is present and `undefined` or `null` | `X_ROUTE_MODE_INVALID` naming the page, at boot and in every command that loads the app. Before, `{ ...group, policy: group.rules?.read }` with a missing rule served the page to everyone | `x routes --json` names the page. Give it the guard it was meant to have: `policy: can('invoice:read')`. A page open on purpose deletes the key |
| each route in `x.manifest.json` states its `permissions` and `cache` | `X_MANIFEST_DRIFT` once | `x manifest`, and commit it |
| a page that opens to someone the committed manifest refused, or that a shared cache may newly keep | `contract-diff` stays green and prints `X_ROUTE_EXPOSED`: the pages, the old rule and the new one, the files | put the guard back in the file it names. Meant to be open: `x manifest`, and commit it |
| a page that reads a path parameter its route does not have; a hand-written `useQuery` ref that disagrees with its query | warnings on `x verify`: `X_ROUTE_PARAM_UNKNOWN`, `X_QUERY_REF_DRIFT`, each at its line. Both fail the step from the next major | rename the read to the directory's own name; correct the ref |
| an OpenID Connect issuer you registered (`oidcLogin`, `discoverOAuthProvider`, `oidcIdentityProvider`) with no `emailDomains` | a first sign-in whose address belongs to an account of another org, or of another provider, is `X_UNAUTHENTICATED`; the `fix:` names the option. An account such an issuer made opens to its own people as before, and to nobody who proves the address another way (Google, GitHub, a mailed link, a password reset). People already linked sign in as before, and Google and GitHub need nothing. `x_accounts` gains a nullable `unproven_email`: the migrate step adds the column, and `x upgrade` rewrites one file of a committed schema dump | name the domains that issuer may vouch for: `emailDomains: ['corp.example']`. Find each: `grep -rnE 'oidcLogin\|discoverOAuthProvider\|oidcIdentityProvider' apps packages --include=*.ts`. The accounts it affects: the query in [Auth](Auth.md#an-account-an-issuer-made) |
| the admin's MCP tools mask rows | list, read, create and update answer the resource's fields only, `sensitive` ones as `"[redacted]"`. An action's answer is masked row by row, by the entity each row belongs to. An integer foreign key's argument is `integer`, not `string` | a column an agent must read is not `sensitive`. An action that answers with PART of another entity's row, or that has no `entity`, declares `output: t.object({ customer: customers.$schema })` ([rule](Admin-Dashboard#rows-inside-an-actions-answer)) |
| the admin audit log no longer stores a `hidden` value | new entries hold `[redacted]`; entries written before keep the value in the database, though both audit screens mask them | your decision: [mask the old rows](#3320-audit-rows-written-before-it), or leave them |
| an input member named `_null` or `_empty` on a query | `X_QUERY_INPUT_UNENCODABLE` at `query()`: the two carry `null` and `[]` on the wire | rename the member |
| a filter sent as `null` or `[]` | it reaches the query. Before, the client sent nothing, and `{ teams: [] }` answered every team's rows. During a rolling deploy a new page asking an old pod with such a filter gets **400** `X_INPUT_INVALID`, never a wider answer | nothing; it ends with the rollout |
| an empty box in a native form | `null` for a member that takes null, absent for an optional or defaulted one. It was a 400 | check a handler that never met `null` there |
| an island that mounts through `mountOver` | what the visitor typed, picked, ticked or opened before it mounted is kept. A field put back fires `input` and one `change`, a tick one `click`. A field no person was heard to edit fires nothing and shows the island's value, also when the browser filled it on Back or a reload. An island that saves on `change` now saves that edit once, on mount or when the visitor leaves the field | nothing, unless that handler must not run for an edit made before the mount |
| a form under `navigation.client` | a second submit while the first is on its way is ignored; typed text comes back after a refusal, the same member's sign-in or a lost network, only where the server renders the same form for the same address ([the proof](Client-Navigation#a-form-is-sent-once-and-its-text-is-kept)); a POST nobody answered keeps the page and says so instead of reloading it; one refused with a page is shown at the form's address, not the action's | nothing. A listener on `ultimate:navigation-error` that relied on the reload calls `location.reload()` itself |
| a visitor whose session the sync node refuses | after 30 seconds of refusals live reads and channels are `failed` with `X_SOCKET_UNAUTHENTICATED`; they stayed pending for ever. The page goes on dialling and heals when the session is back | render the `failed` state: a sign-in link |
| a NATS consumer or permission **you** wrote on `x.change.<table>.<tenant>` (`x.app.<app>.x.change.<table>.<tenant>` on the wire) | a tenant id that is not a plain name is spelled `_b64_<base64url>`: `acme:eu` was `acme:eu` in 33.1 and is `_b64_YWNtZTpldQ`; 32.2.3, 31.63.4 and 30.9.2 wrote `YWNtZTpldQ`, which another tenant could have as its own id and so share the filter. A spelling over 256 characters is `~` and a digest. An id of letters, digits, `_`, `-` and single dots inside it has not moved, unless it is `_` or starts with `_b64_`: those are encoded too, so no id is another's spelling. Nothing of the framework's own moved: its nodes read the tenant from the message | nothing if your ids are uuids or slugs. Which are not: `select id from orgs where id::text !~ '^[A-Za-z0-9_-]+([.][A-Za-z0-9_-]+)*$' or id::text ~ '^_(b64_.*)?$' or length(id::text) > 256`. For each, add `_b64_${encodeToken(id)}` (`encodeToken` from `@ultimat3/realtime/server`) beside the old spelling, and drop the old one when no older pod is left. A consumer that can read the message filters on its `orgId` instead, and for an id that long it has to ([spelling](Realtime#two-apps-on-one-nats-account)) |
| a channel whose topic is over 2,048 characters | `X_TOPIC_FORBIDDEN` | pass an id as the parameter, not a text |
| forms in components, not only in `page.tsx` | new `X_NATIVE_FORM_UNANSWERED` warnings on `manifest` | declare `native: { success: (output) => '/where-it-lands' }` on the action |
| `x_api_keys` gains a nullable `name` | the migrate step adds the column; `x upgrade` rewrites one file of a committed schema dump | commit it |
| pages are a little larger | +5,050 B on every page of a `navigation.client` surface (the router, 39,031 B), +135 B on every page with an island and about +2.3 kB for each island that mounts through `mountOver`, so the reference app's pages grew about 4.9 to 8.2 kB; +5.9 kB where a route's islands are built as one group; about 34 kB less where two or more Solid islands were built apart. A tight `budget.js` goes red with `X_BUDGET_EXCEEDED` | [raise it by the measurement](#3320-raise-a-budget-by-the-measurement) |
| a gate that was green over tests that never ran | still green, and says so: when a run ended before its summary (a `process.exit(0)` in a test or in code it calls), the last line opens with `N test file(s) NEVER RAN to the end`, and an `X_TEST_FAILED` warning names them and where the run stopped. `evalTest` with no cases, a threshold that is not a number or a score that is not one is a `test warning` | remove the exit; fix whatever the files that now run report. `ULTIMATE_TEST_PROOF=strict x verify` is red on each today, as the next major is |
| green tests that say what they did not prove | one line each, marked `test warning`: an e2e page threw an uncaught error, a network mock or allowed host left by another file was used, a mail recipient is no address, s3 would refuse the storage metadata, a recorded eval case did not run, `toEmitSteps` took a step name twice. The gate's last line counts them | follow the line's `fix:`. Most of them fail their test from the next major |
| the memory driver under your unit tests | one `entity.memory.parity` line per constraint where Postgres would have refused the write or changed other rows: a partial unique index, `onDelete`, a statement after a caught failure. Printed as a `test warning` line under the test preload | `bun test 2>&1 \| grep 'test warning'`, then `setMemoryParity('strict')` (`@ultimat3/entity`) in the test preload: the next major's default |
| a job with `compensates: true` | undone however it ends. Cancelling a run that owes an undo answers `ready` or `running`, and the row ends `cancelled` after the last undo. A compensator runs as the job's tenant, on a live signal | nothing in code: that attempt reports `outcome: 'interrupted'` with `cancelled: true` beside it. A script that waits for `cancelled` right after `x jobs cancel <id> --json` polls `x jobs show <id> --json` |
| the same job while 33.1 and 33.2 pods share one queue: a rolling deploy, or a rollback | an edit or an enqueue that waits behind a run is a record 33.1 does not know, so a 33.1 worker that ends the run does not start it. A 33.2 worker does, once: on its first pass, then within 5 minutes (`jobs.next-run.recovered` in the log). While **every** worker is 33.1 it waits for the next 33.2 one, for as long as the ended run is kept (`jobs.doneRetentionMs`, `jobs.deadRetentionMs`). A cancelled run whose undo a 33.1 worker finishes tells `onSettled` `dead-lettered`, and reads `cancelled` once a 33.2 worker has looked. An enqueue that reaches a 33.1 pod after the cancel is still answered `deduped`, and does not run | roll the workers before the web pods. Before you roll the workers back, list what still waits (Postgres): `select j.id, j.name, j.state from x_job_steps s join x_jobs j using (run_id) where s.name = 'compensate:compensate:next' and s.attempts <= 0` |
| a job driver you wrote yourself | `jobDriverConformance` prints one `test warning` per new rule it breaks: a run that already started never expires, a debounce onto a waiting retry starts a new run, one onto a `compensates` run waits for it to finish, an enqueue after a cancel runs once the undo ends, and lapsed leases are handed out by `runAt`. The suite stays green until the next major | `ULTIMATE_TEST_PROOF=strict bun test ./<your driver's test file> -t 'behaves like a job driver'` shows each difference; change the driver until it is green. The shipped drivers need nothing |
| a cron day field that begins with `*`, beside a restriction in the other | both must match, as in Vixie cron: `0 9 */2 * 1-5` no longer runs at weekends | `x tasks list --json` prints each next run. For the old days write the step as a range: `0 9 1-31/2 * 1-5` |
| a provider's `Retry-After` (`@ultimat3/ai`) | waited, up to your `retry.max` (a minute by default) and the time the caller has left; a longer one asks the next provider or model at once | nothing. For a shorter wait lower `retry.max` in `providerGateway({ retry })` |
| `not(can(p, predicate))` where the predicate answers a promise or `undefined` | denies, and logs `policy.predicate_non_answer`. It used to allow | make the predicate answer `true` or `false`, and read what it needs in the loader |
| `text()` and `url()` columns given half an emoji | a server-side `title.slice(0, n)` can cut one in two. Stored with a replacement character, as Postgres always did, now by the memory driver too, and `entity.text.half_character` is logged once. Refused from the next major | `[...title].slice(0, n).join('')` |
| new shipped guard `unawaited-enqueue`; `internal-href` and `state-colour` changed | the new one lists, as a warning on `boundaries`, a `job.enqueue()` nobody awaits. `internal-href` no longer reads a `?` or `/` inside `${…}` as part of the path, and `state-colour` reads the at-rules a state sits in: both report less, neither reports anything new | `await` it. The two run from the installed CLI. A copy still in `guards/` runs in their place and keeps the rule from before 33.2.0: `x doctor` names it (`X_GUARD_VENDORED`) with the command that removes it |
| `x doctor` has more to say | warnings for gated pages with no `auth.signInPath`, `parse5` and `semver` below their advisory floors, a hand-written test sharding wrapper or stop script, forks of shipped guards that find nothing | each carries its command |
| `List-Unsubscribe-Post` is sent only beside an `https:` link | a test that sends mail with an `http:` `unsubscribeUrl` and expects the header turns red. `List-Unsubscribe` itself is still sent | use an `https:` link in the test. In production an `http:` link has lost one-click unsubscribe, which Gmail and Yahoo ask of bulk senders: serve it over `https:` |
| the migrate Job has a NetworkPolicy in a new chart | nothing in an existing one | optional: copy `templates/migrate-networkpolicy.yaml` from a fresh `x new` |

#### 33.2.0: audit rows written before it

**Your decision, not the framework's**: the SQL below rewrites a log. Up to 33.1.x a create, update or delete stored
its before and after with `sensitive` and sealed columns masked and `hidden` ones as they were. It concerns you only
if a resource declares `fields: { <name>: { hidden: true } }`, or a hand-written `repo:` returns a property no column
declares, **and** `audit` is `postgresAuditLog()`. Copies in a `sinks` target, a backup or an export are outside its reach.

Back up first. Run it as the table's owner, once every process is on 33.2.0. Replace the `values` list with
your own entities and columns, spelled as the entity spells them (`internalNote`, not `internal_note`):

```sql
update x_admin_audit a
set diff = (
  select jsonb_agg(
    case when d.change ->> 'field' = any (c.masked) then
      d.change
        || case when coalesce(d.change -> 'before', 'null') = 'null' then '{}'::jsonb else '{"before":"[redacted]"}'::jsonb end
        || case when coalesce(d.change -> 'after', 'null') = 'null' then '{}'::jsonb else '{"after":"[redacted]"}'::jsonb end
    else d.change end
    order by d.n)
  from jsonb_array_elements(a.diff) with ordinality as d(change, n)
)
from (values
  ('members', array['score', 'internalNote'])
) as c(entity, masked)
where a.entity = c.entity
  and jsonb_typeof(a.diff) = 'array'
  and exists (
    select 1
    from jsonb_array_elements(case when jsonb_typeof(a.diff) = 'array' then a.diff else '[]' end) as d(change)
    where d.change ->> 'field' = any (c.masked)
      and (coalesce(d.change ->> 'before', '[redacted]') <> '[redacted]'
        or coalesce(d.change ->> 'after', '[redacted]') <> '[redacted]')
  );
```

The entry stays: who, when, which row, which column. A side that held no value stays empty. A second run
changes 0 rows. On a large table add `and a.at >= … and a.at < …` and run it a period at a time.

#### 33.2.0: raise a budget by the measurement

```sh
x build --target static --json   # builds and weighs every route
x verify --only budgets --json   # X_BUDGET_EXCEEDED: its fix: is the edit, with the bytes measured
```

Paste the edit the `fix:` prints: the new figure, and the bytes and the reason on the line above it.

```diff
-  budget: { js: '37.5kb' },
+  // measured: 40985 B (x build --target static) — why: the page keeps what a visitor typed (33.2.0)
+  budget: { js: '41kb' },
```

Then `x manifest`: `x.manifest.json` carries the budget. Raise by what was measured, never by a round
guess, and never cut a feature to stay under the old figure. `x upgrade` does this by itself (`island-budgets`)
for the scaffold's own dashboard, resource and offline pages while their budget block is as `x new` wrote it, and
moves a `page.test.ts` that pins the old figure; a budget you wrote or raised is yours.

## 31.x → 32.0.0, entry by entry

`As of 2026-12`, the 27 breaking entries in Ultimate 32.0.0, in release-note order. `x upgrade` handles the Solid 2 pins, imports and runtime registration, applies the entity and guard codemods, and installs the agent kit.

### Entry by entry

Tier 0 — `@ultimat3/core` (25) · Tier 1 — `@ultimat3/db` (1), `@ultimat3/seo` (2) · Tier 2 — `@ultimat3/entity` (3–5), `@ultimat3/auth` (6) · Tier 3 — `@ultimat3/action` with `@ultimat3/query` (7), `@ultimat3/query` (8), `@ultimat3/jobs` (9–10), `@ultimat3/realtime` (11–14) · Tier 4 — `@ultimat3/pwa` (15), `@ultimat3/mcp` (16) · Tier 5 — `@ultimat3/testing` (17), (26), `@ultimat3/admin` (18), `@ultimat3/cli` (19–24) · every tier — Solid 2 (27)

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `recountSql` / `recountDriftSql` (`@ultimat3/db`) | you import them: TS2305. Run `x db recount <entity>.<column> [--write]` |
| 2 | `buildSitemap({ now })` (`@ultimat3/seo`) | you pass `now`: TS2353. Pass `clock: frozenClock(at)` |
| 3 | `.all()` (`@ultimat3/entity`) and the `repo-unbounded` guard | a read relied on `.all()` answering its first page: `X_ENTITY_ALL_TRUNCATED`. `x upgrade`'s `all-bounded` codemod (from 32.2.0) adds `.limit(50)` to an ordered read a named function returns, and lists every other bare `.all()`. Write `.inBatches(1000)` to visit every row or `.limit(50)` to state one page, at each site it or `x verify --only boundaries --json` lists |
| 4 | covered foreign-key indexes, and the removed `--drop-redundant` flag of `x db gen` | your tables carry one: `X_DB_DRIFT` until `x db gen "drop redundant indexes"` and `x db migrate`; a script passing the removed `--drop-redundant` flag is refused as unknown — drop the flag |
| 5 | `db.<table>.updateWhere` / `deleteWhere` (`@ultimat3/entity`) | you call them: `x upgrade`'s `filtered-write-chain` codemod rewrites a one-line call on `db`/`tx`/`<x>.db` whose filter is an object literal (from 32.2.0), and lists every other `<x>.<table>.updateWhere(…)` / `deleteWhere(…)` call it can see with why it was left; `x verify`'s typecheck names any it missed (TS2339). Rewrite each remaining one on a `database()` handle as `.where(filter).updateAll(patch, options)` / `.where(filter).deleteAll(options)`, and guard any filter value that can be `undefined` (`X_WRITE_UNFILTERED`); a `Repo` of your own keeps its method |
| 6 | the `__Host-x_oauth_<provider>` cookie (`@ultimat3/auth`) | a login is in flight across the deploy from a 31.1 pod: it restarts. Nothing to edit |
| 7 | action and query input | a caller sends a field the schema does not name — a typo, a stale client field: 400 `X_INPUT_INVALID`. Grep 31.x logs for `input.unknown_key`, then rename each key to the `nearest` it names (or, when that key is already sent, remove the extra one) or declare it. A `jobTool` whose `jobInput` enriches what `result` reads is refused at declaration instead (`X_MCP_JOB_TOOL_INVALID`): keep the `jobInput` and add a `resultInput` that returns only the keys the `result` query declares (entry 16) |
| 8 | a live query's order (`@ultimat3/query`) | it orders by a default-collation text column: `X_LIVE_ORDER_COLLATION` at subscribe. Append `.collate('C')` to the column's existing declaration (`text({ max: 40 }).collate('C')`, its bound kept) and `x db gen`, or order by a key the entity already declares that both readers order alike — the refusal names one |
| 9 | `step.run` output (`@ultimat3/jobs`) | a step relies on the previously unenforced 256 KiB default and returns more: persist the payload and return its key, or declare `job({ stepOutputMax })` |
| 10 | `onSettled` (`@ultimat3/jobs`) | a completed hook can now run more than once even when the job returned a value. Make side effects idempotent using `jobId` or `runId`. The live `result` remains `R`. For `redriven: true`, provide `settleReplay: { schema, project }` to persist a small, non-sensitive JSON projection. The current schema must accept the stored data on replay. Handle `undefined` when the projection is missing or incompatible. Narrow on `redriven` before reading live-only fields. An old completed payload that no longer validates is reported without invoking the hook |
| 11 | live cursors (`@ultimat3/realtime`) | you pass `onUnsignedCursor` or read `unsignedCursors`: TS2353 / TS2339. Read `onCursorRefused` and filter on `event.sig === 'absent'`; `registry.cursorsRefused` counts both |
| 12 | the device wire `hello` (`@ultimat3/realtime`) | a non-JS node or firmware sends a hello without `v`: send `"v": 1` (`wire/device-v1.json`); a node on `@ultimat3/realtime` ≥ 31.52.0 already does |
| 13 | `tenantColumn` (`@ultimat3/realtime`) | you pass it: TS2353. Delete it; declare `entity(name, { tenant })` |
| 14 | nine `@ultimat3/realtime/server` exports | you import one: TS2305. `orgIdOf` is deleted — read the window's `tenant` instead; the other eight are internal. Delete the import |
| 15 | never-wired precache fields (`@ultimat3/pwa`) | a hand-built `generateServiceWorker` call sets them: TS2353. Delete the fields |
| 16 | `jobTool()` (`@ultimat3/mcp`) | you declare `jobInput` without `resultInput`: add `resultInput` returning only the keys the `result` query declares |
| 17 | the e2e accessibility audit (`@ultimat3/testing`) | a page carries one of those roles unnamed, or a `tabindex` element with no role: name it, give it a role, or `allowA11y` with a `because` |
| 18 | the dev panels (`@ultimat3/admin/dev`) | you import one: TS2305. `DEV_PANELS.find((panel) => panel.key === '<key>')` |
| 19 | `x verify` (`@ultimat3/cli`) | your `x.verify.json` has no `strict` setting, or there is no such file: `X_VERIFY_STRICT_UNRUN` per step that ran nothing. Give each a suite or `"skip": { "<step>": "<why>" }`. A floor that already says `"strict": false` keeps its opt-out, warned on every run |
| 20 | `plannedSubcommand` (`@ultimat3/cli`) | you import it: TS2305. Delete the call |
| 21 | `X_BOUNDARY_DEV_IMPORT` (`@ultimat3/cli`) | a role loads a test helper: `x verify --only boundaries --json`, then `git mv` it to `apps/web/test/` or drop the import. `testing-kits-out-of-app` (from 33.1.0) moves each per-domain kit under `apps/<app>/app/<domain>/testing/` to `apps/<app>/testing/<domain>/` and repoints every importer anywhere in the repository (a bare one its tsconfig `paths` or `baseUrl` resolve made relative) and the kit's own imports; a kit whose destination is taken, whose own import names no file, that a config path maps, or that an unresolved bare import, a computed `import()` or a `.module(…)` not bound to `bun:test`'s `mock` may name, stays and is listed |
| 22 | error-reference checks (`@ultimat3/cli`) | you call a single-page name: use `checkErrorCodeDocsIn`, `checkErrorCodeRegistryIn`, `checkErrorCodesThrownIn`, `documentedCodesIn`, `liveCodesIn`, `declaredUnthrownIn` |
| 23 | three motion and effect guards (`@ultimat3/cli`) | a finding or a `warning` row: fix the finding, or set `"off"` in `guards/shipped.json` |
| 24 | the agent kit marker (`@ultimat3/cli`) | the app has no `.claude/kit.json`: run `bunx x kit` once |
| 25 | `ERROR_DOCS_URL` and error `docs` (`@ultimat3/core`) | you import `ERROR_DOCS_URL`, or read `docs` off an error or its JSON (`SchemaError` included): TS2305 / a possibly-undefined read. Use `errorDocsUrl(code)` for a framework code, and guard `docs` — an app code gets no default link (only one its declaration or throw site sets), so none is invented |
| 26 | `paced` and `TEST_PACE_ENV` from `@ultimat3/testing` | you import either from `@ultimat3/testing`: TS2305. Import them from `@ultimat3/core/test-pace` — the only path, their home since 31.54.0 |
| 27 | `solid-js` 2 and `@solidjs/web` (every island and `.tsx`) | always. `x upgrade` does the mechanical part: `solid-2-pins` (both pins at `2.0.5`, `jsxImportSource` `@solidjs/web`), `solid-2-imports` (`solid-js/web` and `JSX` to `@solidjs/web`), `solid-2-runtime-owner` (`getOwner, runWithOwner, untrack` into shorthand `setSolidRuntime({ … })` statements and their named `solid-js` imports, with or without semicolons), `solid-2-budgets` (the scaffold's own resource-page and offline `/posts` budget blocks, and their page tests, to the bytes Solid 2 measures), `solid-2-offline-e2e` (the offline shape's write e2e clicks Save in a turn of its own), `on-mount` (from 32.2.0: `onMount` → `onSettled` in a file whose every call is an inline block returning nothing and calling no Solid primitive; the rest listed call by call), `solid-2-attribute-case` (from 33.1.0: `minLength`, `tabIndex` and eight more camelCase DOM attributes to lowercase on native tags; component props kept), `solid-2-effect-split` (from 33.1.0: a one-function `createEffect` that is one sink around one read, or a `setTimeout` debounce whose `onCleanup` becomes the apply's return, into compute and apply; the rest listed at its line — the apply runs untracked, so review a sink that reads a signal of its own), each reporting what it cannot read. Manually update aliased calls, computed arguments, and namespace imports. Apply Solid's 2.0 migration to your own `.tsx` — `solid-js/store` imports become `solid-js`, `onMount` → `onSettled`, `createEffect(compute, apply)`, `<Suspense>` → `<Loading>`, `<ErrorBoundary>` → `<Errored>`, `<Index>` → `<For keyed={false}>`, `mergeProps`/`splitProps` → `merge`/`omit`, a store written through its draft. A test that wrote a signal outside `fire` reads the DOM after `island.flush()` or an `await`. **Check:** `mountIsland` and `x dev` now build islands on Solid's DEVELOPMENT build (`x build` stays production), whose checks throw where production ran on — a signal written in a component body (`REACTIVE_WRITE_IN_OWNED_SCOPE`: start the signal at its value, or write it in an event handler or an effect's `apply`), an `onCleanup` inside a `ref` callback (`CLEANUP_IN_FORBIDDEN_SCOPE`: register it where the element is built); a reactive read in a body or an effect's `apply` warns (`STRICT_READ_UNTRACKED`): move it into a compute, or wrap a read meant once in `untrack(() => …)`. Run `bun run test` once: each island test is that check |

### Not breaking, but you will see it

| What | You see | Do |
|---|---|---|
| the shipped guards `repo-await-in-loop`, `repo-raw-sql`, `repo-unbounded`, `motion-adapter`, `raw-frame-loop` and `effect-without-fallback` | their `fix:` lines name the chain write `.where(filter).updateAll(patch)` / `.deleteAll()` instead of `updateWhere`, `repo-unbounded` names `X_ENTITY_ALL_TRUNCATED`, and the three motion and effect guards report as errors (entry 23) | installing the release updates the built-ins. `x upgrade` to 32.0.0 migrates vendored copies under `guards/`. A retained copy takes precedence over its built-in; an edited companion test keeps both local files and is reported |
| shipped guards `animated-layout-script`, `effect-without-fallback`, `island-mount-clears`, `island-without-states`, `motion-adapter`, `raw-breakpoint`, `raw-fetch`, `raw-frame-loop`, `raw-interval`, `raw-length`, `raw-motion`, `raw-motion-script`, `raw-shadow`, `raw-z-index`, `repo-await-in-loop`, `repo-raw-sql`, `repo-unbounded`, `unbounded-fanout`, `undeclared-custom-property`, `undefined-style-class` (**32.1.0**) | the same rules; their header now says how to change one: a `guards/shipped.json` `"off"` row drops it, an `"error"` row gates a report-only one. The motion and style scanners also read quoted keyframe names, `@media` alternatives ORed, `url()` masked in style objects and escaped quotes, so a few false positives go | nothing for an app that runs them from the installed CLI. A copy held in `guards/` keeps the old text until `x upgrade` to 32.1.0 migrates it |
| new shipped guards `dialog-light-dismiss`, `fixture-in-image`, `image-excluded-import`, `internal-href`, `motion-reduced` and `state-colour` (**32.1.0**) | each reports, as a warning on `boundaries`: a `<dialog>` with no outside-click close; a production-image import of a devDependency, a test file or an excluded path; a literal internal link to no registered route; motion outside a `prefers-reduced-motion: no-preference` block; a state that repaints the background but not the text colour | nothing: report-only on the next install, and a warning never fails the gate. Fix what it lists, or add an `allow` row with its reason in `guards/shipped.json`; `x upgrade` to 32.1.0 migrates a copy held in `guards/` |
| NATS subjects name their app (**32.1.0**) | the framework sends `x.change.…`, `x.channel.…`, `x.device.…` and `x.cache.invalidate` as `x.app.<app>.<subject>`, and presence keys start with `<app>.`. Before, two apps on one NATS account received each other's change feed | nothing for one app: until you set `NATS_LEGACY_SUBJECTS=0` each new node also publishes a bare copy (header `X-Ultimate-App`) and subscribes to the bare subject, so a rolling deploy loses no event; presence does not bridge (disjoint key prefixes), so a member on an old node is missing from a new node's list — and the reverse — until its socket reconnects to an upgraded node, not for a fixed TTL. Once every app on the account runs 32.1.0 or later, set `NATS_LEGACY_SUBJECTS=0` on every role. Apps that must not see each other at all: an account per app ([Realtime](Realtime#two-apps-on-one-nats-account)) |
| the shipped guards `animated-layout-property`, `bare-error`, `error-declared`, `focus-visible`, `image-dimensions`, `native-confirm`, `raw-colour`, `semantic-interactive`, `untranslated-string` and `unzoned-date` (**32.1.0**) | every finding's `at` is `path:line`, not the bare file, so a `guards/shipped.json` `allow` row's `match` can read the line. Three report less: `raw-colour` no longer flags `tan(…)` or `url(#id)`, `untranslated-string` skips `<code>`, `<pre>`, `<kbd>`, `<samp>` and character entities, and `native-confirm` skips a method named `confirm`. No rule reports anything new | installing the release updates the built-ins. `x upgrade` to 32.1.0 migrates a copy still in `guards/` (`vendored-guards`), and its `guard-fork-converge` codemod turns a fork that only adds exclusions into `allow` rows. A rename made only to quiet one of the dropped findings can be reverted |
| the shipped guard `fixture-in-image` (**32.2.1**) | the same rule, reporting the same files; only its `fix:` changed: a shipped file already named `*.test.ts` is told to add `**/*.test.ts` to `docker/Dockerfile.dockerignore`, not to rename it | nothing for an app that runs it from the installed CLI. A copy held in `guards/` keeps the old text until `x upgrade` to 32.2.1 migrates it |
| new shipped guard `legacy-jsx-attribute` (**33.1.0**) | a native JSX tag carrying a Solid 1 camelCase DOM attribute (`minLength`, `tabIndex`, …) is listed, as a warning on `boundaries`, with `X_LEGACY_JSX_ATTRIBUTE`; component props and lowercase spellings are silent. A new app's `guards/shipped.json` gates it with an `"error"` row | rename each to its lowercase spelling (`x upgrade` from 33.1.0 runs `solid-2-attribute-case` on a hop across 32.0.0; by hand otherwise); to gate it, add the row under `severity` in `guards/shipped.json`: `{ "severity": { "legacy-jsx-attribute": "error" } }`. An app runs it from the installed CLI; a copy vendored in `guards/` is migrated by `x upgrade` to 33.1.0 |
| the shipped guard `motion-reduced` (**33.1.1**) | a quoted argument of a call in an `animation` value (`tokens.easing('in-out')`) is no longer read as a keyframes name, so an opacity-only pulse with a token easing stops being reported | nothing for an app that runs it from the installed CLI. An unedited copy held in `guards/` keeps the old text until `x upgrade` to the release after 33.1.0 migrates it. A copy whose companion test was edited is kept as it is and reported, so apply the fix to it by hand |

## 30.x → 31.0.0, entry by entry

`As of 2026-11-10`, released: the 74 breaking entries of `CHANGELOG.md`'s `## 31.0.0` section, in their order. No legacy path, no codemod, no shim. v31 is the stable line — the next major waits for its window ([Stability](Stability)).

**Move TypeScript to `^7.0.2` first** — `bun add -d typescript@^7.0.2` in every workspace that declares it, then `bun install`. `@ultimat3/cli` ships its `.ts` source, and your typecheck reads it: under TypeScript 6 with `exactOptionalPropertyTypes` (on in every `x new` tsconfig), `node_modules/@ultimat3/cli/src/cdp-shot-keys.ts` fails TS2769 at 26:43, so the gate is red before any entry below applies. Since 22.0.0 ([the `22.0.0` section](#21x--2200-entry-by-entry)); `x upgrade` moves the `@ultimat3/*` pins, never `typescript`. From 31.2.0, `x doctor` raises `X_TYPESCRIPT_VERSION` per lagging manifest, its fix the exact `bun add`, and `x upgrade` reports the same lag in `data.typescript` — reported only, never written. `x new` scaffolds `TYPESCRIPT_VERSION` (`packages/cli/src/templates/scaffold-repo.ts`). `As of 2026-11`, measured: TypeScript 6.0.3 reports TS2769 on that file, 7.0.2 nothing.

### The upgrade, top to bottom

| # | Do | What you see until you do | Entries |
|---|---|---|---|
| 1 | commit, then `bunx @ultimat3/cli@latest upgrade --json`: it pins every `@ultimat3/*`, installs and runs the gate | `X_UPGRADE_DIRTY_TREE` on a dirty tree | — |
| 2 | `x verify --only typecheck` and close every error: a hand-written `AuthServerStore` or `PreferenceStore`, an import of a removed Redis script or of `MAX_WIRE_ISSUES`, a hand-built `ActionDeniedError`/`QueryDeniedError`, a `set*` job/event-bus/mail/idempotency/meter/notify setter (a `runtime.ts` field), a factory's `associate()` or `buildMany`, a `setAuditSink`/`configureKdfGate`/`configureErrorReporting({ reporter })` call, a `runtime.storage` built with `defineStorage`, a `PushSubscriptionRecord` with `actorId: null`, a `configureAi({ embedder, semanticCache })` or `configureMetrics({ exporter })` call, an import of a framework mail or `noopMetricExporter`, an exhaustive `switch` over `AuditPrimitive` or `ScanVerdict`, `grantUpload({ quarantine })` or `releaseQuarantine`, an import of a name that left a package's `.` (entry 74's list), a gateway `retry` or realtime `backoff` in the old field names, a boolean job `retry.jitter`, a `setLogSink` call, realtime's `Row`, `Surface` from seo or `SURFACES` from render, a hand-written `SearchIndex` without `list`, a `registerActions`/`registerQuery` call | TS2741, TS2554, TS2305, TS2322 | 1, 6, 10, 14, 18, 29, 36, 40, 43–45, 48, 50, 51, 54–65, 67, 71, 72, 74 |
| 3 | `x verify --only unit,contract`: shorten a name over 63 bytes, write each `cors.origins` entry as its own `URL.origin`, rename an unsafe storage key or header value, switch a `fromDecimal` branch to `X_MONEY_NOT_DECIMAL`, read a truncated validation through `issuesTruncated`, pass `expose: true` to an `mcpTools()` whose tools your `/mcp` serves, name `localhost` exactly in an `allowHosts` that reaches it through `'*'`, compare a resolved disk by `.name`, advance the version in a custom store's `upsert`, drop `target` from a grant while a scanner is installed | `X_SQL_UNSAFE`, `X_CORS_CONFIG_INVALID` at boot, `X_STORAGE_PATH_UNSAFE`, `X_INVARIANT`, `X_MONEY_NOT_DECIMAL`, a remote tool missing from your `tools/list`, `X_SCRAPE_HOST_BLOCKED` for a `localhost` URL, `X_STORAGE_TARGET_UNSCANNED` | 2, 4, 7, 9, 11, 12, 19, 22, 27, 69, 70 |
| 4 | **before the deploy:** list stored objects whose keys the new rule refuses and copy them; cache a projection where a value passes 1 MiB; keep `redisTier`'s default `buildId` or plan the one-time bust; on `docker/helm`, move a pod that reads the metadata endpoint to a workload identity; name a Postgres `notifyStores.ledger` in `runtime.ts` if a notifier runs; add `https://<origin>/auth/sso/<provider>/callback` as a redirect URI at every OAuth IdP **before the new image rolls**, keep `/auth/oauth/<provider>/callback` registered until the last old pod is gone, and point sign-in links at `/auth/sso/<provider>`; with objects still under `org/*/pending/quarantine/`, install an `uploadScanner` answering `hold` for them | a read of an old key refused; a cache miss logged `X_CACHE_TOO_LARGE`; stale tagged keys until their TTL; a metadata-endpoint timeout; `X_NOTIFY_STORE_MISSING` on the first notification | 5, 6, 11, 16, 49, 52, 57 |
| 5 | **after the deploy:** declare `maxPage` on a read a client pages past 500 rows (`X_INPUT_INVALID` until you do); treat exit `70` as "drained, work abandoned" in alerts; read rate-limit keys through `addressNetwork`; switch on `denial.surface === 'mcp'` for an MCP read; honour `{ etag }` in a hand-written storage driver; give the collector a logs pipeline or set `OTEL_LOGS_EXPORTER=none`; with an external search index, run each `reindex()` once with `x db backfill <name> --write --force --json` so its sweep drops what the table lost | nothing fails: an alert, a dashboard filter or an ETag answers differently | 3, 8, 13, 14, 17, 28, 30, 66, 73 |
| 6 | `x db gen "tenant indexes"`, commit `packages/db/migrations` and `packages/db/schema/`; the new index builds `concurrently`, so a hot table keeps taking writes | `X_DB_DRIFT` from `x verify --only drift` | 20 |

### Entry by entry

Tier 0 — `@ultimat3/core` (3), (23), (25), (31), (33–35), (43), (51), (55), (61), `@ultimat3/core` with `@ultimat3/cli` (24), `@ultimat3/core` with `@ultimat3/scraping` (22), `@ultimat3/schema` with `@ultimat3/core` (4), `@ultimat3/core` with `@ultimat3/jobs` (56). Tier 1 — `@ultimat3/db` (2), (30), `@ultimat3/db` with `@ultimat3/entity`, `@ultimat3/policy` and `@ultimat3/cache` (29), `@ultimat3/cache` (5–6), `@ultimat3/money` (7), `@ultimat3/seo` (63), `@ultimat3/storage` (11–13), (27), (57), (70), `@ultimat3/flags` with `@ultimat3/scraping` (38). Tier 2 — `@ultimat3/auth` (1), (44), (52), `@ultimat3/http` (8–9), `@ultimat3/entity` (20), (47), (65), (69), (71–73), `@ultimat3/http` with `@ultimat3/jobs` and `@ultimat3/ai` (26), `@ultimat3/http` with `@ultimat3/auth` and `@ultimat3/scraping` (37). Tier 3 — `@ultimat3/action` (10), `@ultimat3/action` with `@ultimat3/query` (14), (67), `@ultimat3/realtime` (15), (32), (59), (62), `@ultimat3/query` (17), `@ultimat3/jobs` with `@ultimat3/action`, `@ultimat3/mail` and `@ultimat3/notify` (36), `@ultimat3/jobs` (60), (66). Tier 4 — `@ultimat3/notify` (18), `@ultimat3/mcp` (19), `@ultimat3/render` (21), (64), `@ultimat3/ai` (41), (50), (58), `@ultimat3/pwa` (48), `@ultimat3/notify` (49), `@ultimat3/mail` (54). Tier 5 — `@ultimat3/cli` (28), (42), (45), (68), `@ultimat3/admin` (39), `@ultimat3/testing` (40), (46), `@ultimat3/testing` with `@ultimat3/scraping` (53). The framework chart — `docker/helm` (16). Every package's barrel (74).

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `AuthServerStore` (`@ultimat3/auth`) | you wrote your own store: TS2741, TS2554. Add `getCode(codeHash)` — the code row, used or not, spending nothing (`select … where code_hash = $1`) — and take `clientId` as `pollDevice`'s second argument, answering `null` and stamping nothing when the row's `clientId` differs. `memoryAuthServerStore()` and `postgresAuthServerStore()` already do |
| 2 | `identifier()` (`@ultimat3/db`) | you pass it a name over 63 bytes or holding a NUL: `X_SQL_UNSAFE` now, where Postgres truncated the name without an error (two long names sharing their first 63 bytes were one object). Shorten the name to the one the server already holds — `psql "$DATABASE_URL" -c "select relname from pg_class where relname like '<first 20 chars>%'"` — and pass that |
| 3 | the exit code after a drain (`@ultimat3/core`) | you alert on, or script around, a non-zero exit after SIGTERM: `installSignalHandlers({ exit: true })` now exits `70` (`DRAIN_TIMEOUT_EXIT_CODE`) when a hook or in-flight work was abandoned at the deadline (`X_SHUTDOWN_TIMEOUT`), where it exited `0`. The same 70 when the drain itself threw before its last phase, or a served role's own teardown (`apps/<app>/server.ts`, through `runRole`) overran its budget. A clean drain still exits `0`. Raise the budget — `drain: { deadlineMs: 600_000 }` in `app.config.ts` — or treat `70` as "drained, work abandoned"; `drainExitCode()` answers the same number for your own exit |
| 4 | validation issues and error causes are bounded (`@ultimat3/schema`, `@ultimat3/core`) | you read more than 100 entries off a failed validation, or a `cause` past 4 KiB: `validate`/`parse`/`safeParse` stop at `MAX_ISSUES` (100) and set `issuesTruncated: true`, and every `UltimateError`/`SchemaError` cause is cut at `MAX_CAUSE_LENGTH` (4096) with `... (N more characters)`. Pass `validate(schema, value, { maxIssues: 1000 })` for a longer list; read the structured `meta`/`issues`, never a parsed `cause` |
| 5 | `redisTier()` (`@ultimat3/cache`) | you cache a value whose encoded form is over 1 MiB in the shared tier: its `set` is now `X_CACHE_TOO_LARGE` (recorded by `bestEffort`, read as a miss), where Redis took it. Cache a projection, or raise the cap where the tier is built — `redisTier({ maxValueBytes: 4_194_304 })` |
| 6 | `REDIS_INVALIDATE_SCRIPT`, `REDIS_TAG_MEMBER_SCRIPT` (`@ultimat3/cache`) | you imported either: both are gone — tag buckets are sorted sets (`t2:`/`e2:`) read with plain paged commands, and the one script left is internal. Delete the import. With `redisTier({ buildId: null })`, a v30 and a v31 pod mid-deploy do not see each other's buckets, so a bust on one misses keys the other wrote until their TTL: deploy with the default `buildId`, or run `redis-cli -u "$REDIS_URL" --scan --pattern '<prefix>:c:*' \| tr '\n' '\0' \| xargs -0 -r redis-cli -u "$REDIS_URL" UNLINK` once the rollout completes |
| 7 | `fromDecimal()` (`@ultimat3/money`) | you match on the code of a parse failure: a string that is not a plain decimal (`'1,299.00'`, `'1e3'`) — and now a non-string (`12.99`, `null`, `undefined`), which was a bare `TypeError` — is `X_MONEY_NOT_DECIMAL` (HTTP 422), where it was `X_MONEY_NOT_INTEGER`. `grep -rn X_MONEY_NOT_INTEGER src/` and switch the branches that guard a `fromDecimal` parse; excess precision and fractional minors keep `X_MONEY_NOT_INTEGER` |
| 8 | anonymous rate-limit keys (`@ultimat3/http`) | you read, seed or alert on an `ip:` key, or count on two IPv6 addresses having two allowances: an anonymous caller's key, and the failed-credential `unauthenticated\|ip:` key, is now its `/64` — `@ultimat3/core`'s `addressNetwork(ip)`: IPv4 whole, an IPv4-mapped IPv6 its IPv4, any other IPv6 `<first four hextets>::/64`. A deploy starts every IPv6 bucket full once. Read keys through `addressNetwork`; a dashboard filtering `ip:2001:db8::1` filters `ip:2001:db8:0:0::/64` |
| 9 | `cors.origins` (`@ultimat3/http`) | an entry is not its own `URL.origin` — a trailing slash, a capital, the scheme's default port, no scheme: `X_CORS_CONFIG_INVALID` at boot, where it was accepted and matched nothing. Write the form the `fix:` names: `configureHttp({ cors: { origins: ['https://app.com'] } })` |
| 10 | `MAX_WIRE_ISSUES` (`@ultimat3/action`) | you import it: TS2305. Import `MAX_ISSUES` from `@ultimat3/schema` — the same 100, now the cap validation itself stops at, so the server and the typed client cannot disagree |
| 11 | object keys (`@ultimat3/storage`) | a key has a segment ending in `.` or a Win32 device name (`CON`, `nul.txt`, `com1.log`): `X_STORAGE_PATH_UNSAFE` on every disk, where s3 took it (Windows drops the trailing dot, so `.meta.` IS the reserved `.meta`). A `:` is refused only by a local disk on Windows (an NTFS stream); the fix names the key with `-`. Find them with `aws s3 ls s3://<bucket> --recursive \| grep -iE '\.(/\|$)\|(^\|/)(con\|prn\|aux\|nul\|com[0-9]\|lpt[0-9])(\.\|/\|$)'`, copy each to a key without them, and build keys with `scopedKey`/`joinKey` |
| 12 | `put()`/`putStream()` `contentType`, `cacheControl` (`@ultimat3/storage`) | either holds a byte outside printable ASCII (a line break, a non-ASCII character): `X_INVARIANT` on every disk, where local stored it and s3 answered `X_STORAGE_WRITE_OUTCOME_UNKNOWN`. Pass a plain header value — `put(key, body, { contentType: 'text/plain' })` |
| 13 | `StorageDriver.stream` / `streamRange` (`@ultimat3/storage`) | you implement a driver: both take an optional last argument `{ etag }`, and `/_storage` passes it. Honour it — another revision is `X_STORAGE_OBJECT_CHANGED` (409) — or the route serves an overwrite under the old ETag. A driver that ignores it still compiles |
| 14 | an MCP read's denial, and the `ActionDeniedError` / `QueryDeniedError` constructors (`@ultimat3/query`, `@ultimat3/action`) | you read `QueryDeniedError.denial` from an MCP tool call, or filter `PolicyDecisionEvent.surface` for agent reads: an MCP read is judged on policy's `mcp` surface, as an MCP action always was, so `.denial` is `{ surface: 'mcp', isError, content }` and the event says `'mcp'`, where both said `'job'`. Read the code and reason off the error (`error.code`, `error.cause`), or switch on `denial.surface`. If you construct either error yourself: TS2554 — pass `guardPrimitive(kind, policy, subject, surface)`'s answer from `@ultimat3/policy`, the one argument both now take |
| 15 | `channel()` with a `catchUp` query (`@ultimat3/realtime`) | the query's `policy` is not the very object the `channel()` call passes: `X_CHANNEL_CATCHUP_POLICY_MISMATCH` at load. The catch-up read is served at `GET /_x/query/<name>` with the channel params as input, so a wider rule (a bare `can('<resource>:read')` beside a channel rule comparing a param to the actor) answered any caller what the subscribe refuses. Export the channel's rule from the feature's `policy.ts` and pass it as both `policy:`s. A name-only `catchUp: { name }` (a browser `channelRef`) is not checked |
| 16 | `networkPolicy.egress` in the framework chart and the one `x new` writes (`docker/helm`) | a pod dials a link-local address — `169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`, `64:ff9b::a9fe:a9fe` — or a port-53 resolver outside the cluster: egress is filtered by default, where `egress: []` left it open. The cloud metadata endpoint is the point; a pod reading node credentials from it now times out. Private ranges, every cluster pod and every public address stay reachable. Give the pod a workload identity (IRSA, Workload Identity) instead of the node's, or set `networkPolicy: { egress: [] }` to keep v30's open egress. An existing app's `docker/helm/values.yaml` is its own and keeps what it has until you paste the default in |
| 17 | `?_first=` over HTTP (`@ultimat3/query`) | a client pages a read past 500 rows: `_first` above `MAX_WIRE_PAGE_SIZE` (500) is `400 X_INPUT_INVALID`, where the route took up to 10,000. Declare the read's own bound — `query({ maxPage: 2000, ... })`, up to 10,000 (`X_QUERY_MAX_PAGE_INVALID` outside it) — or page with a smaller `first`. A server `read.page()` is unchanged; `openapi.json`'s `maximum` follows `maxPage` |
| 18 | `PreferenceStore` (`@ultimat3/notify`) | you wrote your own store: TS2741 / TS2353. `allows(query)` is replaced by `allowsMany(query)`, asked once per chunk of at most `NOTIFY_CHUNK_SIZE` (500) recipients per channel and answering the ids that may be reached (an id it omits is suppressed on that channel only). Turn the per-recipient read into one: `allowsMany: ({ recipients, notifier, channel, ctx }) => prefs.allowed(recipients.map((r) => r.id), notifier, channel, ctx.now())`. `allowAllPreferences()` and `memoryPreferenceStore()` already do. A fan-out's delivery steps are now `deliver:<channel>:chunk-<n>`; a run mid-flight across the deploy re-runs its chunks and the delivery ledger answers `sent` for whoever it already reached |
| 19 | `mcpTools()` (`@ultimat3/mcp`) | you serve a remote server's tools on your own `/mcp` through `include: 'exposed'`: the remote actions are built `expose: false`, so they leave your `tools/list` (an in-app `agent()` is still offered them — they are declared `agents: true`). Opt that server in — `mcpTools({ name, url, allow, policy, lock, expose: true })` — knowing your `/mcp` then answers for the third party's tools. A remote whose tool list moves without a `list_changed` notification is now refused `X_MCP_REMOTE_TOOL_CHANGED` within `reverifyMs` (default 3,600,000) rather than at the next restart: run `x mcp lock <name>` after reviewing the diff |
| 20 | the index a tenant table carries (`@ultimat3/entity`) | an entity has a tenant column — `.tenant()`, `entity(name, { tenant })` or an inferred `orgId`: `$describe().indexes` gains `<table>_<tenant>_<pk>_idx` on `(tenant, pk)`, built `concurrently`, unless a key or index already starts with `(tenant, pk)`, and `.tenant()`'s own `<table>_<tenant>_idx` is gone, so `x verify`'s `drift` step is red until `x db gen "tenant indexes"` writes the migration (create the composite concurrently, drop the single-column one). An unindexed tenant page was a sequential scan: 43.7 ms at 500k rows, 1.5 ms on the composite. A table name long enough that the new name passes 63 bytes is `X_INVARIANT_VIOLATED` at `entity()` — rename with `entity(name, { table })` |
| 21 | `IsrStore`, `IsrController.revalidateByTags` / `markStale` (`@ultimat3/render`) | you wrote your own store, or call either controller method: a store method may now answer a promise (`IsrAnswer<T>`) and the controller awaits each one; `revalidateByTags` answers `Promise<readonly string[]>` and `markStale` `Promise<boolean>` — TS2339 on `.length`/`.includes` of the result, or a test asserting on the promise. `await` both. A synchronous store keeps compiling unchanged. Shared across replicas: `runtime.isrStore = storageIsrStore({ disk: disk('isr') })` |
| 22 | a wildcard `allowHosts` rule and `localhost` (`@ultimat3/core`'s `hostDecision`, so `@ultimat3/scraping` and `x shot`) | a scrape or shot under `'*'` or `'*.localhost'` loads `localhost`, `*.localhost` or `localhost.`: refused (`X_SCRAPE_HOST_BLOCKED`, or a `refused: 'host'` ring entry), as `127.0.0.1` already was — the name is loopback by definition, and Chrome sends it around an egress proxy. Name it exactly: `allowHosts: ['*', 'localhost']`. A launched browser with an exit also gets `--proxy-bypass-list=<-loopback>`, so loopback goes through the proxy too; a local target behind a proxy session must be reachable from the proxy |
| 23 | `configureTelemetry({ exporter })`, `noopExporter`, `ReadableSpan` (`@ultimat3/core`) | you installed a span exporter: TS2353 on `exporter` and TS2305 on `noopExporter` — spans are the `span.end` event on the instrumentation bus. Write `const off = subscribe('span.end', (event) => exporter.export(event.payload))` and call `off()` where you used to hand back `noopExporter`; a test does the same with `memoryExporter()`. You build a `ReadableSpan` by hand: add `droppedEventsCount: 0` (TS2741). A span now keeps 128 events (`MAX_SPAN_EVENTS`) and counts the rest. A `switch` over `OtlpSignal` gains `'logs'` |
| 24 | `SENTRY_DSN` beside reporters an app installed itself (the boot in `@ultimat3/cli`; `sentryTransport`, `localErrorSink` in `@ultimat3/core`) | you set `SENTRY_DSN` AND install an error reporter of your own. Your `sentryErrorReporter` is now the only transport — each error is sent once, through your hooks, where the boot used to send it a second time unscrubbed; a reporter that WRAPS it (`{ report: (r) => inner.report(…) }`) is marked with `sentryTransport(wrapper)`. Local sinks keep the DSN transport beside them: `errorGroupsSink` and `memoryErrorReporter` are marked already, and a sink you wrote that keeps reports on the box is marked with `localErrorSink(sink)`. A reporter marked neither way logs `X_ERROR_REPORTER_DSN_UNCLAIMED` once and the DSN goes unused until you mark it |
| 25 | the `jobs.queues` default (`@ultimat3/core`) and `x new`'s `app.config.ts` | `jobs.queues` unset now serves `['default']`, not `['<name>-default']` — the queue a `job()` naming none lands on. Rows still queued on `<name>-default` (`x jobs list --json`), an `enqueue({ queue: '<name>-default' })`, or `WORKER_QUEUES=<name>-default` (`X_WORKER_QUEUE_UNKNOWN` now): list the queue in `jobs.queues`. A config written by `x new` before 31.0.0 says `['<app>-default']`: change it to `['default']` once that queue is empty, or every boot keeps logging the worker's `queue-unregistered` line |
| 26 | the span attributes `@ultimat3/http`, `@ultimat3/jobs` and `@ultimat3/ai` write | a dashboard, alert or trace query reading the old names: the request span says `http.request.method`, `http.response.status_code`, `url.scheme`, `server.address` and `ultimate.request_id` (was `http.method`, `http.status_code`, `http.request_id`); a job's run span is kind `consumer` with `messaging.system`, `messaging.operation.type`, `messaging.destination.name` (the queue), `messaging.message.id`, `ultimate.job.name`, `ultimate.job.attempt`, `ultimate.job.enqueued_by` (was `job.name`, `job.id`, `job.attempt`, `job.enqueued_by`), and a CHILD of the new `job.<name>.enqueue` producer span, not of the request — the row's `traceparent` names the producer, and an enqueue outside any trace now starts one; `ai.llm` is kind `client` with `gen_ai.request.model`, `gen_ai.provider.name`, `gen_ai.response.model`, `gen_ai.usage.input_tokens` / `output_tokens` (was `llm.model`, `llm.provider`, `llm.tokens`), and every other `llm.*` attribute — on `ai.agent` and its `agent.turn` events too — is `ultimate.llm.*`. Rename the keys in the query |
| 27 | `disk()` / `storage().disk()` (`@ultimat3/storage`) | you compare a resolved disk to the driver you declared — `expect(storage.disk('uploads')).toBe(uploads)` fails: `defineStorage` hands out an instrumented view of each driver (every call is a `storage.<verb>` event and client span), the same object on every resolution. Compare `.name`, or keep and call the driver you constructed — a driver held directly reports nothing. A driver's own members (`multipart`, a memory disk's `objects()`) still answer through the view |
| 28 | the container's telemetry boot (`@ultimat3/cli`) | `OTEL_EXPORTER_OTLP_ENDPOINT` is set and the collector has no logs pipeline: the generic endpoint now names logs too, so every process-logger line is posted to `/v1/logs` and a collector without a logs receiver answers each batch with a 404. Add a logs pipeline, or switch the signal off with `OTEL_LOGS_EXPORTER=none` (also `OTEL_TRACES_EXPORTER` / `OTEL_METRICS_EXPORTER`). Every boot also declares `db_client_operation_duration_seconds`, `job_duration_seconds` and `gen_ai_client_token_usage` on `/metrics`: a scrape with a series allowlist drops them until listed |
| 29 | `setStatementObserver`, `statementObserver`, `StatementObserver`, `StatementEvent`, `STATEMENT_ATTRIBUTE` (`@ultimat3/db`); `setRowObserver`, `rowObserver`, `RowObserver`, `RowChange`, `RowBulkChange`, `setCrossTenantObserver` (`@ultimat3/entity`); `setDecisionSink` and its siblings (`@ultimat3/policy`); `recentInvalidations`, `recentTierFailures`, `InvalidationEvent`, `TierFailure` (`@ultimat3/cache`) | you install or read any of them: TS2305. Subscribe on the bus instead — `const off = subscribe('db.statement', (e) => observer.onStatement(e.payload))`, `subscribe('entity.row' \| 'entity.bulk' \| 'entity.cross_tenant', …)`, `subscribe('policy.decision', (e) => sink.record(e.payload))`, `subscribe('cache.invalidate' \| 'cache.tier_failure', …)` from `@ultimat3/core` — and call `off()` where you restored the previous observer; keep your own bounded buffer where you read a `recent*()` list (a cache event carries no `at`: read the clock in the handler). Types: `DbStatementEvent`, `EntityRowEvent`, `EntityBulkEvent`, `PolicyDecisionEvent`, `CacheInvalidateEvent`, `CacheTierFailureEvent`. Every subscriber hears every event — nothing is displaced — and a throwing subscriber is contained by the bus (logged once as `instrument.subscriber_failed`), never the statement's, evaluation's or read's failure; `@ultimat3/testing`'s `statements` fixture now raises its N+1 verdict when it is disposed, not at the looping statement (`statements.verdicts()` reads it earlier) |
| 30 | database spans (`@ultimat3/db`) | a trace backend, dashboard or sampling budget: every statement is now a `db.<verb>` client span in production, not only under `x dev`, with `db.system.name`, `db.query.text` and `db.operation.name` — the old `db.statement` attribute is gone. Rename the key in a trace query; raise the span budget or lower the sample ratio (`OTEL_TRACES_SAMPLER_ARG`) if a statement-heavy request now exceeds it |
| 31 | `addLogSink` (`@ultimat3/core`) | you tee the process logger's lines: TS2305 on `addLogSink` — the tee is the `log.record` event on the instrumentation bus. Write `const off = subscribe('log.record', (event) => store(event.payload))`: the payload is the line's `at`, `level`, `message` and redacted `fields` (not the rendered JSON string — `JSON.stringify` it if you stored lines), and `off()` is the unsubscribe `addLogSink` returned. A throwing subscriber is still swallowed, and is no longer reported as `log.sink_failed`. The test seam that replaces the streams is `installLogSink` (it was `setLogSink`) |
| 32 | `setChannelTransport`, `resetChannelTransport`, `selectTransport` (`@ultimat3/realtime`) | you called a setter or the selector yourself: TS2305 on `setChannelTransport`/`resetChannelTransport` — an app's bus is `transport` in `export const runtime = { … }` (`apps/<app>/runtime.ts`); a driver or a boot imports `installChannelTransport` from `@ultimat3/realtime/adapter`, whose release is the test reset. TS2559 on `selectTransport(env, config.realtime, opts)`: drop the second argument. `NATS_URL` set now selects NATS with no config key, and any other variable selects nothing — an app that named `urlEnv: 'BUS_URL'` renames its variable to `NATS_URL` or hands a `NatsTransport` to `runtime.ts` |
| 33 | `setFailureStore` (`@ultimat3/core`) | you installed a failure store yourself: TS2305 — set `failureStore` in `export const runtime = { … }` (`apps/<app>/runtime.ts`); a boot or a test harness imports `installFailureStore` from `@ultimat3/core/adapter`, and calls the function it returns to restore (it no longer returns the previous store) |
| 34 | `MasterKeySource`, `MasterKeyRef.source`, `SecretsInstallReport.keySource` (`@ultimat3/core`) | you named the type or switched on `'env' \| 'file'`: TS2305 on `MasterKeySource` — the field is the source's `name`, a `string`; compare it as before or widen your switch. A KMS/Vault key is a `SecretSource` (`{ name, masterKey({ root, env }) }`, from `@ultimat3/core/adapter`) set as `secretSource` in `runtime.ts`, never an exported `ULTIMATE_SECRETS_KEY` written by a wrapper script |
| 35 | `realtime.transport`, `realtime.urlEnv`, `REALTIME_TRANSPORTS`, `RealtimeTransport` (`@ultimat3/core`), all removed | your `app.config.ts` writes either key: `X_CONFIG_INVALID` naming its replacement — delete the line; set `NATS_URL` for every realtime role (rename a variable `urlEnv` named), or pass any other `Transport` as `transport` in `runtime.ts`. TS2305 on the two type names |
| 36 | `setJobDriver`, `setEventBus` (`@ultimat3/jobs`), `setMailDriver` (`@ultimat3/mail`), `setIdempotencyStore`, `setMeterStore` (`@ultimat3/action`), `setNotifyStores` (`@ultimat3/notify`), and their resets | you installed a backend or reset one yourself: TS2305 — set it in `export const runtime = { … }` (`apps/<app>/runtime.ts`): `jobs`, `eventBus`, `mail`, `idempotencyStore`, `meterStore`, `notifyStores`. A driver's author, a boot or a test harness imports `installJobDriver`, `installEventBus`, `installMailDriver`, `installIdempotencyStore`, `installMeterStore`, `installNotifyStores` and `resetJobDriver`, `resetEventBus`, `resetMailDriver`, `resetIdempotency`, `resetMeterStore`, `resetNotifyStores` from `@ultimat3/<pkg>/adapter` — never the `.` barrel. Each `install*` returns a release that removes that install alone, in any order: call it where you called the old setter a second time to put one back |
| 37 | `httpServer({ rateLimitStore })`, `installRateLimitStore`, `adoptRateLimitStore` (`@ultimat3/http`), `configureAuthLimiters`, `configureTotpReplay` (`@ultimat3/auth`), `setScrapeDriver` (`@ultimat3/scraping`), and their resets | you passed a store to `httpServer` or called an installer yourself: TS2353/TS2305 — set `rateLimitStore`, `authLimiter`, `totpReplay` or `scrapeDriver` in `export const runtime = { … }` (`apps/<app>/runtime.ts`); every server's limiter counts in that one store. A boot or test harness imports `installRateLimitStore` from `@ultimat3/http/adapter`, `installAuthLimiters`/`installTotpReplay` (renamed from `configure*`) from `@ultimat3/auth/adapter`, `installScrapeDriver` from `@ultimat3/scraping/adapter` — each answers its release — and `resetRateLimitStore`, `resetAuthLimiters`, `resetTotpReplay`, `resetScrapeDriver` from the same subpaths, never `.` |
| 38 | `ScrapeClock`, `TestScrapeClock`, `systemScrapeClock`, `noWaitClock`, `testScrapeClock`, `scrapeClock`, `setScrapeClock`, `resetScrapeClock` (`@ultimat3/scraping`), `configureFlags({ clock })` (`@ultimat3/flags`) | TS2305 / TS2353 — import `SleepClock`, `FrozenClock`, `systemClock`, `noWaitClock`, `frozenClock`, `ambientClock` from `@ultimat3/core`; replace `setScrapeClock(c)` … `resetScrapeClock()` with `const release = installClock(c)` (`@ultimat3/core/adapter`) … `release()`; drop `clock` from `configureFlags` and set `clock` in `apps/<app>/runtime.ts`. A test that asserted a frozen clock advanced on an already-aborted sleep now reads 0 |
| 39 | `AuditSink` (`@ultimat3/admin`) | TS2305 on the import — `import type { AuditSink } from '@ultimat3/core/adapter'` and type the sink `AuditSink<AuditEntry>` |
| 40 | `associate`, `associations`, `Association`, `AssociationMap`, `buildMany`, `createMany`, `Persister` (`@ultimat3/testing`) | TS2305/TS2353/TS2339 — `associations: { orgId: associate(orgs, (o) => o.id) }` becomes `belongsTo: { org: belongsTo(orgs, 'orgId') }` (keep `orgId` in `defaults`); rename `buildMany`/`createMany` to `buildList`/`createList`; a hand-written persister is `insert(entity, row)` answering the stored row — or delete it and `usePersister(entityPersister({ driver }))`. A test that asserted `create()` returned the BUILT row now sees the stored one (defaults filled); a test that expected `X_TEST_FACTORY_NOT_PERSISTED` for a real `entity()` now writes to `defaultDriver()`. 31.0.0–31.1.0 widened a string literal in `defaults` to `string` (TS2322 on an `enumerated` column); 31.2.0 keeps it, so an `as const` added for that can go |
| 41 | `configureAi({ gateway })` (`@ultimat3/ai`) | TS2353 on `gateway` — set `aiGateway` in `export const runtime = { … }` (`apps/<app>/runtime.ts`); keep `configureAi` for `embedder`, `semanticCache`, `redact` only. A test installs one with `const release = installAiGateway(gateway)` from `@ultimat3/ai/adapter` and calls `release()` after |
| 42 | `RuntimeOverrides.syncAuthenticate` (`@ultimat3/cli`) | TS2353 on `syncAuthenticate` in `runtime.ts` — delete it; state a token's lifetime as `configureAuthenticator(resolve, { credentialTtlMs })`. A `<app>/packages/db/factories.ts` exporting `factories` is now linted by `unit`: `X_TEST_FACTORY_INVALID` names the factory and trait to fix |
| 43 | `setAuditSink`, `resetAuditSink`, `configureErrorReporting({ reporter })` (`@ultimat3/core`) | TS2305 / TS2322 (`reporter` is `never`) — set `auditSink` / `errorReporter` in `export const runtime = { … }` (`apps/<app>/runtime.ts`), not at module scope. A test: `const release = installAuditSink(sink)` / `installErrorReporter(reporter)` from `@ultimat3/core/adapter`, `release()` after — or `swapAdapter('auditSink', sink)` from `@ultimat3/testing`. `configureErrorReporting` keeps `clock`, `release`, `environment`, `enabled`. Through 31.1.0, `x exercise` and `x build`'s measurement did not read `runtime.ts`, so the sink declared there was missing in both ("Not breaking, but you will see it", below); 31.2.0 reads it, and a memory sink installed in `apps/web/exercise.ts` or `prerender.ts` as the workaround can be deleted |
| 44 | `configureKdfGate`, `resetKdfGate` (`@ultimat3/auth`) | TS2305 — `const release = installKdfGate({ maxConcurrent, maxQueued })` from `@ultimat3/auth/adapter`, `release()` (or `resetKdfGate()`, same subpath) after |
| 45 | `RuntimeOverrides.storage` (`@ultimat3/cli`) | TS2322 when `runtime.ts` passes `defineStorage({ … })` — pass the driver (`storage: s3Driver({ … })`): it is the default disk under the driver's `name`. Several disks: `defineStorage()` in `app.config.ts`, which wins |
| 46 | `jobDriverConformance`, `budgetStoreConformance`, `BudgetStoreLike` (`@ultimat3/testing`) | TS2305 — import them from `@ultimat3/testing/conformance`, where every port's suite lives; `behavesLike` stays on `@ultimat3/testing` |
| 47 | a malformed uuid in a repository write (`@ultimat3/entity`) | a test that expected `X_DB_STATEMENT_FAILED` (Postgres 22P02) for `repo.insert({ id: 'not-a-uuid' })` now sees `X_INVARIANT_VIOLATED`, raised before the statement in both drivers — and memory no longer stores the row: expect the new code |
| 48 | `PushSubscriptionRecord.actorId` (`@ultimat3/pwa`) | TS2322 where code builds a record with `actorId: null` — store it for `ctx.actor.id`, as `pushSubscribe()` does; an anonymous visitor has no subscription. At runtime both stores now refuse a missing or empty `actorId` with `X_PWA_PUSH_SUBSCRIPTION_INVALID` before writing (Postgres answered a not-null violation; memory stored it). A custom `PushSubscriptionStore` proves the same with `pushSubscriptionStoreConformance` |
| 49 | the default delivery ledger (`@ultimat3/notify`) | you deploy (staging or production) with no `notifyStores.ledger` in `runtime.ts` and a notifier runs: its first claim is `X_NOTIFY_STORE_MISSING`, where a memory ledger answered — one per process, so a replay on another replica or after a restart sent twice. Set `notifyStores: { ledger: postgresDeliveryLedger({ executor: dbExecutor() }) }` in `export const runtime = { … }` (`apps/<app>/runtime.ts`); the boot already applies `x_notify_deliveries`. Name every store you keep in that one object — it replaces, never merges. Development and test keep the memory default |
| 50 | `configureAi({ embedder, semanticCache })` (`@ultimat3/ai`) | TS2353 on `embedder` / `semanticCache` — set them in `export const runtime = { embedder, semanticCache }` (`apps/<app>/runtime.ts`); `semanticCache` is the same `(scope) => SemanticCache` factory. `configureAi` keeps `redact` only. A test: `const release = installAiEmbedder(embedder)` / `installSemanticCache(factory)` from `@ultimat3/ai/adapter`, `release()` after — or `swapAdapter('embedder', …)` from `@ultimat3/testing`. Prove one with `embedderConformance` / `semanticCacheFactoryConformance` from `@ultimat3/testing/conformance` |
| 51 | `configureMetrics({ exporter })` (`@ultimat3/core`) | TS2353 on `exporter` — subscribe it: `const release = subscribe('metric.export', (event) => exporter.export(event.payload))`, `release()` to uninstall; `exportMetrics()` / `startMetricExport(ms)` publish the tick as before. `configureMetrics` keeps `clock` and `enabled`. With `OTEL_EXPORTER_OTLP_ENDPOINT` set the boot already subscribes `otlpMetricExporter()` |
| 52 | `oauthLogin` (`@ultimat3/auth`) — its paths, cookie and `restartAt` | the routes moved from `/auth/oauth/:provider[/callback]` to `/auth/sso/:provider[/callback]` (`oauthStartPath`/`oauthCallbackPath`/`OAUTH_*_ROUTE_PATH` answer the new values; the call and its options are unchanged). **Before deploying, add `https://<origin>/auth/sso/<provider>/callback` as an allowed redirect URI at each IdP** (GitHub, Google, your OP) — keep the old one until the deploy is out — and point every sign-in link at `/auth/sso/<provider>`. A login started before the deploy fails its callback once (`X_OAUTH_STATE_INVALID`: the state cookie is now `__Host-x_sso_<provider>`); the user starts again. `restartAt(provider)` and every OAuth `fix:` name `/auth/sso/<provider>`. `oauthDenied` and `OAUTH_ROUTE_STATUS` keep their names on `@ultimat3/auth`; a deep import from `./oauth-route` moves to the barrel. The base path is fixed (`OAUTH_BASE_PATH`, `packages/auth/src/oauth-paths.ts`): a mid-roll pod answers on one path only, so both URIs stay registered until the roll completes. **Can't re-register the redirect URI at your IdP?** Keep the old one: `oauthLogin(auth, { callbackPath: '/auth/oauth/:provider/callback' })`, then mount `callback.path` (not `OAUTH_CALLBACK_ROUTE_PATH`); the start link stays `/auth/sso/<provider>`. **Hand-built callback?** From 31.2.0, `readHandshakeCookie` opens the cookie `oauthLogin().start` sets, so a `beginOAuth` + `handshakeCookie` start leg written as a workaround can be deleted; its in-flight cookies (`__Host-x_oauth_<p>`) are still read until 32.0.0 |
| 53 | the raw-CDP launcher (`@ultimat3/testing` → `@ultimat3/scraping/cdp`) | an e2e suite imports `findChrome`, `launchChrome`, `CHROME_PATH_ENV`, a `Cdp*Error` or `E2E_BROWSER_CLOSE_MS` from `@ultimat3/testing` (TS2305, no exported member): `bun add -d @ultimat3/scraping`, then `import { findChrome, LAUNCHED_CLOSE_MS } from '@ultimat3/scraping/cdp';` — `E2E_BROWSER_CLOSE_MS` is `LAUNCHED_CLOSE_MS`, the same value. Everything e2e-shaped (`openE2eBrowser`, `E2E_BROWSER_OPEN_MS`, `installE2eDriver`, …) stays on `@ultimat3/testing` |
| 54 | `welcomeMail`, `verifyEmailMail`, `resetPasswordMail`, `inviteMail`, `mfaEnrolledMail`, `securityAlertMail`, their `*Input` schemas and types, `MFA_METHODS`, `FRAMEWORK_MAILS` (`@ultimat3/mail`) | you import one (TS2305), or send a mail by one of the ids `welcome`, `verify-email`, `reset-password`, `invite`, `mfa-enrolled`, `security-alert` without declaring it — importing the package no longer registers them. Declare your own: `export const welcomeMail = defineMail<{ name: string }>({ id: 'welcome', subject: 'mail.welcome.subject', input: t.object({ name: t.string }), template: ({ data }) => [blocks.heading('mail.welcome.heading', { name: data.name })] })`, and carry every `mail.<id>.*` key it renders in `packages/i18n/catalogs/<locale>.json` — the base catalog keeps `mail.footer.*` only. Email verification and password reset are untouched: `@ultimat3/auth` sends `auth.email-verify` / `auth.password-reset` from your catalog, as before |
| 55 | `noopMetricExporter` (`@ultimat3/core`) | you import it (TS2305): delete the import and what it was handed to — exporting nothing is subscribing nothing to `metric.export` (entry 51). A test that needs an exporter value uses `memoryMetricExporter()` |
| 56 | `AuditPrimitive`, `AuditRecord.primitive` (`@ultimat3/core`); `subjectErase()`'s audit record (`@ultimat3/jobs`) | an exhaustive `switch (record.primitive)` in your audit sink: add `case 'job':`. A report over `x_audit.primitive = 'action'` that meant to include GDPR erases adds `'job'` — an erase now records `{ primitive: 'job', surface: 'job' }`. An action a job enqueued still records `primitive: 'action'` on surface `'job'` |
| 57 | `grantUpload({ quarantine })`, `releaseQuarantine`, `ReleaseQuarantineInput`, `quarantineKey`, `quarantinePrefix`, `isQuarantinedKey`, `QUARANTINE_SEGMENT` (`@ultimat3/storage`) | you use the quarantine flow: TS2353 on `quarantine`, TS2305 on the rest. Delete the option; a review queue or async vendor scan becomes an `uploadScanner` in `apps/<app>/runtime.ts` that answers `{ verdict: 'hold', reason }` for an upload — keyed by the new `ScanInput.pendingKey` — until your own store says cleared, then `{ verdict: 'clean' }`. A hold is `X_STORAGE_QUARANTINED` (409; `meta` is now `{ key, scanner, reason }`), the upload kept pending. That scanner declares `holds: true` — `{ name, holds: true, scan }` — or its `hold` is `X_INVARIANT` and nothing is attached; with it, a scanner that cannot answer is always `X_STORAGE_SCAN_UNAVAILABLE`, even under `onScanUnavailable: 'accept'`. An exhaustive `switch` over `ScanVerdict` gains `'hold'`. **Before deploying, with objects still under `org/*/pending/quarantine/`:** install the holding scanner first, or those keys promote like any pending key — unscanned if no scanner is installed |
| 58 | `RetryPolicy`, `providerGateway({ retry })`, `DEFAULT_GATEWAY_RETRY`, `backoffMs` (`@ultimat3/ai`) | you import the type (TS2305) or pass a gateway `retry` (TS2353 on `baseDelayMs`): `import type { RetryPolicy } from '@ultimat3/core'`, and `retry: { attempts: 3, baseDelayMs: 500, maxDelayMs: 8_000 }` becomes `retry: { attempts: 3, base: 500, max: 8_000, jitter: 'full' }` — `jitter` is required. `curve`, `factor` and `timeBudgetMs` (the whole call, across every provider) are now honoured |
| 59 | `BackoffPolicy` and every `backoff:` option (`@ultimat3/realtime`: `clientTransport`, `socketEngine`, `natsTransport`, the replicator, `deviceAgent`) | you import `BackoffPolicy` (TS2305) or pass a `backoff` (TS2353 on `baseMs`): `backoff: { baseMs: 500, maxMs: 30_000, factor: 2, jitter: 'full' }` becomes `backoff: { base: 500, max: 30_000, factor: 2, jitter: 'full' }`; type it `Pick<RetryPolicy, 'base' \| 'max' \| 'factor' \| 'curve' \| 'jitter'>` with `RetryPolicy` from `@ultimat3/core`. Reading `defaultBackoff.baseMs` / `.maxMs`: `.base` / `.max`. `curve` is now honoured |
| 60 | `retry.jitter` on a `job()` (`@ultimat3/jobs`) | you set it (TS2322 on a boolean): `jitter: false` → `jitter: 'none'`, `jitter: true` → `jitter: 'equal'` — the same delays; `'full'` is new. Omitted is unchanged (`'equal'`). A boolean that reaches `job()` from JS or JSON config is refused at declaration: `X_JOB_DECLARATION_INVALID` |
| 61 | `setLogSink` (`@ultimat3/core`) | you install a log sink in a test or preload (TS2305): `const previous = setLogSink(sink); … setLogSink(previous)` becomes `const release = installLogSink(sink); … release()` — the release removes only this install, in any order. `installLogSink(undefined)` routes lines back to the real streams until released. An app scaffolded by `x new` (or given `x g sign-in`) before 31.0.0 has `apps/web/app/auth/dev-actor.test.ts` calling `setLogSink`: the same edit |
| 62 | `Row` (`@ultimat3/realtime`) | you import realtime's `Row` (TS2305): `import type { LiveRow } from '@ultimat3/realtime'` — same shape, new name. A `Row` imported from `@ultimat3/core` is a different type and unchanged |
| 63 | `Surface` (`@ultimat3/seo`) | you import it from seo (TS2305): `import type { Surface } from '@ultimat3/core'`. `RouteRecord.surface` is `Exclude<Surface, 'shared'>` — still `'site' \| 'app' \| 'api'` |
| 64 | `SURFACES` (`@ultimat3/render`) | you import the value from render (TS2305): `import { SURFACES } from '@ultimat3/core'`. The `Surface` type still comes from either |
| 65 | `SearchIndex` (`@ultimat3/entity`) | you wrote your own adapter (Meilisearch, Typesense) — TS2741: add `list({ entity, tenant?, after, limit }) → { entries: { tenant, id, version }[], next: string \| null }`, every live (non-removed) document of the entity, paged in a stable order, `tenant` omitted = every tenant. Prove it with `behavesLike(searchIndexConformance, () => yours)` from `@ultimat3/testing/conformance`; a Postgres-backed subject may pass `everyTenant: (read) => crossTenant(reason, read)` |
| 66 | `reindex({ source })` (`@ultimat3/jobs`) | your `source` is narrowed by a filter (`db.posts.where({ published: true })`): the new sweep removes every indexed document that `source` does not read, so it now EMPTIES the index of the other rows — pass the whole table (`source: () => db.posts`). The backfill's checksum changed: a pass already recorded completed re-runs only with `{ force: true }` (`x db backfill <name> --write --force --json`) |
| 67 | `registerAction`, `registerActions` (`@ultimat3/action`), `registerQuery`, `registerQueries` (`@ultimat3/query`) | you call one (TS2305): hand the module to `defineApi({ actions, queries })` — the one path — or, if you are writing a loader, import it from `@ultimat3/action/loader` / `@ultimat3/query/loader`. A `<slice>/live/<name>.live.test.ts` that `x g query --live` wrote before 31.0.0 says `const live = registerQuery('feed', feed);`: write `const live = defineApi({ queries: { feed } }).queries.feed;` with `import { defineApi } from '@ultimat3/action';`. An app module or test importing a `./loader` is `X_BOUNDARY_LOADER_IMPORT` on `x verify --only boundaries` |
| 68 | `x g app` / `x g package` (`@ultimat3/cli`) | a script passes a slice flag (`--feature`, `--surface`, `--live`, `--admin`, `--locales`, `--at`, `--app`, `--permission`): `X_CLI_BAD_FLAG` where the flag was ignored. Drop it — a workspace generator reads `--force` and `--dry-run` only |
| 69 | a `defineDriver` store declaring `'upsert'` (`@ultimat3/entity`) | your store merges an upsert collision itself: pass the merged row through `advanceVersion(entity, stored, merged, (p) => plan.set.includes(p))` from `@ultimat3/entity/adapter`, or `entityDriverConformance` fails "a searchable entity's upsert collision in the same ms is a newer version" Every searchable entity's version is now strictly increasing per row: a test asserting `updatedAt` equals a frozen clock after a second write in the same ms expects `+1 ms`, and a `defineDriver` store's `updateWhere` on a searchable entity past `MAX_ASSERTED_ROWS` rows is `X_INVARIANT_VIOLATED` |
| 70 | `grantUpload({ target })`, `grantMultipart({ target })` with an `uploadScanner` installed (`@ultimat3/storage`) | a targeted grant: `X_STORAGE_TARGET_UNSCANNED` (500). Drop `target` and call `promoteAttachment({ disk, key, orgId, target, policy })` once the upload lands, so the scanner sees it. Without a scanner nothing changes |
| 71 | `SearchIndex.index` (`@ultimat3/entity`) | you wrote your own adapter: `index(documents, options?)` takes `{ committed?: boolean }`. `committed: true` (the write path) replaces a TOMBSTONE whatever the versions say — a key deleted and written again is live — and against a held document still keeps only newer; unset (`reindex()`) keeps the tombstone's stale guard. `searchIndexConformance` checks it |
| 72 | `DriverRepo.update` in a `defineDriver` store (`@ultimat3/entity`) | your store's `update` takes a third argument `advance?: { property, stepMs }` (`DriverAdvance`, `@ultimat3/entity/adapter`): write `advance.property` per matched row as the later of the patch's instant and that row's stored one + `stepMs`, atomically with the write — in code, `advanceVersion(entity, row, { ...row, ...patch }, (p) => p === advance.property)`. A store that ignores it fails `entityDriverConformance` |
| 73 | `rowKey` of a key holding a `timestamp()` (`@ultimat3/entity`) | a searchable entity has an instant in its primary key (every partitioned table): its search-index ids are now spelled ISO 8601 UTC, where they were `String(date)` in the process zone. Run its `reindex()` once — `x db backfill <name> --write --force --json` if a pass completed: the sweep removes the old spellings, the rows phase writes the new. Cursors are unaffected |
| 74 | every package's `.` barrel (all `@ultimat3/*` but `create-ultimate`) | you import one of the 1,409 names that left `.` — TS2305, no exported member. Look it up in [`v31-barrel-removals.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/history/v31-barrel-removals.md): listed under "now on `./adapter`" (46 names), import it from `@ultimat3/<pkg>/adapter`; listed under "no longer exported" (1,363), it was internal — an error factory or class is matched by code instead (`import { isUltimateError } from '@ultimat3/core'`, then `isUltimateError(e) && e.code === 'X_…'`), a `*_ERROR_CODES` table by the package's `<Pkg>ErrorCode` type where it has one; otherwise compare `e.code` to the code string — and anything else through the kept factory and its option and result types, which stay on `.` |

### Every removed setter, and the `runtime.ts` field that replaced it

One lookup for entries 32–38, 41, 43 and 50. A backend is swapped in ONE place, `export const runtime = { … }` in `apps/<app>/runtime.ts`; the installer beside each field is what the boot calls, and what a harness of your own imports — a test uses `await swapAdapter(port, impl)` from `@ultimat3/testing`. Each port's interface, reference implementation and conformance suite: [Adapters](Adapters).

| Removed in 31.0.0 | `runtime.ts` field | The installer, on the package's `./adapter` | Entry |
|---|---|---|---|
| `setJobDriver` (`@ultimat3/jobs`) | `jobs` | `installJobDriver` (`@ultimat3/jobs/adapter`) | 36 |
| `setEventBus` (`@ultimat3/jobs`) | `eventBus` | `installEventBus` (`@ultimat3/jobs/adapter`) | 36 |
| `setMailDriver` (`@ultimat3/mail`) | `mail` | `installMailDriver` (`@ultimat3/mail/adapter`) | 36 |
| `setIdempotencyStore` (`@ultimat3/action`) | `idempotencyStore` | `installIdempotencyStore` (`@ultimat3/action/adapter`) | 36 |
| `setMeterStore` (`@ultimat3/action`) | `meterStore` | `installMeterStore` (`@ultimat3/action/adapter`) | 36 |
| `setNotifyStores` (`@ultimat3/notify`) | `notifyStores` | `installNotifyStores` (`@ultimat3/notify/adapter`) | 36 |
| `setFailureStore` (`@ultimat3/core`) | `failureStore` | `installFailureStore` (`@ultimat3/core/adapter`) | 33 |
| `setChannelTransport`, `selectTransport` (`@ultimat3/realtime`); the two deleted realtime transport config keys (entry 35) | `transport` | `installChannelTransport` (`@ultimat3/realtime/adapter`) | 32, 35 |
| `MasterKeySource` (`'env' \| 'file'`, `@ultimat3/core`) | `secretSource` | `installSecretSource` (`@ultimat3/core/adapter`) | 34 |
| `setScrapeDriver` (`@ultimat3/scraping`) | `scrapeDriver` | `installScrapeDriver` (`@ultimat3/scraping/adapter`) | 37 |
| `httpServer({ rateLimitStore })`, `installRateLimitStore` on the barrel (`@ultimat3/http`) | `rateLimitStore` | `installRateLimitStore` (`@ultimat3/http/adapter`) | 37 |
| `configureAuthLimiters` (`@ultimat3/auth`) | `authLimiter` | `installAuthLimiters` (`@ultimat3/auth/adapter`) | 37 |
| `configureTotpReplay` (`@ultimat3/auth`) | `totpReplay` | `installTotpReplay` (`@ultimat3/auth/adapter`) | 37 |
| `setScrapeClock` (`@ultimat3/scraping`), `configureFlags({ clock })` (`@ultimat3/flags`) | `clock` | `installClock` (`@ultimat3/core/adapter`) | 38 |
| `configureAi({ gateway })` (`@ultimat3/ai`) | `aiGateway` | `installAiGateway` (`@ultimat3/ai/adapter`) | 41 |
| `setAuditSink` (`@ultimat3/core`) | `auditSink` | `installAuditSink` (`@ultimat3/core/adapter`) | 43 |
| `configureErrorReporting({ reporter })` (`@ultimat3/core`) | `errorReporter` | `installErrorReporter` (`@ultimat3/core/adapter`) | 43 |
| `configureAi({ embedder })` (`@ultimat3/ai`) | `embedder` | `installAiEmbedder` (`@ultimat3/ai/adapter`) | 50 |
| `configureAi({ semanticCache })` (`@ultimat3/ai`) | `semanticCache` | `installSemanticCache` (`@ultimat3/ai/adapter`) | 50 |

A setter still on a package's `.` barrel is `X_ADAPTER_PORT_INCOMPLETE` on the `boundaries` step unless `scripts/lib/adapter-port-pins.ts` names why it selects no backend.

### Not breaking, but you will see it

| What moved | Do |
|---|---|
| `x verify`'s `manifest` step is red, `X_MCP_APP_UNMOUNTED`, when `ai.mcp.expose` is `true` — **the default**, so an `app.config.ts` that never names it counts — and no `apps/web/mcp.ts` exports `mcp` (`As of 30.4.0`; before, the boot only logged it while `POST /mcp` answered 404). An app scaffolded before `x new` wrote that file hits it on its first 31.0.0 gate | mount it as `x new` does: `apps/web/mcp.ts` exporting `export const mcp = appMcp({ resolveToken: resolveAgentToken })`, `appMcp` from your `@<app>/mcp` package and `resolveAgentToken` from `./app/auth/agent-token` — copy those files (and `packages/mcp/src/index.ts`, if you have no `@<app>/mcp`) from a fresh `bunx create-ultimate`. With no catalog package, the error's own fix is the whole file: `export const mcp = defineAppMcp({ include: 'exposed', resolveToken })` (`@ultimat3/mcp`), `resolveToken` answering an agent or `null`. No agent surface wanted: `ai: { mcp: { expose: false } }` in `app.config.ts` |
| `verifyApiKey` (`@ultimat3/auth`) refuses every key with `X_API_KEY_INVALID` when the stored `prefix` is not the one the bearer parses to: since 31.0.0 it compares `parseApiKey(bearer).prefix` — always `ult_<env>_<id>` — to `record.prefix` (`packages/auth/src/api-keys.ts`, `verifyApiKey`). An app that minted keys itself, or stores a display prefix of its own (`acme_<env>_<id>`, a truncated `ult_prod`), passed on 30.x and fails every key now. A bearer not shaped `ult_<env>_<id>_<secret>` was already refused by `parseApiKey` before 31 | list the rows that cannot match: `psql "$DATABASE_URL" -c "select id, prefix from x_api_keys where prefix !~ ('^ult_[a-z0-9-]+_' \|\| id \|\| '$')"`; for each, `update x_api_keys set prefix = 'ult_<env>_' \|\| id where id = '<id>'`, `<env>` the second segment of the bearer that key's holder sends. A custom `ApiKeyStore` answers `prefix` exactly as `issueApiKey` wrote it |
| a unique collision under the memory driver — what a factory's `create()` writes to in a test since entry 40 — is `X_DB_UNIQUE_VIOLATION` with no SQLSTATE: `sqlState(e)` (`@ultimat3/db`) answers `undefined`, where Postgres answers `23505`, so a race handler matching `sqlState(e) === '23505'` passes in production and fails its test (`packages/entity/src/driver-errors.ts`, `entityUniqueViolation`) | match the code, which both drivers raise: `isUltimateError(e) && e.code === 'X_DB_UNIQUE_VIOLATION'` (`isUltimateError` from `@ultimat3/core`); `meta.constraint` names the constraint on both. Through 31.1.0 only the code matches under memory; fixed in **31.2.0**, from which the memory driver and every `defineDriver` store carry `23505` too and `sqlState(e) === SQLSTATE.uniqueViolation` (`@ultimat3/db`) also matches |
| `x exercise` reports `X_AUDIT_SINK_MISSING` (`X_QUERY_AUDIT_SINK_MISSING` for a query) on every `audit: true` primitive, and `x build` lists each page whose render runs one under `unmeasured`: entry 43 moved `auditSink` into `runtime.ts`, and neither pass installs `runtime.ts` | fixed in **31.2.0**: both read `apps/<app>/runtime.ts` through the boot's own loader, a memory sink standing in for the declared one so neither writes to it. On 31.0.0–31.1.0, install a memory sink at the top of `apps/web/exercise.ts` and `apps/web/prerender.ts` — `installAuditSink(memoryAuditSink())`, `installAuditSink` from `@ultimat3/core/adapter`, `memoryAuditSink` from `@ultimat3/action`; on 31.2.0, delete it |
| `defineFactory` (`@ultimat3/testing`, entry 40) widens a string literal in `defaults` or a trait to `string`, so an `enumerated([…])` column is TS2322 — `Type 'string' is not assignable to type '"closed" \| "open"'` | `'open' as const` on the literal. Fixed in **31.2.0**: from it, an `as const` or per-literal annotation added for this TS2322 can be deleted — kept, it is harmless |
| `disk('<name>')` is `X_STORAGE_DISK_UNKNOWN` for a disk your own `defineStorage({ disks: { … } })` declares, when an app module reached from `runtime.ts` makes that call: the boot installed its one-disk registry over it | fixed in **31.2.0**: the boot keeps a registry the app declared, and the app's `defineStorage()` wins over `runtime.storage`. Upgrade to it; no workaround is verified for 31.0.0–31.1.0 |
| `@ultimat3/auth/schema` (**31.4.0**) exports `AUTH_TABLES`, `AUTH_TABLE_NAMES`, `AUTH_SERVER_TABLES`, `SQL_AUTH_SERVER_TABLES`, `SQL_AUTH_LIMIT_TABLES` and `SQL_TOTP_REPLAY_TABLE` and imports no auth runtime; `@ultimat3/auth` still exports all six | nothing. Optional: a module that reads only those names (a schema reader, a migrate-only script) imports them from `@ultimat3/auth/schema` and stops loading the auth barrel |
| `defineError` is exported from `@ultimat3/core/page` (**31.4.1**), and the refreshed `error-declared` guard refuses it imported from `@ultimat3/core`: `X_ERROR_DECLARED` at the import line. Through the barrel, every island that throws an app code carried both framework titles tables: 12,019 B against 6,507 B for one declaration thrown (`As of 2026-11`: Bun 1.4.4, minified) | `import { defineError } from '@ultimat3/core/page'` — the same function, so the swap is the import line only. A `/* @__PURE__ */` or `"sideEffects": false` added to keep the table out is no longer needed for that. `x new` and `x g` write the `./page` import from 31.4.1 |
| `x doctor` and `x upgrade` list up to twelve guards as differing from the shipped template after the **31.4.1** hop (`x doctor --json`: `.data.guards.differs[].refresh`). 31.4.1 changed `native-confirm`, `raw-fetch`, `raw-interval`, `unzoned-date`, `semantic-interactive`, `image-dimensions`, `untranslated-string`, `raw-motion`, `undeclared-custom-property`, `undefined-style-class`, `error-declared` and `bare-error` (its `fix:` now names `@ultimat3/core/page`). Your `guards/` copy is the app's own: `x upgrade` never rewrites it | `x g guard <name> --force` per name — it rewrites `guards/<name>.ts` **and** `guards/<name>.test.ts`, so review the diff and keep any rule you edited on purpose. Then `x verify` |
| after that refresh, `x verify`'s `boundaries` step reports findings the old guards never saw — all of them already in your code: `X_IMAGE_DIMENSIONS`, `X_SEMANTIC_INTERACTIVE` or `X_UNTRANSLATED_STRING` in `apps/*/shared/**/*.tsx` (the three scanned only `site/` and `app/`); `X_RAW_MOTION` on a raw duration or `cubic-bezier()` assigned to a custom property (`--my-ease: cubic-bezier(0, 0, 1, 1)`); `X_UNDECLARED_CUSTOM_PROPERTY` at a stylesheet that does not compile, `X_UNDEFINED_STYLE_CLASS` at the `.tsx` line importing one — while any sheet fails, `undeclared-custom-property` reports only the broken sheets and checks no `var()` read | fix each where its `fix:` points: the `shared/` component as you would in `app/`; `--my-ease: #{tokens.easing(out)}` for a motion value; the Sass at the compiler error the cause quotes. Then re-run `x verify` — a repaired sheet can surface the `var()` reads it was hiding |
| the same refresh drops findings that were false: a file's own function named `confirm`, `fetch` or `setInterval` (a declaration, import, parameter or destructured name), `Intl.DateTimeFormat().resolvedOptions().timeZone`, and a `role="option"` with `tabIndex={-1}` | nothing — a rename made only to quiet one of them can be reverted |
| `x doctor` lists `native-confirm`, `raw-fetch` and `raw-interval` as differing from the shipped template after the **31.4.2** hop: their copy from 31.4.1 shows `\u2014` where two comments meant a dash. Comments only; the rule is the same | optional: `x g guard native-confirm --force`, `x g guard raw-fetch --force`, `x g guard raw-interval --force` |
| `x doctor` lists `repo-raw-sql` as differing from the shipped template after the **31.5.0** hop: the guard now also reads a `repo-<part>.ts` (a `repo.ts` split at the file ceiling, e.g. `repo-window.ts`) and skips `*.test.ts`; `x verify`'s `boundaries` step may report `X_REPO_RAW_SQL` in a split repo it never read before, and a route importing `repo-<part>` is now `X_BOUNDARY_ROUTE_TO_DB` like one importing `repo` | `x g guard repo-raw-sql --force` — it rewrites `guards/repo-raw-sql.ts` **and** its `.test.ts`, so review the diff and keep any rule you edited on purpose. Then `x verify` |
| `undeclared-custom-property` and `undefined-style-class` report `<sheet> does not compile: asset("assets/…") ran with no site asset table installed` on 31.4.1 for a sheet that calls Sass `asset()` and builds fine (on 31.4.0, `undeclared-custom-property` passed the whole app on nothing instead). From **31.4.2** a guard's compile resolves `asset()` through the site asset table the build uses, so the sheet compiles and an `asset()` naming a file missing from `apps/web/site/assets/` is still the finding. The fix is in `@ultimat3/cli`'s `GuardSources`, not in a template | nothing to refresh. Delete any placeholder asset table you installed around a guard to work around it, then `x verify` |
| built, content-hashed asset routes spend the new `assets` rate-limit bucket (**31.5.0**: 2,000 burst, 200/s), not `default`. An app that lowered `rateLimit.buckets.default` to throttle its static files no longer throttles them that way | to tighten static routes, set `rateLimit: { buckets: { assets: { capacity, refillPerSecond } } }` in `app.config.ts`. Nothing to do otherwise |
| `rateLimit.buckets` in `app.config.ts` merges over the shipped buckets key by key (**31.5.0**). Before, any `buckets` you declared replaced the whole table, so `auth`, `mutation` and `assets` were gone and routes naming them used `default` | nothing. A bucket you declared still wins under its own name; delete any copy of a shipped bucket you kept only so it would not disappear |
| a `from(entity, fn)` provider's function receives a `RowWindow` (**31.5.0**), `{ after, limit, order, filters }`, the page the read is after | nothing: a function that ignores the argument behaves as before. Optional: a repository that reads its own top N reads `after` and `limit` instead, so later pages are not empty or short |
| `x verify`'s `contract-diff` step is red, `X_MANIFEST_BREAKING`, on a breaking change that `x manifest` or `x g` had already written into `x.manifest.json`: from **31.6.0** the baseline is the manifest as committed (at `HEAD`, or at the merge base with `origin/$GITHUB_BASE_REF` in a GitHub pull request), never the working-tree file | bump the major version, or restore the removed surface. Regenerating the manifest no longer clears it |
| `x verify`'s `unit` step runs the app's seeds (**31.6.0**; on a migrated scratch database from **31.8.0**): a seed row the entity refuses — float money, a value its schema rejects — turns `unit` red under the entity's own code, and a seed that throws with no code is `X_SEED_FAILED` | fix the seed row the finding names, as its `fix:` says. Then `x verify --only unit` |
| `x verify`'s `errors` step reports `X_ERROR_FIX_INVALID` on an app's own error whose `fix:` defers the edit (a whitespace-delimited `# after <verb>ing …` or `# once <…>ed`), only says re-run, or runs `x g … --force` (**31.6.0**) | rewrite that `fix:` as the edit itself (`edit <path>.<ext>:<line> — <instruction>`) or a command that works on its own, with no `--force` |
| every island and `/_x/assets` URL changes once (**31.6.1**): each is now named by a hash of its final bytes, never its sources (#1075) | nothing to do; a CDN in front needs no purge, since new names never collide with old ones |
| Sentry grouping (**31.7.0**): the default fingerprint is `[code]` (`X_INTERNAL`: `[code, '<fn> <path>']`; `X_CLIENT_ERROR`: `[code, '<pattern>#<island>']`), and `exception.values[0].stacktrace.frames` carries the stack | nothing: each existing issue reopens once under its code's group, and issues split by operation merge. An alert rule keyed on the old hash moves to the `code` tag (source is a tag, operation is the transaction). `extra.stack` stays through 31.x. Custom grouping: `sentryErrorReporter({ fingerprint })` |
| `x verify`'s `unit` step runs the app's seeds on a migrated scratch database (**31.8.0**): `x exercise`'s embedded PGlite with the framework schema and the app's migrations (a server from `TEST_DATABASE_URL` when a migration needs an extension PGlite cannot link), so a seed that calls `register()` or `db()` passes. A seed that writes an entity with no migration behind it is now `X_DB_SCHEMA_STALE`, as `x db seed` already said | nothing for an app with migrations. Otherwise `x db gen initial`, then `x verify --only unit` |
| `pollEvery` / `visibleInterval` back off on failure by default (**31.7.0**): `maxMs` is 8 × `ms` | nothing, unless a poll must keep hitting a failing endpoint at full rate: pass `{ maxMs: <ms> }` equal to `ms` |
| `requestMemo(ctx)` from `@ultimat3/query` returns `MemoFlights`, not a `Map` (**31.7.0**) | a caller that wrote into it: use `memoFlights(ctx, name)` from `@ultimat3/cache`, or `memoPerRequest(fn, key)` for a plain function |
| `buildSitemap` / `sitemapUrls` option `now: Date` is deprecated (**31.7.0**) | pass `clock: frozenClock(now)` instead |
| a compiled web role cropping or compositing a raster above `RASTER_SYNC_PIXELS` where no Worker can start answers `X_IMAGE_RASTER_BUDGET` (503) (**31.7.0**) | move the transform into a `warmVariants` job |
| the authorization server stops issuing and honouring refresh tokens for a client registered with explicit `grantTypes` that leave out `refresh_token`, e.g. `['authorization_code']` (**31.7.0**): its existing refresh tokens answer `unauthorized_client` | add `'refresh_token'` to that client's `grantTypes` if it should keep them |
| a confidential client sending its secret by the method it did not register answers `invalid_client` (**31.7.0**) | switch the client to its registered method, or `update x_oauth_clients set auth_method = '<method>' where client_id = '<id>'` |
| a sealed column no longer enters a history image (**31.7.0**, security): `x verify` reports `X_DB_DRIFT` in every app with `history: true` until it migrates, since the shared `ultimate_record_history` body changed. Rows already written still hold sealed ciphertext | `x db gen "history leaves sealed columns out"`, then `x db migrate`. Then, per history table whose parent has sealed columns: `begin; alter table "<t>_history" disable trigger "ultimate_history_guard"; update "<t>_history" set "before" = "before" - array['<col>', ...], "after" = "after" - array['<col>', ...]; alter table "<t>_history" enable trigger "ultimate_history_guard"; commit;`. If history left the database (exports, admin), treat lookup ciphertext as leaked and rotate the seal key |
| `.search()` through a non-Postgres search index answers `X_INVARIANT_VIOLATED` when a term matches 10,000 or more rows (**31.7.0**); before, it silently counted and paged only the first 10,000 | narrow the term, or `installSearchIndex(postgresSearchIndex())` |
| a multipart part URL on a local or memory disk signs its exact length (**31.8.0**: `x-len`, `v3-part`): one minted before the upgrade is refused, and a part shorter than signed is `X_STORAGE_URL_INVALID`, as on s3 | nothing: `uploadFile` re-requests the part URL (each expires in 15 min anyway). A client of its own calls `signPart` again with the part's exact `size` |
| `x db gen` builds an index on an existing table `concurrently` by default (**31.8.0**), in a `-- transaction: false` follow-up file; `x verify` refuses an unmarked lock-heavy migration newer than `20261113000000` (`X_MIGRATION_LOCK_HEAVY`) | generated migrations: nothing. A hand-written `create index` on an existing table: `create index concurrently` in a file whose first line is `-- transaction: false`, or `-- lock-heavy: true` for a deliberate plain build. A hand-written `set not null`: a `check (… is not null) not valid` constraint, validated in the next migration, first |
| drift can newly report `changed-index` (**31.8.0**) for a live index of a declared name that a hand edit gave `INCLUDE` columns or a non-default operator class: drift now compares both | rebuild it as declared — `drop index concurrently` then `create index concurrently` in a `-- transaction: false` migration — or give the hand-built index a name of its own: a live index no snapshot names is never drift. Through 31.9.x an entity's `indexes:` cannot declare `include` or an operator class; from **31.10.0** it can (`include`, `operatorClass`, [Index key parts](Entities-And-Migrations#index-key-parts)) |
| an anonymous, compressible, public answer carries `W/"…"` whenever the request offers a coding (**31.8.0**), even when too small to be coded; the 304 carries the same form | nothing. A client comparing that ETag strongly switches to weak comparison |
| the boot runs `alter table x_rate_limit set unlogged` (**31.8.0**): a rewrite under ACCESS EXCLUSIVE of a tiny table, bounded by the migrate `lock_timeout`. After a Postgres crash, or on a promoted standby, every bucket comes back full — one free burst per key, never a lockout; a clean restart keeps the buckets. `x_auth_lockouts` stays logged. An app that commits the framework schema dump (`packages/db/schema/framework/`) sees `X_SCHEMA_DUMP_DRIFT` on `x_rate_limit` until it regenerates it | `x db gen` once, commit the regenerated `04_tables/x_rate_limit.sql` (now `create unlogged table … with (fillfactor=70)`); no migration |
| a routine 401/403/429 refusal logs `debug` after the first `info` line per route per minute (**31.8.0**) | an alert keyed on those `info` lines moves to the `http_refusals_total{code}` counter |
| a read whose page weighs more than `MAX_PAGE_BYTES` (64 MiB) before decoding is `X_ENTITY_PAGE_TOO_LARGE`, a 500 (**31.9.0**), on Postgres, memory and `defineDriver` alike — a test storing big rows in memory meets it too. Before, the page was decoded whole. `inBatches()` halves its batch instead of refusing, down to one row | paste the `fix:` onto that read: `.select({ … })` without the heaviest column it names, and the `.limit(n)` that fits — or `.inBatches(n)` to visit every row. A single row over 64 MiB on its own stays refused: move that value to storage |
| `updateMany`, `copyAll` and the `{ returning: false }` forms (**31.9.0**) reach a hand-written `Repo` — a `Driver.repo()` not built with `defineDriver` — through fallbacks, as optional members: `updateMany` is one `updateWhere` per row (n statements, no duplicate-id or same-columns refusal, atomic only inside `withTransaction`), `copyAll` and a count form are `insertAll(…)` / `upsertAll(…)` counted. A `defineDriver` store needs nothing | nothing. For one statement, implement `updateMany`, `insertAllCount`, `upsertAllCount` and `copyAll` on the repository (`Repo` in `@ultimat3/entity`) |
| `deletePlan` / `updatePlan` from `@ultimat3/entity/adapter` are the shipped names of `writeWherePlan` / `updateWherePlan` (**31.9.0**): the same arguments and refusals, plus an optional `options.where` for a chain's predicates | nothing |
| `X_SUBJECT_TABLE_UNDECLARED` for `<table>_history` (**31.10.0**, security): a `defineSubject()` that deletes or anonymizes an entity declared with `history: true` now reaches its history table, because that write records the person in one more before image. The run refuses before touching a row, and `x verify`'s `exercise` step reports it. Before, an erased person's data survived in `before`/`after` images | add the history table to `tables`: `posts_history: 'delete'` (every row whose `before` or `after` image names the subject, a row deleted before the erase included, removed in the parent's own transaction) or `posts_history: { retain: '<why>' }`. Images of people erased before the upgrade stay until removed by hand, per table: `begin; select set_config('x.purge', '<t>_history', true); delete from "<t>_history" where row_id = any(array['<id>', …]); commit;` — the ids from the images themselves, e.g. `select distinct row_id from "<t>_history" where before->>'<author_column>' = '<subject id>'` |
| `andWhere(col, 'contains', term)` on a `text()`/`char()` column is a case-insensitive substring match (**31.10.0**). Before, Postgres refused the statement (`text @> text[]`) and the memory driver compared for equality, so a test passed that production failed | where equality was meant, `andWhere(col, 'eq', term)`. Where search was meant, keep it and declare `indexes: [{ on: ['<col>'], using: 'gin', operatorClass: 'gin_trgm_ops' }]`, then `x db gen "trigram <col>"` — without it the plan sweep reports `X_QUERY_UNINDEXED` |
| `database()` over a `defineDriver` store throws `X_DRIVER_UNSUPPORTED` (`meta.capability: 'countedIn'`) for an entity whose column declares `countedIn` (**31.10.0**). Before, the parent's count silently never moved | serve that entity with `postgresDriver()` or `memoryDriver()`, or drop `countedIn` from the column and read `db.<child>.countBy('<key>')` instead |
| `registerClient()` throws `X_AUTH_CLIENT_INVALID` (422, `meta.field`) for a redirect URI, grant type, scope or resource that is empty or contains whitespace (**31.10.0**). Before, it was stored and read back as a different list | split the value into one element per item: `registerClient({ name, scopes: ['read', 'write'] })`, never `['read write']`. Rows already stored: `select client_id, redirect_uris, scopes from x_oauth_clients` and re-register any whose list is wrong |
| a `development` or `test` process logs `entity.all.truncated` (`ALL_TRUNCATED`) when `.all()` dropped a next page and its chain named no `.limit(n)` (**31.10.0**). The rows answered are unchanged: one page | `.inBatches(n)` where every row was meant; `.limit(n)` where one page was |
| a `countedIn` child write publishes an `entity.row` `update` for the parent row on memory and Postgres, PGlite in `x dev` included (**31.10.0**), so a live view of the count moves by itself | nothing. A mutator that recounted only to move a live view (`countBy` then `update`) can drop the recount |
| `AuthAdapter` gains the optional `getSessionWithUser(id)` (**31.10.0**); `postgresAuthAdapter` and `memoryAuthAdapter` implement it, taking `authenticate` from two statements to one | nothing. A hand-written adapter may add it — `{ session, user \| null }` or `null`, what `getSession` then `findUserById` answer — and run `authAdapterConformance` on it |
| an entity that adds `version: '<column>'` (**31.10.0**, opt-in) refuses `update(id)` without the version, setting it in `updateWhere`, and `upsertAll` with the default `onMatch: 'update'` — a seed's `upsertAll` included (`X_ENTITY_VERSION_INVALID`) | carry the version read: `update(id, { …patch, lockVersion: row.lockVersion })`; a seed uses `upsertAll(rows, { onConflict, onMatch: 'nothing' })` |
| a read whose policy is `scoped()` (`@ultimat3/policy`, **31.10.0**) has the scope composed into its `from()` source before the page is cut (**31.11.0**): a page that came back short because the rule dropped rows after the cut now comes back full, so a page's rows and its `nextCursor` can differ from 31.10.x. The rule still runs on every row. Such a read is cached per actor, whatever its `cache.scope`. A scoped policy on a read whose `sql` returns a hand-written `SqlSource` is `X_QUERY_SCOPE_UNCOMPOSABLE` (500) on every call | nothing for a `from()` read. Under `X_QUERY_SCOPE_UNCOMPOSABLE`: return `from(entity, (window) => repo.window(window))` from `sql`, or keep the hand-written source and declare the policy without `scoped()` |
| a `development` or `test` process logs `query.live.order_collation` (`X_LIVE_ORDER_COLLATION`) once per live query ordered by a declared text column (`text()`, `enumerated()`, `url()`, `tz()`, `locale()`) not `.collate('C')` (**31.11.0**). Nothing is refused and nothing else changes; staging and production stay silent. A refusal at subscribe is planned for `next` | for a `text()` column, declare it `text().collate('C')` and run `x db gen "<table> <column> collate C"` (an in-place `alter column … collate "C"`; the column's visible order becomes code-point order everywhere it is read), or order the live read by a non-text key: `.orderBy('createdAt', 'desc').orderBy('id')` — the only fix for `enumerated()`/`url()`/`tz()`/`locale()`, which have no `.collate()` From 32.0.0 a refusal: entry 8 of the 31.x → 32.0.0 walkthrough. |
| `x verify`'s `manifest` step lists `X_NATIVE_FORM_UNANSWERED` under `warnings` for each `page.tsx` `<form method="post">` posting to an action with no `native` (**31.11.0**). The step stays green; a refusal is planned for `next` | add `native: { success: (output) => '/where-it-lands' }` to that action's declaration, then `x verify --only manifest` |
| an action that declares `native` answers a refusal with a 4xx other than `X_UNAUTHENTICATED` to a browser form POST as a `303` (**31.11.0**). `X_UNAUTHENTICATED` keeps the sign-in redirect, so a protected form posted signed-out lands on sign-in as before; a sign-in action's own 401 (a wrong password) is a refusal and lands back on its form with its code. Without `native` nothing changes | nothing. A sign-in page that showed its failure some other way reads `useActionAnswer('<action>')` in its route's `load`: `outcome: 'refusal'` and the `code` the sign-in threw. Any 401 a sign-in throws must use its own code, never `X_UNAUTHENTICATED`, or it takes the sign-in redirect |
| an action that answers a browser form by sniffing `accept` itself (**31.11.0**, optional) | delete the hand-written `if (accept includes 'text/html') setRedirect(next)` from `handle` and declare `native: { success: (output) => output.next }` on the action. A `setRedirect()` still in `handle` keeps winning on success, so a sign-in's per-request `next` can stay where it is |
| the first boot on **31.13.0** drops `x_jobs_finished_idx`, builds `x_jobs_ended_idx` and sets `x_jobs` to `fillfactor = 80`, inside the locked framework-schema apply. The index build is not `concurrently` (the apply is one transaction): enqueues, claims and settles wait for one build over `x_jobs`, bounded by the migrate `lock_timeout`. Existing pages reach the fillfactor as rows churn; nothing is rewritten. An app that commits the framework schema dump (`packages/db/schema/framework/`) sees `X_SCHEMA_DUMP_DRIFT` on `x_jobs` until it regenerates it | on a large `x_jobs`, roll the `migrate` job at a quiet hour. Then `x db gen` once and commit the regenerated `04_tables/x_jobs.sql` (`with (fillfactor=80)`) and `05_indexes/x_jobs.sql` (`x_jobs_ended_idx`); no migration |
| a killed scheduler leader's standby takes over up to ~80 s later (**31.13.0**: the 60 s lease, then its next ask, every 20 s; was ~40 s), and a drained leader's within 20 s (was 10 s) | nothing: the boot's leader takes no TTL from `app.config.ts` (`postgresLeaseLeader({ executor })`, `packages/cli/src/role-start.ts`). A scheduler you start yourself can pass `postgresLeaseLeader({ executor, ttlMs })` |
| a killed worker stays in `workers()`, `x jobs`, `/admin/jobs/workers` and `x deploy verify`'s queue grade for up to 60 s (**31.13.0**: the registry row lives `max(60 s, visibility timeout)`, renewed every 20 s; was one visibility timeout, 30 s by default) | nothing. A deploy check that counts live workers right after killing one waits 60 s |
| `counters()` / `counterTotals()` read from another process than the one that settled can lag up to 10 s (**31.13.0**: the Postgres driver writes settle counts in a per-process batch every 10 s and on `close()`); a crashed process loses at most its last 10 s of counts. A read in the settling process flushes first. Job rows and `stats()` are exact as before | nothing. A test that settles in one process and reads counters in another calls `close()` on the settling driver first |
| an on-time `jobs.scheduler.dispatched` logs at `debug` (**31.13.0**); a catch-up fire and `jobs.scheduler.already-fired` stay `info` | an alert or dashboard keyed on `jobs.scheduler.dispatched` at `info` keys on `catchUp: true` for missed fires, or sets `LOG_LEVEL=debug` on the `scheduler` role to keep every line |
| with a proven wake, an idle worker rests up to 60 s between claims (**31.13.0**; was ≤ 5 s). An enqueue due within 60 s now notifies (was within 1 s), so a delayed job another process queues still starts at its `runAt`; a worker that stops holding a retry or `step.sleep` due soon announces it (`JobDriver.wake`). Only a driver with `wake` rests — Redis keeps the 5 s poll | nothing for the shipped drivers. A custom `JobDriver` whose enqueues reach every worker adds `wake(queue?)` to let its workers rest; without it they keep the 2–5 s poll |
| a custom `JobDriver` or `OutboxStore` proved with `behavesLike(jobDriverConformance, …)` / `behavesLike(outboxStoreConformance, …)` (`@ultimat3/testing/conformance`) meets new checks (**31.13.0**): an empty claim calls `ClaimOptions.onEmpty(dueInMs)` (`null`, a delayed row, a held lease), a claimed row carries `steps`, and an empty outbox `claim(limit, { onEmpty })` reports a held row's lease | implement them — `memoryJobDriver` and `memoryOutboxStore` are the shapes to copy — or keep the driver unproved: each is optional on the interface, and a driver without them keeps the 2–5 s poll and the per-attempt step list |
| the first boot on **31.14.0** adds `x_jobs.expires_at`, `x_jobs.settle_owed` (`boolean not null default false`) with the partial index `x_jobs_settle_owed_idx`, `x_jobs.debounced_id` (`uuid`) with the partial index `x_jobs_debounced_idx`, and `x_outbox.on_conflict` / `x_outbox.expires_at`, inside the locked framework-schema apply — additive, no row rewritten. An app that commits the framework schema dump (`packages/db/schema/framework/`) sees `X_SCHEMA_DUMP_DRIFT` on `x_jobs` and `x_outbox` until it regenerates it | `x db gen` once and commit the regenerated `04_tables/x_jobs.sql`, `04_tables/x_outbox.sql` and `05_indexes/x_jobs.sql`; no migration |
| `onSettled` can now run more than once for one ending (**31.14.0**): a failure, a dead letter, a `whenBusy: 'fail'` refusal or a completion whose body returned `undefined`, when the worker died between the settle and the hook's return — re-driven by the scheduler leader with `settled.redriven === true`, `reason: 'lost'`. A completion that returned a value, a final-attempt lease lapse the claim buried and an expired row are still told at most once | write the hook to be repeated: an upsert or a guarded update, a notification keyed by `settled.input` and the outcome. Branch on `settled.redriven` where a repeat must be told apart |
| `jobs.step.output-too-large` (`X_STEP_OUTPUT_TOO_LARGE`) at `warn`, once per job and step, for a `step.run` output past 256 KiB of JSON (**31.14.0**). Stored as before; refused by default from the next major | `step.run(name, async () => { await storage.put(key, bytes); return key; })` — persist the payload and return its key; or declare `job({ stepOutputMax: <bytes> })`, which refuses past it now (terminal) |
| `x verify` reports `X_PARTITIONS_UNMAINTAINED` in an app with an entity declaring `partitionBy` and no `partitions()` job, where a job carrying a `<name>.schedule` task — a `cronJob()`, or one built by hand that way — used to satisfy it (**31.14.0**: a maintainer is recognised by identity, `isPartitionsJob`) | export `partitions()` (`@ultimat3/jobs`) from a module listed under `jobs` in `apps/web/api/index.ts` and its `.schedule` under `tasks`, then `x verify --only manifest --json` — the error's own `fix:` |
| a custom `JobDriver` or `OutboxStore` proved with `behavesLike(jobDriverConformance, …)` / `behavesLike(outboxStoreConformance, …)` meets new checks (**31.14.0**): `onConflict: 'replace'` (fenced by request order, a repeat after the holder ran included) and `expiresAt` on `enqueue`, `backlog(queue, cap)`, `holds(name, key, tenantId?)`, the `settleDebt` debt, a requeue that clears expiry and debt, and a staged row keeping `onConflict` / `expiresAt` | implement them — `memoryJobDriver` (`driver-memory-enqueue.ts`, `driver-memory-settle.ts`) and `memoryOutboxStore` are the shapes to copy — or keep the driver unproved: `backlog` and `settleDebt` are optional, and without them a job declaring `maxPending` is `X_INVARIANT` at enqueue and `onSettled` stays at most once |
| a realtime hook created inside a component is released when that component is disposed (**31.14.0**): `x build`'s island bootstrap calls `installRealtime({ signal: createSignal, cleanup: onCleanup })`, and every `use*` hook registers its own `release()` through it. Before, it lived until the island called `release()` — or, forgotten, until the page unloaded, holding a socket subscription and a cap slot. A handle the island kept using after its component went (stored in a module variable or a parent's state) now reads nothing new | create a long-lived handle outside any component — at module scope or in `mount`, before `render()`: no owner, nothing registered, its `release()` is yours. A hand-built island (one that calls `installRealtime` itself) adds `cleanup: onCleanup` from its own `solid-js`; without it every `release()` stays the island's. An `onCleanup(() => h.release())` already written is harmless: a release runs once. Optional: delete it |
| `x doctor` lists `raw-interval` as differing from the shipped template after the **31.14.0** hop: its `fix:` now names `useQuery(ref, input, { poll: pollEvery(ms) })` for a query's timed re-read, before `visibleInterval(run, ms)`. The rule is the same; nothing new is reported | `x g guard raw-interval --force` — it rewrites `guards/raw-interval.ts` **and** its `.test.ts`, so review the diff and keep any rule you edited on purpose. Then `x verify` |
| a replicator restart chains (**31.14.0**): the change envelope is version 2 — a run's first envelope carries `from`, and a clean stop publishes a handover on `x.change.-handover` — so a deploy of the `replicator` role after a clean stop re-snapshots no live window. A crash still costs one re-read per window. During a roll, an old node reading a new replicator, or a new node reading an old one, reads the restart as a gap, exactly as before | roll the `sync` role before the `replicator` role. Either order is safe; only nodes already on 31.14.0 chain the replicator's own restart. A custom `ChangeFeed` (`@ultimat3/realtime/server`) chains only once it implements the optional `position()` and `onResume` |
| an island whose render throws can show its server HTML instead of a blank box (**31.15.0**): `mountOver(el, draw)` from `@ultimat3/render/client` clears the wrapper, draws, and puts the server markup back on a throw (then rethrows, so `data-x-failed` and `clientErrors` still fire). `x g island`, `x new` and the resource form island write it; an older island keeps working as it was | `x g guard island-mount-clears`, then `x verify --only boundaries`: for each finding delete `el.textContent = ''` and end `mount` with `return mountOver(el, (root) => render(() => <Island {...props} />, root))`, adding `import { mountOver } from '@ultimat3/render/client'` |
| every `/_img/` URL a static export writes changes once (**31.15.0**): a variant is named by the hash of its source bytes, width, format and encoder (framework + Bun version), no longer the source hash alone, so an upgrade that may re-encode an image never serves other bytes under an `immutable` name | nothing. A CDN fetches each image once again |
| an exposed LIST query's MCP tool answers at most 500 rows and 256 KiB of JSON per call (**31.15.0**), with `truncated` and a `nextCursor` when cut short; an agent or test that read every row from one call now gets the first page | follow `nextCursor`: call the tool again with `_after: <nextCursor>` until it is `null`. An answer that fits is the bare rows, as before |
| unauthenticated MCP failures are counted per IPv6 /64, not per address (**31.15.0**) — the key `@ultimat3/http`'s limiter uses — and `mcp.auth.*` lines log that network, never the full address; `mcp.auth.missing-token` logs at `info` | IPv6 clients sharing a /64 now share one allowance of 20 a minute: where that is legitimate traffic, raise `defineAppMcp({ rateLimits: { unauthenticated } })` (or `mcpHttpRoute`'s). An alert keyed on `mcp.auth.missing-token` at `warn` keys on `info` |
| an `llm()` / `generate` / `stream` call that stops early now spends budget (**31.15.0**): a stream abandoned, cut or aborted after its first provider byte records the running usage; any call aborted after its request was sent records the prompt's estimate. Before, all of these released the whole reservation. Only a call never sent, or refused by the provider, is free | raise `tokensPerRun`, `costPerRun` or an actor/org ceiling that was tuned against the old under-count. A custom `Provider` reports nothing and keeps the old release |
| a `postgresVectorStore` search runs in a read-only transaction that widens the HNSW scan (**31.15.0**: `hnsw.iterative_scan = relaxed_order` on pgvector ≥ 0.8, else `hnsw.ef_search = max(40, k × 10)`), 2–3 round trips where it was 1, so a small tenant gets `k` hits | nothing. On pgvector < 0.8, upgrade the extension for the cheaper iterative scan |
| `x build --target static` writes `.br` (brotli 11) and `.gz` (gzip 9) siblings beside each island chunk and stylesheet (**31.15.0**), and the app brand ships at the end of each surface stylesheet instead of an inline `<style>` | a static host may serve the siblings (nginx `gzip_static on;` / `brotli_static on;`, Caddy `file_server { precompressed br gzip }`, with `Vary: Accept-Encoding`) or ignore them — [Static assets](Static-Assets#precompressed-siblings-in-a-static-export). A hand-written CSP that allowed the brand's `sha256` may drop it |
| a cacheable `ssr` document (not `no-store`) carries a strong content `ETag` and answers `If-None-Match` with `304` (**31.15.0**); every document sends a `Link` header (stylesheet preload + the modulepreloads its tags name) a CDN turns into 103 Early Hints | nothing. A test that expected `200` to `If-None-Match: *` on such a page expects `304` |
| `x exercise` and `x verify`'s `exercise` step print `X_EXERCISE_UNPROVEN_ABOVE_FLOOR`, `X_EXERCISE_SEED_FAILED` and `X_STATEMENTS_OVER_BUDGET` as **warning lines** (**31.16.0**): one call over 100 statements, or primitives left `unproven`, in an app whose `x.verify.json` has no `exercise` key. The step stays green; each is red only once the key opts in | nothing. `x upgrade` to 31.16.0 writes the figures the hop's own `x exercise` measured (`"exercise": { "unprovenMax": <measured>, "statementsMax": <busiest call, ≥ 100> }`), so the hop stays green and the floor only falls; `x new` writes the strict `{ "unprovenMax": 0, "statementsMax": 100 }`. A primitive that needs more statements per call: `defineExercise({ <name>: { statements: { max: <n>, why: '<why one call sends that many>' } } })` in `apps/web/exercise.ts` |
| `x upgrade` writes files it used to print (**31.16.0**): each missing shipped guard whose rule the tree already meets is installed as `guards/<name>.ts` (+ its test), and a hop that moves the Bun floor rewrites `x.verify.json`'s `coverage` floor to the measurement, with a dated `why`, when unit coverage measured under it. Both are in the hop's diff and in `--json` (`data.guards.installed` / `data.guards.withheld`, `data.coverage`) | review the diff before committing it. A guard you do not want: delete its file. A withheld guard is listed with its finding count and the `x g guard <name>` that adds it |
| `x doctor` prints four new **warnings** (**31.16.0**): `X_DB_ROW_SECURITY_OFF`, `X_VERIFY_STEP_UNFLOORED`, `X_FRAMEWORK_PIN_RANGE`, `X_ENV_NAME_RESERVED`, one line each under `N warning(s)` and in `--json` as `data.warnings[]` (`{ code, cause, fix, docs, at }`). Its exit status, `findings` and `data.codes` are unchanged, so a CI step or `x upgrade` hop running `x doctor` stays green; they join the verdict (red) on the next major, `next`. `x verify` is unchanged — none of them is a gate step | nothing now. Before the next major, clear them: each warning's `fix:` is the edit. A reserved env name: rename it to `APP_<name>` in `envSchema` (or `x secrets edit`); an unfloored step: `x verify --only <steps> --json`, then add each step that passed to `"steps"` |
| `x doctor` lists `repo-raw-sql` as differing from the shipped template after the **31.17.0** hop: the guard now also reports a hand-written row comparison (`(a, b) < (?, ?)`, fix `keyset()`) and `pg_advisory_xact_lock` (fix `lockKeys`) in any repo statement, splices a quoted literal into its handle call as the value, and names the chain write (`.where(…).andWhere(…).deleteAll()` / `.updateAll({ … })`) for an update or delete with a range predicate, where it named `deleteWhere` | optional: `x g guard repo-raw-sql --force` — it rewrites `guards/repo-raw-sql.ts` **and** its `.test.ts`, so review the diff and keep any rule you edited on purpose (an adopter's copy that silenced range writes: the chain is one statement now). Then `x verify`: its `boundaries` step may report `X_REPO_RAW_SQL` at a row comparison or advisory lock it never read before |
| `x doctor` lists `unbounded-fanout` as a missing shipped guard after the **31.17.0** hop: `Promise.all(rows.map(async … db/tx/repo …))` opens one statement per row at once (`X_UNBOUNDED_FANOUT`, fix `mapBounded(rows, fn, { width })` from `@ultimat3/core`). `x upgrade` installs it when the tree already meets it, else lists it withheld with its finding count | nothing breaks. To adopt: `x g guard unbounded-fanout`, then `x verify`; a list bounded where it is built takes a `// why:` on the line |
| `x new`'s CI is three jobs read from `x verify plan` (**31.17.0**): `plan` → one `gate` per part (`bun run verify --only … [--shard …] --json`, uploaded) → `verify` (`bun run verify merge`) | nothing: an app's existing one-job `.github/workflows/ci.yml` (`bun run setup` then `bun run verify`) keeps working. To adopt the parallel gate, copy a fresh scaffold's `.github/workflows/ci.yml` (`x new <scratch> && cp <scratch>/.github/workflows/ci.yml .github/workflows/`) |
| `x exercise` prints new **warning lines** (**31.17.0**): one per route `load` it ran or could not run (`route <path> (<file>) · …`, `routes[]` in `.x/exercise.json`), and `X_EXERCISE_EMPTY_REACH` for primitives reached with no statement and no effect. Never red — no `x.verify.json` key opts a page read in yet | nothing. To clear the empty-reach line, give each named primitive an input in `apps/web/exercise.ts` that reaches its work, or `{ off: '<why>' }` |
| A worker, scheduler or sync container no longer logs the web role's boot warnings (**31.17.0**); every container logs `boot.phase { role, name, ms }` per phase; `/readyz` pings the database at most once a second | nothing. A log alert keyed on a warning in a non-web role stops firing: re-point it at the `web` role |
| `x dev` sets aside an embedded data directory that will not open (**31.17.0**): `.x/pgdata` becomes `.x/pgdata.unopenable-<UTC>` and the boot starts an empty database (`X_DEV_DATA_UNOPENABLE`) | `x db migrate`, then `x db seed` if the app has one. The moved directory holds the old rows; delete it once they are not needed |
| the admin's search box, a list's `contains` filter and a reference lookup now ignore case (**31.18.0**). Each is the entity's own `contains`, a bound `ilike`, so `acme` finds `Acme Ltd`. A `contains` your app DECLARES, in `rows` or in a scope's `where`, is unchanged: still case-sensitive on the read and the write, because a row scope is authorization | nothing. On a large table, serve the search with a trigram index on the searched column: `indexes: [{ on: ['title'], using: 'gin', operatorClass: 'gin_trgm_ops' }]` on the entity, then `x db gen` (the plan sweep's `X_QUERY_UNINDEXED` names the column) |
| a hand-written `AdminRepo` receives `caseSensitive: true` on each `contains` filter the app declared (`rows`, a scope's `where`), and a bare `contains` from what an operator typed (**31.18.0**). The admin's search also reads up to four resources at once instead of one after another | nothing for `adminRepoFor`. A custom repo that compiles `contains` itself: keep the exact, case-sensitive match where `filter.caseSensitive === true`, and fold case otherwise to match the entity repo. A custom repo must already allow concurrent reads, which every pool does |
| the framework's Helm chart (`docker/helm`) and `x new`'s chart request less memory for web and worker and more for the scheduler (**31.18.0**): web 256Mi → 128Mi, worker 256Mi → 160Mi, scheduler 128Mi → 160Mi. These are measured idle plus headroom. Limits are unchanged | nothing. To keep the old requests on the framework's chart: `--set roles.web.resources.requests.memory=256Mi` (and `roles.worker…`/`roles.scheduler…`). An app chart `x new` wrote keeps its own values until you edit them |
| the chart has six new alert rules (**31.18.0**): `UltimateErrorBudgetFastBurn` / `UltimateErrorBudgetSlowBurn` against `alerts.objective` (default 99.9), plus `UltimateJobFailures`, `UltimatePoolSaturated`, `UltimateEventLoopLag` and `UltimateMemoryNearLimit`. It also has an opt-in Grafana dashboard (`dashboard.enabled: false`). Every process on a memory-limited container now emits `process_memory_limit_bytes` | nothing; an older app chart keeps its rules. To adopt the new rules: `x g chart-alerts --force`. To add the dashboard: `x g chart-dashboard`, then set `dashboard.enabled: true` where a Grafana sidecar runs. `x doctor` lists the dashboard files while the chart lacks them. To disable one rule: `alerts: { rules: { UltimateEventLoopLag: { enabled: false } } }` |
| the reference app's and the demo's `docker/Dockerfile` (`examples/dummy`, `dummy/social-media-clone`) now match `x new`'s template (**31.19.0**): a `manifests` stage copies every workspace `package.json` and nothing else, the `deps` stage installs from it and `bun.lock`, the runtime stage is built `FROM deps`, and it runs as `USER 1000:1000` where it said `USER bun` | nothing for an app `x new` wrote: its Dockerfile already had this shape. An app that copied either tracked file: copy a fresh scaffold's (`x new <scratch> && cp <scratch>/docker/Dockerfile docker/`). `1000` is the base image's `bun` user, so a volume owned by `bun` still opens |
| the framework repo's `manifest` step prints `warning: X_PUBLIC_API_BREAK_UNDECLARED …` for an exported symbol whose declaration changed or that is gone with no `BREAKING —` entry naming it, and `X_PUBLIC_API_UNSCANNED` when the lock cannot be read (**31.19.0**). Report-only in 31.x: the step stays green, and only `bun run scripts/public-api.ts --strict` is red | nothing for an app. In this repo: revert the change, or land it on `next` with a `- **BREAKING —** (#N) <name> …` line in `docs/changelog/unreleased.md`; an addition is recorded with `bun run scripts/public-api.ts --write --json` |
| `x verify`'s `drift` step prints `X_DB_INDEX_UNDECLARED` as a **warning line** (**31.21.0**) for each index in the committed schema dump (`packages/db/schema/05_indexes/`) that neither the newest migration snapshot nor any entity's `indexes:` declares — typically the old name a rename migration never dropped, which every write still maintains. The step stays green; it is red on the next major, `next` | before the next major: `x verify --only drift --json`, then take each warning's own fix. A **unique** index is a rule: keep it by adding the `indexes: [...]` entry the warning prints to that entity and running `x db gen "<change>"`. A plain index, or one the warning calls a copy, is dropped: a hand-written migration of its own in `packages/db/migrations/`, first line `-- transaction: false`, then the warning's `DROP INDEX CONCURRENTLY IF EXISTS "<name>";` — or kept, by declaring it the same way |
| `x doctor` prints `X_SHIPPED_GUARD_MISSING` **warnings** (**31.22.0**), one per shipped guard the app's `guards/` does not hold — `x new` now ships 25, and a missing one used to be a listing under "no findings — environment is shippable". Beside the verdict, in `--json` as `data.warnings[]`: the exit status is unchanged | `x g guard <name> && x verify --only boundaries --json` for each one you want; a guard you deleted on purpose stays deleted, and its warning says only that the gate does not hold you to it |
| two new shipped guards, **report-only** (**31.22.0**): `repo-await-in-loop` (`X_REPO_AWAIT_IN_LOOP`) and `repo-unbounded` (`X_REPO_UNBOUNDED`), each `severity: 'warning'` — their findings are warning lines on the `boundaries` step, never red | `x g guard repo-await-in-loop && x g guard repo-unbounded`, then `x verify --only boundaries --json` and read `warnings`: an `.all()` over a list with no bound is usually a silent 50-row cut (`DEFAULT_PAGE_SIZE`) — `.inBatches(size)` reads every row, `.limit(n)` says the bound; a loop that must stay one statement per turn goes inside `expectedQueryLoop('<why>', fn)` |
| an app scaffolded before **31.22.0** has a `.claude/settings.json` PostToolUse hook that does nothing: it reads `$CLAUDE_FILE_PATHS`, which Claude Code never sets, and ends `\|\| true` | copy the hook `x new` writes now: `bunx @ultimat3/cli new scratch --dir /tmp --no-git && mkdir -p .claude/hooks && cp /tmp/scratch/.claude/hooks/format-edited.ts .claude/hooks/`, then in `.claude/settings.json` set that hook's `matcher` to `Edit\|Write\|MultiEdit` and its `command` to `bun "$CLAUDE_PROJECT_DIR"/.claude/hooks/format-edited.ts` (`"timeout": 20`) |
| `x verify` without `--json` prints its per-step stderr lines for a person (**31.22.0**): `✓ lint 22.0s`, and for a red step its narrowest re-run — no longer `{"step":…}` JSON | a script that parses those lines passes `--json`, which keeps them JSON |
| `x verify`'s `lint` step reports every format and import-order miss as one `X_LINT_FAILED` (**31.22.0**), its fix a single `bunx biome check --write <file…>`; a reader counting one finding per file sees fewer | nothing; run the one command |
| `x verify --changed` gives a route's `page.tsx` its own rule, `page` (**31.22.0**): typecheck, lint, boundaries, filesize, i18n and that route's tests, where it ran every step but `drift` | nothing; `x verify` with no flag is still the verdict |
| `x doctor` lists `error-declared` as differing from the shipped template after the **31.24.0** hop: its `fix:` is now one pasteable call per class — `export const PostNotFound = defineError({ code: 'X_POST_NOT_FOUND', title, status, cause, fix, problemMeta: [...] })`, the binding and the code read off the finding — because `defineError` now takes `problemMeta` and `publicCause: true`, which replace a hand-written class's `registerErrorStatus` / `registerProblemMeta` rows. The rule is the same; nothing new is reported | optional: `x g guard error-declared --force` — it rewrites `guards/error-declared.ts` **and** its `.test.ts`, so review the diff and keep any rule you edited on purpose. Then `x verify` |
| `repo-unbounded` fails the gate in a **new** app from **31.24.0** (`x new` and `x g guard` write it with no `severity` line); an existing app's report-only copy still reads as current in `x doctor`. A bare `.all()` also logs `X_ENTITY_ALL_TRUNCATED` with its call site in dev and test | optional: `x g guard repo-unbounded --force` to make your copy fail the gate on a bare `.all()` — add `.limit(n)` or page with `.page()` at every site it then lists. Then `x verify` |
| `@ultimat3/entity` `ColumnMeta.countedIn` (and `ReferenceOptions.countedIn`) widened in **31.24.0** from `() => AnyColumn` to `CountedIn` — that function, or `{ to, where? }` so a filtered counter carries its `where`. Passing it to `references()` is unchanged; code that READS it off a column's meta and calls it no longer compiles. Shipped in a minor; recorded `As of 2026-11-15` | where you read it: `const to = typeof meta.countedIn === 'function' ? meta.countedIn : meta.countedIn?.to;` |
| `@ultimat3/policy` `PolicyScope` and `policyScope()` return `readonly ScopeNode[]` from **31.24.0** — a condition, `{ or }`, `{ and }` or `{ via }` — where they returned `readonly ScopeCondition[]`. Writing a scope that returns conditions is unchanged; code that reads a scope's nodes and their fields no longer compiles. Shipped in a minor; recorded `As of 2026-11-15` | narrow each node before reading it: `if ('column' in node) { node.column; node.op; node.value }`, and treat `or` / `and` / `via` nodes as groups |
| `@ultimat3/core` `mapBounded` became overloads in **31.24.0** (`settle: 'first' \| 'all'`), so a value typed `MapBoundedOptions` matched none. **31.27.0** accepts it again; its result is `R[] \| PromiseSettledResult<R>[]`, since such a value may carry `settle: 'all'` | pass the options as a literal (`{ concurrency: 4 }` keeps `R[]`), or add `settle: 'first'` |
| shipped guards run **built in** from **31.28.0**: they load from the installed framework, and an app's `guards/` holds only its own guards plus `guards/shipped.json` (a severity per shipped guard: `error`, `warning`, `off`). A copy still in `guards/` runs in place of the shipped one with an `X_GUARD_VENDORED` warning; `x g guard <shipped name>` is refused (`X_GUARD_BUILT_IN`) — `x g guard … --force` is no longer the refresh | `x upgrade --json` — its `vendored-guards` codemod deletes every identical copy, turns a severity-only edit into a `guards/shipped.json` row, and keeps any other edit as `guards/app-<name>.ts` with its diff printed |
| a new shipped guard, `runtime-pin` (**31.28.0**), built in: it reports where the app's Bun pins disagree — `engines.bun`, `packageManager`, `.bun-version`, CI's `bun-version:`, the Dockerfile's `oven/bun` image and its digest | `x upgrade --json` (its `runtime-pin` codemod moves a scaffold-written pin onto today's; a pin you wrote is reported, never rewritten), then `x verify --only boundaries --json`; to opt out, `"runtime-pin": "off"` in `guards/shipped.json` |
| `x upgrade` applies **codemods** from **31.28.0**: every scaffold-owned change between your version and the target is carried as a codemod (`data.codemods`); a file you edited is listed with its diff and never overwritten. After a hop an older CLI drove, apply them with `x upgrade codemods --from <old version> --json` | nothing; read `data.codemods.skipped` after each hop |
| a stopped `x upgrade` (**31.28.0**) leaves `.x/upgrade.json`; rerunning it to the same `--to` finishes the hop — install, codemods, gate — and a second `x upgrade` in the same app is refused while one runs (`X_UPGRADE_LOCKED`). Ctrl-C or SIGTERM now stops the hop's own children too | stash a stopped hop's tree, never commit it: `git stash push --include-untracked`, then `x upgrade --to <same version> --json` |
| a serving role over a schema behind its build **waits** for the migrate step (**31.29.0**) instead of exiting — framework stamp and app migrations alike — and exits after `ULTIMATE_SCHEMA_WAIT_MS` (default 300000); the chart's migrate Job is an Argo CD `Sync` hook in wave −1, named by a hash of its image, its migrate settings and the chart version, deleted on success, and runs on `helm rollback` too | `x upgrade --json` (codemods `migrate-job-ordered`, `helm-alerts-deploy`); after a pre-31.29 chart, `kubectl delete job <release>-migrate` once; `ULTIMATE_SCHEMA_WAIT_MS=0` keeps the old refuse-at-once |
| `overrides` an app carries for `seroval`, `seroval-plugins` or `source-map-js` are no longer needed from **31.28.0**: `@ultimat3/ui`'s `solid-js` peer is `^1.9.18`, which requires the patched `seroval`; `source-map-js` and `immutable` arrive through `sass` and need a refreshed lockfile. `x doctor` warns below each floor (`X_ADVISORY_FLOOR_UNMET`) | drop those `overrides`, then `x upgrade --json` (its `solid-floor` codemod raises `solid-js`) and `bun update source-map-js immutable` |
| two shipped guards report more (**31.40.0**), built in: `raw-colour` (`X_RAW_COLOUR`) also reads a component's inline `style` (`style={{ color: '#f00' }}`, a quoted CSS string), and `untranslated-string` (`X_UNTRANSLATED_STRING`) also reads typed user-facing attributes (`aria-label`, `title`, `placeholder`, `alt`, …). A third, `undeclared-env` (`X_UNDECLARED_ENV`), is new: a raw `process.env.X` / `Bun.env.X` that `app.config.ts` does not declare. Every app runs them on its next install; a copy still in `guards/` keeps the old rule until `x upgrade` migrates it to the release after 31.39.0 | each finding names its edit: a semantic token, a `t('…')` key, or the `envSchema` entry to add; `"<name>": "off"` in `guards/shipped.json` opts out |
| the shipped `undeclared-env` guard reports less (**31.41.0**), built in: a name quoted inside a string (a generated docs file holding `process.env.X` as text) and a read of the OS's own `PATH`, `HOME`, `TMPDIR`, `USER`, `SHELL`, `PWD`, `LANG` or `HOSTNAME` are no longer `X_UNDECLARED_ENV`. A read inside a template's `${…}` still is | nothing, for the built-in guard. A vendored `guards/undeclared-env.ts` you never edited: `x upgrade` migrates it. An edited one keeps your rule; compare it with `x g guard undeclared-env --force`'s diff |
| `live` under a strict floor holds its skips at **0** in CI (**31.42.0**) when `x.verify.json` writes no `skipCeiling.live` and the run reached its database: `X_VERIFY_SKIPS_OVER_CEILING` names the step and the count. A run with no database (no services on the runner) is unchanged: `X_TEST_SERVICES_UNAVAILABLE`, a warning | make each skipped `live` test run — it needs a service the stack does not start, or skips on a condition it should not — or write the ceiling you accept, with its reason: `"skipCeiling": { "live": <n> }` in `x.verify.json`. Then `x verify --only live` |
| `undeclared-env` refuses an inline `defineEnv({ … })` in `app.config.ts` (**31.43.0**): `defineEnv` returns values, so `x env check`, `x env example`, `x secrets` and `x deploy` read no declaration from it — `X_UNDECLARED_ENV` at `app.config.ts:<line>`. Built in; a copy still in `guards/` keeps the old rule until `x upgrade` migrates it to the release after 31.42.1 | `export const envSchema = { … } satisfies EnvSchema; export const env = defineEnv(envSchema);`, the record moved as is, then `x env example` |
| shapes that changed in **31.30–31.42** with no changelog line (found by the public API lock in **31.43.0**): `@ultimat3/cache` `assertFiniteDurationMs` lost its 4th parameter; `@ultimat3/core` `INSTRUMENT_EVENTS` changed and `mapBounded` is overloaded; `@ultimat3/entity` `ColumnMeta.countedIn` and `@ultimat3/realtime/server` `QueryEntry.shape` changed type; `@ultimat3/policy` `PolicyScope`/`policyScope` return `ScopeNode[]`; `@ultimat3/render/server` `IsrController` requires `forgetAll`; `@ultimat3/testing` `ExerciseEffect` changed and `TempTree` requires `spawn` | an `IsrController` or `TempTree` you implement adds the new member; the rest is a type error at the call site, if any |
| `x new`'s CI files pin every `actions/*` step by commit SHA and check out with `persist-credentials: false` (**31.43.0**) | nothing: `x upgrade` applies codemod `ci-pinned-actions`; a hand-edited workflow is listed with its diff to apply by hand |
| `adminActorFrom()` answers a `kind` key on every actor (**31.44.0**), and an admin decision sees the caller's real kind, scopes and `onBehalfOf`: an MCP caller is an agent, a queued batch chunk runs as the actor that queued it | a test asserting `adminActorFrom(...)` with `toEqual` adds `kind: 'user'` (or the actor's kind); a policy that treated every admin caller as a user now sees agents — check rules that read `actor.kind`. A chunk queued before the upgrade runs as a `user`, as it did |
| a `sensitive` admin field is no list filter and no sort key by default (**31.44.0**) | nothing; `filterable: true` / `sortable: true` on the field override, on purpose |
| a `robots.txt` over 500 KiB is obeyed by its first 500 KiB, or refuses the origin when no line ends inside the cap (**31.44.0**) | nothing, unless a scrape relied on an oversized file reading as "no rules": check the target's file, or declare `robots: { ignore: '<reason>' }` |
| a `timestamp()` filter given zoneless ISO text reads it as UTC in both drivers (**31.44.0**); a Postgres whose session `TimeZone` was not UTC read it in that zone | to mean another zone, pass a `Date` or ISO text with its offset (`'2026-01-01T00:00:00+02:00'`) |
| a required column with no default is added nullable and contracted to NOT NULL in the migration's non-transactional step (**31.44.0**), so a fresh or reset database migrates clean | a committed migration that still holds the old `-- backfill "c", then: … set not null;` comment: declare the column `.nullable()`, `x db gen "relax c"`, declare it required again, `x db gen "contract c"`, then `x db migrate`. A populated production table: ship `.nullable()` plus its `backfill()` first, then required |
| two shipped guards change (**31.44.0**), built in: `undeclared-env` (`X_UNDECLARED_ENV`) also refuses a `defineEnv(` record anywhere in app source whose keys `envSchema` in `app.config.ts` does not declare; `untranslated-string` (`X_UNTRANSLATED_STRING`) ends its fix with `x verify --only boundaries`. A copy still in `guards/` keeps the old rule until `x upgrade` migrates it to the release after 31.43.0 | each `undeclared-env` finding names the keys to move into `envSchema`; then `x env example` |
| `x new`'s `ci.yml` uploads each `verify-part-*` document with `retention-days: 1` (**31.45.0**): the verdict job reads it in the same run, and GitHub's 90-day default let one adopter's parts fill the org's artifact storage quota until CI could not run | nothing: `x upgrade` applies codemod `ci-artifact-retention`; an upload that already sets `retention-days` is left as it is. Artifacts already stored keep their 90 days: delete them from the repository's Actions storage settings if the quota is already full |
| codemod `ci-pinned-actions` pins any tagged major of `actions/checkout`, `cache`, `upload-artifact` and `download-artifact` (**31.45.0**), and adds `persist-credentials: false` to each checkout it pins, inside the step's own `with:` when it has one; 31.43–31.44 skipped a workflow on another major (`actions/checkout@v5`) | nothing: `x doctor` names it as `X_UPGRADE_CODEMODS_PENDING`, and `x upgrade codemods --from 0.0.0 --json` applies it. A SHA-pinned line and an action with no pin are never touched |
| the shipped `undeclared-env` guard's fix changes (**31.45.0**), built in; its findings do not: `X_UNDECLARED_ENV` still opens with the `envSchema` line to paste, and adds a second branch for a build-time constant injected by `bun build --define process.env.X=…` (declare a global, `--define NAME=…`), which no deploy sets. A copy still in `guards/` keeps the old text until `x upgrade` migrates it to the release after 31.44.0 | nothing; for a `--define` constant, follow the second branch rather than declaring an env var |
| `x g sign-in --password` and `x g invite` declare `native: { success: (output) => output.next }` on their six actions and drop the `landAt()` helper (**31.46.0**); an app scaffolded before keeps its `landAt`, whose `setRedirect` still answers its forms with a 303 | nothing. Optional, to have one redirect path: on each action, add `native: { success: (output) => output.next }`, replace `landAt(x)` with `x`, delete `landAt` from `sign-in-flow.ts` / `invite.ts`, and move the test that asserted `request.redirect` to a form post through `httpServer({ routes: [toRoute(target)] }).fetch(…)` with `accept: text/html`, asserting `303` and the `Location` — a fresh `x g sign-in --password` writes that test. Then `x verify --only unit,manifest` |
| an offline replay sends `x-ultimate-replay-scope`, and the action route answers a session other than the queue's owner `409 X_REPLAY_PRINCIPAL_MISMATCH`, the entry kept `pending` (**31.47.0**, [Realtime](Realtime#tier-3-shipped-in-2100)); `DEFAULT_CORS.allowHeaders` lists the header | an app setting `cors.allowHeaders` replaces that list (`packages/http/src/config.ts`): add `x-ultimate-replay-scope` to it. A cross-origin caller sending the header needs this; the page outbox replays to a same-origin path, which has no preflight. An app on several processes sets `SESSION_SECRET` (32+ characters), or a replay reaching another process is refused |
| `x exercise` with no `--seed`, and so `x verify`'s `exercise` step, runs one constant seed (**31.47.0**) where each run drew a random one, and `seed` in `.x/exercise.json` is always the number used, never `null`. One tree now gets one verdict, but an `exercise.unprovenMax` measured under random seeds can sit just below the constant seed's figure, so the first gate after the hop can be `X_EXERCISE_UNPROVEN_ABOVE_FLOOR`. `x upgrade` writes a figure only where the app states none, and never raises one | `x exercise --json`, then fix the helper or override each `unproven` record names: pick rows by what they are, never by id order, and assume no order between sized calls ([Testing](Testing)). If the figure that remains is the honest one, raising `unprovenMax` to it is your own reviewed edit of `x.verify.json`. `x exercise --seed random` looks for seed-dependent helpers |
| `x upgrade` stops requiring an `e2e` suite no codemod wrote (**31.47.1**): an app with pages but no `apps/web/site/page.tsx` was left on `X_VERIFY_SUITE_VANISHED`. Rerunning `x upgrade` at the target no longer replays every codemod | nothing: `x upgrade` applies codemod `e2e-suite-floor`, which writes a `page.e2e.test.ts` beside the shortest parameter-free page, or moves `e2e` to `skip` with its why when no page can be visited. To apply codemods an older CLI left behind: `x upgrade codemods --from 0.0.0 --json` |
| 24 shipped guards' fixes change (**31.49.0**), built in; their findings do not: `animated-layout-property`, `bare-error`, `error-declared`, `focus-visible`, `image-dimensions`, `island-mount-clears`, `native-confirm`, `raw-breakpoint`, `raw-colour`, `raw-fetch`, `raw-interval`, `raw-length`, `raw-motion`, `raw-shadow`, `raw-z-index`, `repo-await-in-loop`, `repo-raw-sql`, `repo-unbounded`, `runtime-pin`, `semantic-interactive`, `unbounded-fanout`, `undeclared-custom-property`, `undefined-style-class` and `unzoned-date` end their fix on the one step that re-checks it (`then: x verify --only boundaries`) in place of `then: x verify`, which started the whole gate. A copy still in `guards/` keeps the old text until `x upgrade` migrates it to the release after 31.48.0 | nothing |
| **Upgrading to the next release: what to check**, in this order. `As of 2026-11-19`; each row below names one check, and [`CHANGELOG.md`](https://github.com/developerz-ai/ultimate/blob/main/CHANGELOG.md)'s `[Unreleased]` carries the detail. Five `app.config.ts` keys that were validated and read by nothing are **read** now (the next row) | run the rows in order, then `x verify` |
| an app catalog in `ro`, `es` or `pt-BR` (any spelling, `es-MX` too) now stands on the framework's translation of `ui.*`, `errors.*`, `auth.*`, `admin.*` and the rest (next release): a framework key it never translated renders in its language where it rendered `⟦key⟧`; the link, nav and focus colours read alias roles that default to the accent | nothing. A test asserting `isMiss` on a framework key in one of those locales asserts the string instead; a brand that wants its own link or focus colour sets `link` / `focus` in `defineTheme({ colors })` ([Theming](Theming#alias-roles-links-navigation-focus)) |
| the shipped `raw-motion` guard's fix changes (**31.50.0**), built in; its findings do not: a stylesheet re-declaring a motion scale property (`--duration-base: 180ms`, `--easing-out: cubic-bezier(…)`) is still `X_RAW_MOTION`, and the fix now names `defineTheme({ motion: { duration: { base: '180ms' } } })` in `apps/web/shared/theme.ts` instead of a token that reads the property itself. A copy still in `guards/` keeps the old text until `x upgrade` migrates it to the release after 31.49.0 | nothing; an app that wants its own tempo moves the declaration into `defineTheme({ motion })` |
| `view.text` from `renderView` / `renderRoute` (`@ultimat3/testing`) decodes character references (**31.50.0**, #1329): every numeric one (`&#39;`, `&#x27;`) and the common named ones (`&quot;`, `&apos;`, `&nbsp;`, typographic quotes and dashes, `&hellip;`, `&copy;` …), where through 31.49.0 it decoded only `&lt;`, `&gt;` and `&amp;`. A test asserting a reference in `view.text` (`toContain('Tom&#39;s')`) now fails; `view.html` is unchanged | find them: `grep -rnE "\.text\)\.(toContain\|toBe\|toMatch\|toEqual)\(.*&(#[0-9]+\|#x[0-9a-fA-F]+\|[a-z]+);" --include='*.test.ts' --include='*.test.tsx' .`; assert the decoded text (`toContain("Tom's")`), or better `toContain(t('<key>'))`, the catalog's own string. A test meant to check the escaping asserts on `view.html`. No codemod: a reference in a test string cannot be told apart from text a test means literally |
| the client router every page boots grew between 31.49.0 and 31.63.2: a soft visit that paints before its slowest hole and holds the page on screen (**31.50.0**), modal-route focus past what it does not display (**31.56.0**) and a modal route's reserved loading height (**31.57.0**). Upgrading 31.49 → 31.63.2, one adopter's routes each grew about 3–4 kB minified, so a route budget set close to its figure is `X_BUDGET_EXCEEDED` on `x verify`'s `budgets` step | raise each red route by its measured amount, never cut a feature to hold the old figure: `x verify --only budgets --json` names the file and the literal (the bytes rounded up to a whole kb), then `budget: { js: '<n>kb' }` with `// measured: <bytes> B (x build --target static) — why: client router (31.50–31.57)` directly above it, and `x manifest`. In this repository `bun run budget-raises` holds every raise to that comment |
| `app.config.ts` keys now read (**31.49.0**): `roles` — a `ROLE` it does not list refuses to boot (`X_CONFIG_INVALID`, `meta.key: 'roles'`; `ROLE=migrate` exempt); `database.ssl: true` adds `sslmode=require` on **every** pool — serving roles, `x dev`, migrate, the replicator's `DATABASE_URL` and `REPLICATION_URL`, `x doctor`'s probes, `x db branch`, `x deploy verify` — unless the URL or `PGSSLMODE` states a mode; `cache.defaultTtlMs` sets the boot-built `lru`/`redis` lease (a Redis rung held such values 300 s, now 60 s by default; `0` is refused); `jobs.maxAttempts` (default now `3`, not the documented `5`) and `jobs.backoff` apply to every job declaring no `retry` | `grep -n 'roles\|ssl\|defaultTtlMs\|maxAttempts\|backoff' app.config.ts`. `roles`: every `ROLE` your compose services, Helm values or platform processes start is listed, or drop the key. `ssl: true` against a Postgres without TLS: `database: { ssl: false }` or `?sslmode=disable` in each URL. `defaultTtlMs: 0`: a positive lease. `maxAttempts` / `backoff`: keep them only if they are the retry you want for every job declaring none |
| `pwa.enabled`, `pwa.backgroundSync` and `pwa.push` must be real booleans (**31.49.0**), checked even when `enabled` is false: `'false'` used to turn the PWA **on**; a non-list `pwa.categories` / `shortcuts` / `screenshots`, a non-string `neverCache` entry or `site.favicon` are refused too — `X_CONFIG_INVALID` at boot | each a literal `true` or `false` in `app.config.ts`'s `pwa` block |
| a records channel keyed by a param that is not the tenant column (a `roomId` topic) delivers a tenanted row only to members of that row's tenant, live and on replay (**31.49.0**); every other member receives the seq alone | nothing, unless a channel deliberately fanned one org's rows out to members of other orgs: that feed needs its own untenanted table or a channel keyed by the tenant column |
| `directionOf` / `isRtl` read an explicit script subtag first, and bare `ku` is `ltr` (Kurmanji, Latin script) (**31.49.0**) | an app serving Kurdish in Arabic script under `ku`: rename the locale `ku-Arab` or `ckb`, or its pages render `dir="ltr"` |
| outside dev, an undeclared non-`X_` code on an unclassified 5xx (a driver's `23505`, `ENOENT`, an app's `E_UPSTREAM`) is served as `X_INTERNAL` (**31.49.0**); a hang-up is `499 X_ABORTED`, no longer a reported 500, and `hooks.onError` receives the coded error; the request deadline ends at the headers, so a streamed answer is bounded only by the caller leaving | a client switching on such a code: declare it — `defineError`, or `registerErrorStatus({ E_UPSTREAM: 502 })`. An `onError` matching `AbortError` matches `code === 'X_ABORTED'`. A streamed agent answer that needs a cap: `withChildContext({ signal: AbortSignal.timeout(ms) }, …)` |
| `redisJobDriver()` (**31.49.0**): failed, dead and expired rows expire after 90 days (`deadTtlMs`), and with no `clock` injected leases, retries and gauges are measured on the Redis server's clock | to keep dead rows: `redisJobDriver({ deadTtlMs: 0 })`. A test freezing time against a real Redis driver: `redisJobDriver({ clock })`. Postgres apps: nothing |
| `x g sign-in --oidc` now passes `mfaPath` and writes the second-factor page (**31.49.0**); an app generated before still answers an MFA-enrolled SSO user 401 `X_MFA_REQUIRED` | an OIDC app with MFA users: `mfaPath: '<your second-factor page>'` in its `oauthLogin` / `identityProviderRoutes` call, and that page calling `completeMfa(auth, readMfaChallenge(request) ?? '', code)` then sending `clearMfaChallengeCookie()` ([Auth](Auth)). A fresh `x g sign-in --oidc --dry-run` in a scratch app shows the six files. No codemod |
| beside an `x dev` holding the embedded database (**31.49.0**): `x db migrate` is applied by that dev server; `x db seed`, `x db backfill --write`, the writing `x jobs` verbs and `x auth seal-mfa` refuse `X_DEV_ALREADY_RUNNING`; `x jobs pause\|resume` refuses a queue the app does not serve (`X_CLI_BAD_FLAG`) | a script or agent loop running those beside `x dev`: `x stop --json && <the command> && x dev`. A runbook pausing a queue reached only by `enqueue({ queue })`: add it to `jobs.queues` |
| `x db gen` asks for a plain column made `generated` as a drop (**31.49.0**): `X_MIGRATION_ROLLING_UNSAFE`, then `X_MIGRATION_IRREVERSIBLE` | `x db gen "<name>" --allow-destructive --rolling-unsafe`, or retire the column first. The stored values are lost either way |
| `.search()` inside `crossTenant()` through an external `SearchIndex` refuses a chain naming no tenant (**31.49.0**, `X_INVARIANT_VIOLATED`); `matches(/…/)` refuses an astral literal, a bound above 255, a `-` after a range in a class and a quantified lookaround at declaration; a natural-key `upsertAll` is reported to `entity.row` as `update` with its `before` | an external index: `andWhere('<tenant>', 'in', [<orgId>, …]).search(…)`. A refused pattern: the refusal names the portable spelling. A subscriber or test expecting `insert` there: `update` |
| OAuth (**31.49.0**): `/oauth/register` takes at most 10 `redirect_uris` of 2,048 characters, self-registered clients get `d_` ids that `purge()` reaps once idle and unnamed, limits are per IPv6 /64; `mcpOAuthClient().begin()` refuses a non-loopback `http:` server or issuer, and `refresh()` answers the token it was passed when the server sends none | a hand-written `AuthServerStore`: re-run `authServerStoreConformance` — its `purge` must reap those clients. An internal MCP server on plain `http:` by hostname: serve it over TLS. Consent pages: show `client.host` beside `client.name` |
| a push service's 401/403 keeps the subscription (**31.49.0**), refused by code and logged; a served-stale `isr` answer is `public, max-age=0, s-maxage=0` | after a real VAPID key rotation, old rows stay until each browser re-subscribes or the row expires. Behind a CDN: one extra origin request per stale serve, no stale window at the edge |
| AI and tests (**31.49.0**): `postgresVectorStore()` lexical search matches any word and reads no websearch syntax; `defineEval` refuses a `NaN`, infinite or negative `tolerance` (`X_INVARIANT`); `ULTIMATE_EVAL_RECORD=0` / `false` / `no` / `off` gates; `toBeWithinBudget` refuses a non-finite limit (`X_TEST_NUMBER_EXPECTED`); `chunkDocument` cuts a little earlier | drop `"…"` / `-word` from vector queries; `grep -rn 'tolerance\|toBeWithinBudget' apps packages` — a number ≥ 0, a finite limit. Re-indexing may change chunk ids: re-run `indexDocument` for every document, not a subset |
| `x env check` with no `ULTIMATE_ENV`, `NODE_ENV` or `CI` set checks as **development** (**31.49.0**), as `x dev` runs there; it checked as production. Under `CI`, or with either name set, nothing changes | a deploy script running a bare `x env check` on a host that sets none of the three: `ULTIMATE_ENV=production x env check` |
| `x test <type>` exits 1 with `X_TEST_FAILED` when every test it selected skipped itself (**31.49.0**), where it exited 0 having checked nothing; `x verify` is unaffected | a script calling `x test live` (or any type) without the services: `docker compose -f docker/docker-compose.test.yml up -d --wait && set -a && . docker/test-services.env && set +a` first, or drop the call |
| `x dev` is `✗ dev ready` while migrations on disk are ahead of its database (`X_APP_MIGRATIONS_UNAPPLIED`) or an applied one was edited (**31.49.0**), and a schema finding no longer restarts it; on the embedded database `x db gen` refuses an edited applied migration (`X_MIGRATION_CONFLICT`, nothing written) | a workflow starting `x dev` before its first migrate: `x db migrate`. A script waiting for a fresh `✓` banner after `x db gen`: read `/_x` (or `x dev --json --once`). An edited applied migration: restore it (`git checkout <rev> -- packages/db/migrations/<id>.sql`), or rebuild the dev database with `x stop --json && x db reset` |
| `x policy explain --json` (**31.49.0**): a row whose predicate reads request input it was not given is `verdict: "needs-input"`, `allowed: null`, counted in `data.pending` — it was `allowed: false` | a script reading `!allowed` as denied: `verdict === "deny"`. To decide such a row: `x policy explain <subject> --input '<json>'` |
| an action's `Date` output now reaches the typed client as a `Date` (**31.49.0**), on the plain and enveloped 200 and in streamed `chunk` / `done` frames; past 1,536 bytes of `x-ultimate-dates` an answer's instants stay ISO strings (`http.wire_dates_dropped`, logged once) | island code that called string methods on such a value (`.slice`, `.localeCompare`) must change: `grep -rn 'useAction\|clientStream' apps/web`, then read each such field as a `Date` |
| a scheduled fan-out entry whose `tenant()` throws or answers empty (**31.49.0**) fails the whole occurrence: nothing queued, `jobs.scheduler.entry-refused` logged naming the task, job and entry, retried every tick until repaired | nothing, unless the log shows that line: repair the declaration or the data, and the next tick queues the whole occurrence |
| `x db rollback` against an external `DATABASE_URL` on another machine (**31.49.0**) needs `ROLLBACK_ALLOW_DESTRUCTIVE` naming each id, whatever `ULTIMATE_ENV` says (a compose service host like `db` included) | a script rolling back such a database: `ROLLBACK_ALLOW_DESTRUCTIVE=<id>[,<id>…] x db rollback --json` |
| `x dev` runs only the roles `app.config.ts` `roles` declares, when set (**31.49.0**), and logs the ones it left out; `x dev --role` naming only undeclared roles is `X_CONFIG_INVALID` | an app declaring `roles`: list every role `x dev` should run (the scheduler and sync included) |
| `x tasks run <name>` (new, **31.49.0**) under `ULTIMATE_ENV=production` fires only with `--production` or `ULTIMATE_TASK_RUN=<name>`, else `X_TASK_RUN_PRODUCTION` | nothing |
| `X_JOB_OUTLASTS_DRAIN` with `drain.workerRetireMs: 0` grades against the drain's real cancel (**31.49.0**), the later hooks' reserve and the 2 s margin before the deadline: 21 s of a 25 s `drain.deadlineMs`, was 23 s | `x verify --only manifest --json`; a job it names: raise `drain.workerRetireMs` or lower its `timeout` |
| fix text changed, codes unchanged (**31.49.0**): `X_ENV_MISSING` is the line to add to the file the environment loads; `X_CATALOG_MISSING_KEYS`'s comment half; `X_TEST_FAILED` reruns the first failing file; on the embedded development database `X_MIGRATION_CONFLICT` and `X_MIGRATION_ROLLBACK_DESTRUCTIVE` lead with `x stop --json && x db reset` | anything matching those strings exactly: `grep -rn 'x env check\|as ⟦key⟧' <your scripts>` and match the new text |
| new scaffolds (**31.49.0**): `docker/docker-compose.test.yml` is named `<app>-test-<hash of the directory>` with ports picked per directory, and `package.json` declares `@ultimat3/realtime` | nothing; an existing app keeps its `name:` and dependency set. One importing `@ultimat3/realtime` without declaring it: `bun add --exact @ultimat3/realtime@$(bun -p "require('./package.json').dependencies['@ultimat3/core']")`. Sharing a test stack with a same-named app: its own `name:` and ports in the compose file and `docker/test-services.env` |
| a production container runs one process per declared CPU (**31.49.0**, `ULTIMATE_PROCESSES=auto`, [Processes per container](Deployment#processes-per-container)), and `jobs.concurrency`, `jobs.maxInFlight` and `DATABASE_POOL_MAX` are per **container**, split across its processes. A no-op for a container that declares no CPU quota (no `cpus:` in Compose, no CPU limit in Kubernetes — every scaffold before this): it still runs one process, where container and process are the same. A service that **already** declares `cpus:` of 2 or more, or a Kubernetes CPU limit of 2 or more, runs that many processes once every clamp passes (shared state, the pool, a prebuilt image). The new scaffold's compose declares `cpus:` per role and `init: true`, and carries `sysctls: { net.ipv4.tcp_migrate_req: 1 }` on `web`/`sync` commented out (Linux ≥ 5.14 only: on an older kernel Docker refuses to create the container); its chart pins `ULTIMATE_PROCESSES: "1"` | with no CPU quota anywhere: nothing. A service with `cpus:` or a CPU limit ≥ 2: `x doctor` names the count each role would run; set `ULTIMATE_PROCESSES=1` on it to keep one process, or keep N and, on a host ≥ Linux 5.14, add `sysctls: { net.ipv4.tcp_migrate_req: 1 }` to `web`/`sync`. To use a second core on purpose: `cpus: '2'` on the service (and 256 MiB of `mem_limit` per process), `init: true`, the same `sysctls:` line where the kernel has it, then `x doctor`. A worker with `concurrency: 1` stays serial across the container |
| `x verify`'s `boundaries` step lists `X_BOUNDARY_DEV_IMPORT` under `warnings` for each import to cut where a module the boot scan imports reaches `@ultimat3/cli` (the barrel), `@ultimat3/testing` or `bun:test` through static imports of the app's own files (**31.51.0**). The step stays green; a refusal is planned for `next`. `X_APP_IMPORT_UNRESOLVED` for an import that failed inside an installed package is now `at` the app module that reached it, with `meta.chain` when static imports spell the way there | `git mv apps/web/app/<slice>/<name>.fixture.ts apps/web/test/` and repoint its tests, or drop the import from a module a role needs From 32.0.0 a refusal: entry 21 of the 31.x → 32.0.0 walkthrough. |
| telemetry from a process that never booted an app — a script, a test, a bare `x` command — reports `service.name="unknown_service"`, the OpenTelemetry default, where it reported `ultimate` and version `0.0.1` (**31.52.0**). A served role reports `OTEL_SERVICE_NAME`, then `OTEL_RESOURCE_ATTRIBUTES`' `service.name`, then the app's name, and its version from those attributes, then `BUILD_ID`, then `APP_VERSION` | a dashboard or alert filtering `service.name="ultimate"` filters on your app's name, or on `unknown_service` for scripts and tests |
| the log shows `input.unknown_key` (`X_INPUT_UNKNOWN_KEY`) once per action or query and set of key paths when a caller sends an input key the schema does not declare, naming the nearest declared key (**31.52.0**). The answer is the same as before: the key is dropped. Refusing it is planned for `next` (#1281) | fix each caller the line names — a typo (`limt`) or a stale field — before the next major From 32.0.0 a refusal: entry 7 of the 31.x → 32.0.0 walkthrough. |
| `x verify`'s `boundaries` step lists new built-in guards under `warnings` (**31.53.0**): `motion-adapter` (a direct `motion`, `framer-motion`, `gsap`, `animejs`, `three`, `ogl` or shader-library import in app code), `raw-frame-loop` (a bare `requestAnimationFrame(` with no `// why:`), `effect-without-fallback` (a `<canvas`, `getContext('webgl…')` or `navigator.gpu` outside `EffectCanvas`), `raw-motion-script` (a literal `duration`/`delay` in `.animate(` or a `cubic-bezier(` string) and `animated-layout-script` (a layout key in `.animate(` keyframes). In an existing app they warn and the step stays green; `x new` writes them as `error` rows in `guards/shipped.json`. An app holding a copy in `guards/` keeps it until `x upgrade` migrates it to the release after 31.52.0 | move the call onto `@ultimat3/ui/motion` (`animate`, `motionTiming('<rung>')`, `layout()`, `frameLoop`) or `@ultimat3/effects`, as each finding's fix names; to gate on them now, set the five to `"error"` in `guards/shipped.json` |
| the hop to **31.53.0** runs `x kit`: `.claude/skills/{feature,planx,verify,upgrade,design-research}/` and `.claude/agents/{shape,data,server,web,audit}.md` appear with a `.claude/kit.json` marker, codemod `agent-kit` deletes an unedited `.claude/commands/{feature,planx,verify}.md` or old agent and renames an edited one to `app-<name>.md` (its diff in the report), and `settings-kit-allow` adds `bunx x shot`, `bunx x kit` and `bunx x upgrade --dry-run` to `.claude/settings.json`. From then on `x verify`'s `manifest` step reports an edited or missing managed file (`X_KIT_DRIFT`) and an app file under a managed name (`X_KIT_SHADOWED`); without the marker it is one warning | keep your own skill or agent as `app-<name>`; to drop a managed one, name it in `kit.json`'s `"off"`; `bunx x kit` restores the rest |
| an app's catalogs may be split, one file per namespace under `packages/i18n/catalogs/<locale>/` (**31.52.0**); a flat `<locale>.json` keeps working unchanged. The shipped `untranslated-string` guard's fix changes, built in; its findings do not: `X_UNTRANSLATED_STRING` names the namespace file under `catalogs/en/` in a split app, `catalogs/en.json` otherwise. A copy still in `guards/` keeps the old fix text until `x upgrade` migrates it | nothing. To split: `bunx x i18n split`, then `bunx x verify` — it rewrites `packages/i18n/src/index.ts`'s imports and widens `.gitattributes`' catalog rule ([I18n](I18n#split-catalogs)) |
| a push device is removed when the sign-in that subscribed it ends (**the release after 31.62.0**): `pushSubscribe` stores `ctx.actor.sessionId` (new, set for a cookie sign-in) and `installWebPush` hears `@ultimat3/auth`'s `onSessionEvent`, so `logout`, `revokeSession`, `revokeOtherSessions`, `revokeUserSessions` and `disableUser` delete the devices of the sessions they end. The next migrate adds `x_push_subscriptions.session_id`; a row stored before it has none and is removed on its holder's next sign-out of any session. | nothing. A device signed out must subscribe again (`subscribeToPush` on a click). A store of your own may add `removeForSession` and `moveSession` for one statement each; without them the listener uses `listFor` and `remove`. An app keeping its own per-sign-in rows registers `onSessionEvent` too ([Auth](Auth)) |

## 29.x → 30.0.0, entry by entry

Released 2026-11-07: `CHANGELOG.md`'s `## 30.0.0` breaking entries in their order, grouped by package, lowest tier first. No legacy path, no codemod, no shim. Rows are never renumbered; each row's `CHANGELOG.md` line names it as `(#N)` after the dash.

### The upgrade, top to bottom

| # | Do | What you see until you do | Entries |
|---|---|---|---|
| 1 | commit, then `bunx @ultimat3/cli@latest upgrade --json`: it pins every `@ultimat3/*`, raises the Bun floor, installs and runs the gate | `X_UPGRADE_DIRTY_TREE` on a dirty tree | — |
| 2 | `x db gen "same-tenant keys"`, commit `packages/db/migrations` and `packages/db/schema/`. A validate failing `X_DB_FOREIGN_KEY_VIOLATION` found rows already pointing across tenants: decide those rows, or state `crossTenant: '<reason>'` on an edge that means it | `X_DB_DRIFT` from `drift`, and `X_SCHEMA_DUMP_DRIFT` for the new framework columns. An entity whose `{ table }` differs from its name moves its keys to the table they always meant in the same migration. `X_DB_DRIFT` from a dump column no snapshot records is an edited migration: restore it | 8, 25, 46, 53 |
| 3 | `x verify --only typecheck` and close every error: a `Date` off a step result, `step.waitForEvent` with no `schema`, a hand-written `TotpReplayGuard`, `DeliveryLedger`, `JobDriver` or `StorageDriver`, a hand-built `ReferenceDescription` or `PoolProfile`, a `Record<StageName, …>`, `'queue-depth'`, `REPLAYED_HEADER` from `@ultimat3/action`, `requestedUrls()`, `suspenseBoundaries`, `csrfBlocked` with two arguments, a read of `DownloadFile.body`, `ERROR_PAGE_LINKS.homepage`, `FormSchema` or its siblings from `@ultimat3/ui`, `JSX_NODE` from `@ultimat3/render`, a hand-written `JobHandle` or `JobsFacade`, an exhaustive `switch` or `Record` over `ErrorSource`, a hand-built `AppConfig`, `retentionPlan` / `RetentionPlan` / `Deploy` from `@ultimat3/pwa`, `retainBuildIds` passed to `generateServiceWorker`, `input.prompt` off a `DefineEvalInput`, `MCP_PROTOCOL_VERSION`, an exhaustive `switch` over `McpAuthRefusal` | a compile error at each site | 8, 16, 21, 22, 25, 30, 32, 35, 39, 40, 43, 44, 45, 47, 50, 57, 58, 61, 62, 65, 66, 67, 68, 69, 70, 73 |
| 4 | `x verify --only manifest`: correct a misspelt name in `mcpConfirmations({ tools })`, or expose the action, or build a hand-written server at module scope in `apps/<app>/mcp.ts`. For a role load, add the import its fix names to `apps/web/api/index.ts`, or move the declaration into a module that imports no `.tsx` and no stylesheet | `X_MCP_CONFIRMATION_TOOL_UNKNOWN`, `X_ROLE_LOAD_INCOMPLETE` | 18, 27 |
| 5 | `x verify --only unit,contract,job`: move each fixture the new refusals name | `X_DB_TRANSACTION_CLOSED`, `X_INVARIANT_VIOLATED`, a memory-driver fixture wiring two tenants refused, `X_N_PLUS_ONE_QUERY` from a memory-backed loop now counted, `X_MAIL_KEY_MISSING` from a mail test, an `enqueue` spy on a spread `memoryJobDriver()` that `enqueueMany` or the relay no longer calls | 3, 4, 8–14, 19, 20, 41, 48, 63 |
| 6 | `grep -rnE "render: '(isr\|static)'" apps/`: a page varying per visitor becomes `ssr`, and every parameter a `load` or page reads goes in `revalidate: { query: ['<name>'] }` | nothing fails: a signed-in `load` sees nobody, and a query the key dropped serves one document for every value | 23, 24 |
| 7 | `grep -rnE "upsertAll\|seed\.upsert" apps/ packages/`: name each column a collision must overwrite. A wide `insertAll` that relied on partial progress splits its own batch | nothing fails: a timestamp stops moving on re-upsert, or a failed batch leaves no rows | 11, 12, 13 |
| 8 | read `mcpConfirmations({ tools })` against every `agent({ tools })` and every MCP server: the agent's `output` reports the pending confirmation id, and a tool that must run unconfirmed leaves `tools` | the write answers `X_MCP_CONFIRMATION_PENDING` and writes nothing | 17, 26 |
| 9 | **before the next column drop:** declare it `retired`, deploy, then drop | `X_MIGRATION_ROLLING_UNSAFE` from `x db gen` | 5 |
| 10 | **before the deploy:** move a CDN rule keyed on `public, immutable` for `/media`; re-upload through the server an XML or `+xml` object over 64 KiB that awaits promotion | a CDN miss; `X_STORAGE_TYPE_REJECTED` at promotion | 6, 7, 15 |
| 11 | `grep -rnE "onShutdown\|retry\(" apps/`: reorder a close hook that depends on running first; wrap a retry or a write that must outlive its caller in `runToCompletion(fn)` | nothing fails: a write or a retry stops with its caller | 1, 2, 3 |
| 12 | `grep -rn "'null'" apps/ packages/`, and read each list built from `URL.parse(…).origin`: list real origins with their scheme | `X_CORS_CONFIG_INVALID` at boot | 28 |
| 13 | read each `HeadTag` with a non-http(s) `href`: serve an inline SVG favicon from `site.favicon`, or a same-origin path under `assets/` | nothing fails in production; `head.attribute_dropped` once in dev | 29 |
| 14 | `x manifest`, commit `openapi*.json` and `x.manifest.json`, once, after every other edit | `X_MANIFEST_STALE` from `manifest` | 38, 42, 49 |
| 15 | `x verify --only manifest` for `X_JOB_OUTLASTS_DRAIN`: raise `drain.workerRetireMs` or lower the job's `timeout` | `X_JOB_OUTLASTS_DRAIN` naming the job, its limit and the budget | 52 |
| 16 | `x verify --only i18n`, then `x i18n sync <locale>` per locale it names, and translate what it seeds. Add the framework's `mail.*` keys `meta.keys` lists to `packages/i18n/catalogs/<locale>.json` by hand. A subject interpolates only the payload's top-level scalars: put each `{slot}` there | `X_CATALOG_MISSING_KEYS`; `X_MAIL_KEY_MISSING` from `send()` | 33, 34, 48 |
| 17 | `x verify --only boundaries`: move each `packages/*` file's runtime import of `apps/*` down. A scaffold from before 30.0.0 has two: `packages/mcp/src/index.ts` (`export const appMcp = () => defineAppMcp({ name, include: 'exposed' })`, no import of `apps/web/api/health`) and `packages/db/src/seed.ts` (`const DEMO_ORG_LABEL = 'org:demo';`) | `X_BOUNDARY_PACKAGE_TO_APP` | 55 |
| 18 | `x g query` / `x g backfill` take `--feature <slice>`; a new table is `x g resource <name>` | `X_FEATURE_REQUIRED`, zero files written | 54 |
| 19 | every upload action's input carries `size: file.size`; every `disk.signedUrl(key, { method: 'PUT', maxBytes })` on s3 adds `contentLength: file.size`; `S3_FORCE_PATH_STYLE` is `0`, `1` or blank in every environment | `X_STORAGE_UPLOAD_SIZE_UNDECLARED`; `X_CONFIG_INVALID` at boot; a 403 `SignatureDoesNotMatch` for a client PUTting another length | 36, 37, 56 |
| 20 | **before the deploy:** the autoscaler adapter gains `max by (queue) (queue_demand)` and an app's own chart its worker HPA metric; set `drain.workerRetireMs` (or `0` for the old stop) and re-deploy with `x deploy --method helm`. A scaffolded chart's `preStop` arrives by editing `docker/helm/templates/_helpers.tpl`: `const end = Date.now() + {{ int $cfg.retireSeconds }} * 1000; for (let n = 1; Date.now() < end; n++)` | the HPA reads a metric nothing publishes; an old worker Terminating up to an hour while it holds a job | 30, 51 |
| 21 | **before the deploy:** a transaction's slow outbound await moves before `withTransaction`; a pod behind a pooler sets `DATABASE_POOLER` and both bounds with `alter role`, as `X_DB_POOLER_OPTIONS_REFUSED` prints; size `DATABASE_POOL_MAX` from the pool gauges | `X_DB_STATEMENT_FAILED` (`25P03`) on an idle transaction; `X_DB_POOL_EXHAUSTED` where a statement used to queue | 31, 32 |
| 22 | `x verify --only budgets`: it now builds when `.x/build-stats.json` is missing or older than your source. A route it finds over budget: shrink it, or raise the budget by the measured figure with the reason. Raise `stepTimeoutMs.budgets` in `x.verify.json` if the build outlasts the 5-minute step deadline | `X_BUDGET_EXCEEDED` on a route stale stats hid | 59 |
| 23 | optional: delete `bin/check.ts` and the `check` script, and run `bun run verify` (`x verify`) locally and in CI. A script that killed `x dev` by pid or `pkill` calls `x stop --json` | nothing fails: `bun run check` still works and does not build twice | 60 |
| 24 | a compose deploy of an app scaffolded before 30.0.0: in `docker/docker-compose.prod.yml`'s `x-image` block, `tmpfs: [/tmp, '/app/.x:uid=1000,gid=1000']` (1000 is the `USER` of `docker/Dockerfile`), then `x env init --production` if the app has no `.env.production` | `X_STORAGE_UNWRITABLE … EACCES` at boot on every role; `X_DEPLOY_ENV_MISSING` before the first step | — |
| 25 | `grep -rn "outboxRelay(" apps/ packages/`: a relay that runs the row loop (a driver without `enqueueMany`, such as `redisJobDriver`) against very slow publishes passes `batchSize: 100` | nothing fails: 500 rows must publish inside the 30 s claim lease, or they are claimed again | 64 |
| 26 | optional, a repository that copies `ci.yml`'s `tested` job ([CI-Parallel-Gate](CI-Parallel-Gate#a-push-a-green-pr-run-already-tested)): give each reused job, the verdict job included, `needs: tested` and `if: ${{ !cancelled() && needs.tested.outputs.tested != 'true' }}` and no other `if` | without `!cancelled()`, a red or cancelled `tested` skips every job instead of running them | — |
| 27 | an MCP client: a browser page on another origin calling `POST /mcp` lists that origin in `http.cors.origins`; a script reaching `x mcp serve` through a LAN name or a tunnel uses `localhost`; a test pinning `initialize`'s `2025-06-18` answer offers that revision | `403` `X_MCP_ORIGIN_REFUSED`; `421` `X_MCP_HOST_REFUSED`; `protocolVersion: '2025-11-25'` | 71, 72, 74 |
| 28 | `x verify --only typecheck`: add `createRoot` to each `setSolidRuntime` call, `ui.first` to a `Record<UiKey, string>`, `errors` to a hand-built descriptor, `raw` to a hand-built `WorkloadToken`; drop each read of `QueryPoll.ms`. Add `failureCapture` and `time` to a hand-built `AppConfig`, `detectedCookie` to a full `TimeZoneConfig`, `queryGraph` to a `DevHost`, `mailTemplates` to a hand-built `DevSources`, and the caller to each direct `read` of an MCP resource. Add the 48 keys entry 122 lists to a `Record<UiKey, string>`, a `null` check to each read of `ChartPoint.value` and each `barRects()` rect, `none` to a direct `chartTable()` call, and `async` to a hand-built `refetch`; make an `interface` that extends `OpenGraph`, `BarChartProps` or `TabsProps` a `type … = … & { … }` | TS2345, TS2741, TS2339, TS2554, TS18047, TS2312, TS2322, TS2375 | 75, 77, 82, 83, 86, 111, 114, 115, 116, 117, 119, 121, 122, 123, 125 |
| 29 | `x verify --only contract`: give each guarded action and query an `exercise`, and fix what its generated input finds. A keyset list that drew a disabled Previous takes `firstHref` | `X_CONTRACT_EXERCISE_UNDECLARED`, `X_CONTRACT_DEFECT`, `X_CONTRACT_EXERCISE_UNREACHED`, `X_UI_INVALID_VALUE` | 76, 78, 80, 81 |
| 30 | `grep -rn "refresh()" apps/`: a caller that wanted focus on `<main>`, the title read out, or a navigation cancelled says so itself | nothing fails: focus stays where it was | 79 |
| 31 | `x verify --only e2e`: name what the audit lists — visible text, `aria-label`, `<label for>`, `alt` (`alt=""` for a decorative image), a `<title>`, `<html lang>`, nothing focusable under `aria-hidden` — or give that test `{ a11y: { allow: [{ role, selector, because }] } }`. A raw-tab test (`browser.session.newTab()`) names what it lists too, or calls `allowA11y([{ role, selector, because }])` before the navigation. A hand-written `E2eBrowserPage` implements or forwards `accessibilityTree(request)` | `X_E2E_A11Y_VIOLATION` naming each element; `X_TEST_FIXTURE_UNAVAILABLE` from every `e2eTest` on a page without the method | 88 |
| 32 | `x verify --only unit,contract`: a test that asserted a `factoriesFor` value by its old name rule asserts the declared one, or builds it with `defineFactory`; a test that relied on a memory write surviving a failed `memoryTransactor().run` writes it outside the transaction | an assertion on an old name-derived value (`<column>-<index>`, `new Date(0)`, `'USD'` in a `…Currency` text column) fails; `X_SEED_GRAPH_UNSATISFIED`; a row gone after a rolled-back transaction | 89, 90 |
| 33 | `x exercise --json`: paste each printed `fix:` entry into `apps/web/exercise.ts`'s `defineExercise({ … })` — an actor its policy allows, an `input` binding a real row — or give the primitive `{ off: '<why>' }`; then `x exercise <name> --json` for that one. An app with no `apps/web/exercise.ts` writes `import { defineExercise } from '@ultimat3/testing'; export const exercise = defineExercise({});` first | `X_CONTRACT_EXERCISE_UNREACHED` from the `exercise` step, one per primitive | 91 |
| 34 | for each entity `exercise` names: `orgId: uuid().tenant()` in its columns, `x db gen '<table> tenant'`, and on a table that already holds rows `x g backfill <name> --feature <slice>` to fill it; or `entity('<name>', { shared: '<why it belongs to no tenant>' })` | `X_ENTITY_TENANT_UNDECLARED` from the `exercise` step | 92 |
| 35 | `x verify --only unit,contract,job`: await every write inside a `memoryTransactor().run`; a test that asserted an `onCommit` effect right after a nested `run` asserts it after the root's | `X_DB_TRANSACTION_CLOSED`; an effect not yet run where the old one had run | 93 |
| 36 | `x db gen`, commit `packages/db/schema/`; `x verify --only seo` and add each `description` it names (or `seo: { llms: false }`); then `x exercise --json` and close each plan finding with the `indexes:` line and `x db gen` it prints, or a stated `scan`, `expectedSeqScan` or `expectedQueryLoop` reason | `X_SCHEMA_DUMP_DRIFT`; `X_SEO_LLMS_DESCRIPTION_MISSING`; `X_QUERY_UNINDEXED`, `X_QUERY_SORT_UNSERVED`, `X_QUERY_SCALES_WITH_ROWS` | 112, 113, 118 |
| 37 | `x verify --only unit,contract,e2e`: mock each module in the file that reads it, and move a test pinning a palette order, an empty chart gap cell or `deltaOf(x, 0) === undefined` to the new answer. Then `x build --target static`: put each image a finding names under `apps/web/site/assets/` and pass `asset('assets/<file>')`, or drop `avif` from that route's `formats`. Read each served `responsiveImage()` over `asset()` for its own `widths` or `formats`, and each `defineTheme()` brand for `chart-1` and `chart-5` against `bg-soft`. A site route whose `prerender()` or `load` reads the app's own query passes `entries: report.entries, llmsPages: report.llmsPages` to `siteSeo({ … })` in `apps/web/prerender.ts` | `X_TEST_MODULE_MOCK_UNRESTORABLE`, or a test that reads the real module; `X_UI_INVALID_VALUE`; `X_IMAGE_SOURCE_UNREADABLE`, `X_IMAGE_UNSUPPORTED`; 404 `X_ASSET_VARIANT_UNDECLARED`; `X_UI_CONTRAST_INSUFFICIENT`; `X_CLIENT_TRANSPORT_FAILED` from the export | 120, 124, 126–130 |
| 38 | `x verify --only boundaries`: end each `.island.tsx`'s `mount` with `return render(() => <Island {...props} />, el)` and type it `(): () => void`; a plain-DOM island returns a function that removes what it added | `X_ISLAND_DISPOSER_MISSING` | 131 |
| 39 | `x verify --only typecheck,boundaries,contract-diff`: give an out-of-tree `AuthAdapter` the nine `PasskeyStore` methods; read a function `limit` from `descriptor.rateLimitPerCall`; pass `decide` the signature and give a custom `McpConfirmation` its `quorum`, `approvers`, `approvals`; move a hand-rolled websocket to `deviceSocket({ path, resolveToken, onFrame })`; then `x manifest` and commit the new `meter` field | TS2420, TS2339, TS2554; `X_SOCKET_HAND_ROLLED`; `X_MANIFEST_DRIFT` | 132–136 |
| 40 | give a custom `PushDeviceStore` `noteBadToken` and `clearBadToken` and pass `TokenCache.invalidate` the refused token; with `history: true` on Postgres, `x db gen "history exact images"`, and parse a history reader's `bigint`/`decimal` value as a string | TS2420, TS2554; `X_DB_DRIFT` until the migration exists | 137, 138 |
| 41 | pass the grant's server-side `policy` to every `signPart` and `completeUpload`; give a hand-written `LiveHandle` `retry()` and a custom event bus's `find` the event `id` and `afterId`; replace `enqueueInTx` with `handle.enqueue`; a client calling with cached Basic credentials across sites sends a Bearer token or comes from a listed origin | TS2345, TS2741, TS2305; `X_INVARIANT`; `X_CSRF_BLOCKED` | 139–143 |

### Entry by entry

Tier 0 — `@ultimat3/core` (1–2). Tier 1 — `@ultimat3/db` (3–5), `@ultimat3/storage` (6–7). Tier 2 — `@ultimat3/entity` (8–14), `@ultimat3/http` (15), `@ultimat3/auth` (16). Tier 3 — `@ultimat3/action` (17–20), `@ultimat3/jobs` (21–22). Tier 4 — `@ultimat3/render` (23–24), `@ultimat3/notify` (25). Appended after the tier order: `@ultimat3/mcp` (26–27), `@ultimat3/http` (28), `@ultimat3/render` (29). Appended by the second wave, by tier: `@ultimat3/core` (30), `@ultimat3/db` (31–32), `@ultimat3/i18n` (33–34), `@ultimat3/storage` (35–37), `@ultimat3/http` (38–40), `@ultimat3/entity` (41), `@ultimat3/query` (42–43), `@ultimat3/action` (44), `@ultimat3/jobs` (45–46), `@ultimat3/render` (47), `@ultimat3/mail` (48), `@ultimat3/manifest` (49), `@ultimat3/testing` (50), `@ultimat3/cli` (51–56). Appended by the third wave, by tier: `@ultimat3/http` (57), `@ultimat3/ui` (58), `@ultimat3/cli` (59–60). Appended by the wave 3 gate fix: `@ultimat3/render` (61). Appended by the fourth wave: `@ultimat3/jobs` (62–64), `@ultimat3/core` (65–66), `@ultimat3/pwa` (67–68), `@ultimat3/ai` (69), `@ultimat3/mcp` (70–73), `@ultimat3/cli` (74). Appended by the fifth wave: `@ultimat3/ui` (75–78), `@ultimat3/render` (79), `@ultimat3/action` (80–82). Appended by wave 5b: `@ultimat3/auth` (83), `@ultimat3/cli` (84), `@ultimat3/mcp` (85), `@ultimat3/realtime` (86), `@ultimat3/core` (87). Appended by wave 6a: `@ultimat3/testing` (88–89), `@ultimat3/entity` (90). Appended by wave 6b: `@ultimat3/cli` (91), `@ultimat3/entity` (92–93). Appended by wave 7: `@ultimat3/cli` (94), `@ultimat3/testing` (95), `@ultimat3/auth` (96–97), `@ultimat3/jobs` (98–100), `@ultimat3/scraping` (101), `@ultimat3/db` (102), `@ultimat3/ai` (103). Appended by wave 8: `@ultimat3/cache` (104), `@ultimat3/db` (105–106), `@ultimat3/core` (107), `@ultimat3/db` (108), `@ultimat3/cli` (109–110). Appended by wave 9: `@ultimat3/core` (111), `@ultimat3/db` (112), `@ultimat3/seo` (113), `@ultimat3/http` (114), `@ultimat3/mcp` (115–116), `@ultimat3/admin` (117), `@ultimat3/cli` (118). Appended by wave 10: `@ultimat3/seo` (119), `@ultimat3/auth` (120), `@ultimat3/realtime` (121), `@ultimat3/ui` (122–127), `@ultimat3/testing` (128), `@ultimat3/cli` (129–131). Appended by the issues PR (#990–#999): `@ultimat3/auth` (132), `@ultimat3/action` (133), `@ultimat3/mcp` (134), `@ultimat3/manifest` (135), `@ultimat3/cli` (136). Appended by sweep 1: `@ultimat3/notify` (137), `@ultimat3/db` (138). Appended by sweep 2: `@ultimat3/storage` (139), `@ultimat3/realtime` (140), `@ultimat3/http` (141), `@ultimat3/jobs` (142–143).

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `close`-phase `onShutdown` order | a close hook relies on running before one registered after it: hooks now run last-registered first, so register in the order you want released. `accept` and `inflight` are unchanged |
| 2 | `retry()` | a retry must outlive its caller: it now stops when the ambient `ctx.signal` aborts and never waits past `ctx.deadlineAt`. Write `runToCompletion(() => retry(work, policy))`. Outside a request context nothing changes |
| 3 | a write past `requestTimeoutMs` or a job's cancellation | the work must land anyway: it now rolls back. Wrap the whole of it, `runToCompletion(() => withTransaction(fn))`: wrapped inside the transaction, the statement lands and the COMMIT is still refused. It drops the deadline for what runs inside it, so give a raw `fetch` in there its own. A keyed `idempotent` action already runs in that scope, up to `configureIdempotency({ scope, ceilingMs })`, twice `requestTimeoutMs` by default; a handler past it is aborted and its key replays `X_IDEMPOTENCY_RUN_CEILING` |
| 4 | a statement on a finished `DbTx` | one outlives its scope: it is `X_DB_TRANSACTION_CLOSED`, not an autocommit. `await` it inside `withTransaction(fn)`, or use `outsideTransaction(fn)` for work that must outlive the scope |
| 5 | dropping a column | you drop in one release: set `retired: ['<c>']` and `x db gen "retire <c>"`, deploy, then remove it and `x db gen "drop <c>" --allow-destructive`. One instance that stops before it starts: `--rolling-unsafe` |
| 6 | `promoteAttachment` | a pending object's bytes do not match its type: it reads the first 64 KiB and refuses. An XML or `+xml` object over 64 KiB refuses too: upload it through the server. An object overwritten during promotion refuses `X_STORAGE_OBJECT_CHANGED`: promote again once the upload has finished |
| 7 | the content sniff | a file opens with over 4,096 B of whitespace: refused everywhere. Trim it before upload |
| 8 | `references()` between two tenant-scoped entities | always once: `x db gen "same-tenant keys"` adds one unique index per referenced table and swaps the key online. A row already crossing tenants fails the validate: decide it, or state `crossTenant: '<reason>'` on an edge that means it, including two tenant columns meaning different things. A memory test wiring a parent and child across tenants moves its fixture. `onDelete: 'set null'` needs Postgres 15+. A null tenant column skips the check. A hand-built `ReferenceDescription` needs `sameTenant: null` and `targetTable`. An entity declared with a `{ table }` that differs from its name, as a target: `X_DB_DRIFT` until `x db gen` |
| 9 | `update`, `updateWhere`, `transition` | a value `insert` would refuse reached them: it is refused before the statement, not as `X_DB_STATEMENT_FAILED`, and a number written to a text column is an error, not a coercion. Pass the column's type |
| 10 | `orderBy` on a `json`, `bytes` or array column | you order by one: refused at plan time (it paged wrongly or threw past page 1). Order by a scalar |
| 11 | `db.x.upsertAll`, `seed.upsert` | you relied on a collision resetting unnamed columns: name the column, `{ ...row, label: 'default', createdAt: now }`. A timestamp expected to move on re-upsert (`reviewedAt`) is named or declared `onUpdateNow()`. Both `X_INVARIANT_VIOLATED`: rows naming different columns (give each row the same columns), and rows naming only the conflict target or primary key, which answer `would write nothing`: `db.blocks.upsertAll([{ blockerId, blockedId }], { onConflict: ['blockerId', 'blockedId'] })` takes `onMatch: 'nothing'` when "already there" is fine, or a named column to overwrite |
| 12 | `repo.upsertAll` on a hand-held repository | one row holds `label: undefined` and another a value: `X_INVARIANT_VIOLATED`. Give every row a value, or none |
| 13 | a wide `insertAll` / `upsertAll` | you relied on partial progress when one failed: it now leaves nothing. Split the batch yourself and call once per part |
| 14 | a soft delete under a JS-only invariant | the stamped row breaks the rule: refused on Postgres too, and `deleteWhere` past `MAX_ASSERTED_ROWS` matched rows is refused. Relax the invariant for the stamped row, or delete in smaller `where` sets |
| 15 | `/media` on a shared key | a CDN rule keys on `public, immutable`: it misses from now on. Serve a public image from `apps/web/site/assets/` via `asset()`, or from an app route using `objectResponse`. Existing variants under old keys go unread and are re-minted once |
| 16 | a custom `totpReplay` | you wrote one: replace `isUsed`/`remember` with `claim(subject, step, at): Promise<boolean>`, answering `true` the first time, `false` for a replay, and rejecting when its store is down. A framework-booted app needs no edit: drop the option and the boot installs `postgresTotpReplayGuard`, whose table `x_totp_steps` is applied at boot (`ROLE=migrate` on an external database) |
| 17 | a tool in both `mcpConfirmations({ tools })` and `agent({ tools })` | an agent calls it: it now waits for a person. Have the agent's `output` report the pending confirmation id, or remove the tool from `tools` to let the call run unconfirmed. With two deciders on one tool, the first registered answers in-app |
| 18 | a decision action's module that reaches a document | `manifest` goes red with `X_ROLE_LOAD_INCOMPLETE`: add the import its fix names to `apps/web/api/index.ts`, or move the declaration into a module that imports no `.tsx` and no stylesheet |
| 19 | `asProjectableAction(handBuilt)` | you compare by identity: it returns a copy behind the gate, and projecting that copy, or a spread of it, passes the gate once. Compare a hand-built tool by `name` |
| 20 | a failed agent tool's text | a test pins the rendered `(fix: …)` of an error that declares `callerFix`: the model now sees `callerFix`. Move the assertion with it |
| 21 | `step.run`'s answer | you read a value JSON changes: a `Date` is a compile error at the read, so write `new Date(value)`; a miss stored from `undefined` is `null`, so compare `=== null`; a value JSON cannot hold (a `bigint`, a cycle, `NaN`, an infinity, an invalid `Date`, a NUL, a lone surrogate) is `X_STEP_OUTPUT_UNSERIALIZABLE`; a keyed action answering such text is `X_IDEMPOTENCY_OUTPUT_UNSERIALIZABLE`. A step's object keys read in `jsonb`'s order on every attempt. Runs in flight across the upgrade replay as they always did |
| 22 | `step.waitForEvent` | you wait on an event: `schema` is required and `<T>` is gone. Pass a schema |
| 23 | `isr` and `static` routes | a `load` reads the actor, a cookie, `Authorization` or any other inbound header: it now sees none, `ctx.ip` and `ctx.peer` are `null`, `ctx.tz` is the app's default, and `ctx.url` is the document's address, with no undeclared query. A page that varies per visitor is `render: 'ssr'`. With no declared origin, a process stores `isr` pages for 16 request origins: set `APP_URL` if you serve more |
| 24 | an `isr` route with no `revalidate.query` | its `load` or page reads a query parameter: the route now serves one document for every value, and nothing can see that from the key alone. List it in `revalidate: { query: ['<name>'] }` |
| 25 | `x_notify_deliveries`, `DeliveryLedger` | always, for the column: `x db gen`, commit `packages/db/schema/`. An app with its own ledger also takes the table below. A channel whose send can outlast five minutes sets `reclaimAfterMs` above its slowest send, or a reclaimer overlaps it |
| 26 | a tool in `mcpConfirmations({ tools })` on a server you handed no `confirmations` | a caller relied on it running at once: it now waits. To let a call run unconfirmed, remove the tool from `tools` |
| 27 | a name in `mcpConfirmations({ tools })` | no exposed action, exposed query, MCP tool or in-process tool answers to it: `X_MCP_CONFIRMATION_TOOL_UNKNOWN` at `manifest`. Correct the spelling, or expose the action. A hand-written tool counts once its `defineAppMcp` has run when the app loads, so build that server at module scope in `apps/<app>/mcp.ts` |
| 28 | `cors.origins` containing `'null'` | you list it, or build the list from `URL.parse('localhost:3000').origin` (no scheme): `X_CORS_CONFIG_INVALID` at boot, with or without credentials. List real origins with their scheme: `configureHttp({ cors: { origins: ['http://localhost:3000'] } })`. A public, credential-free API uses `origins: ['*'], credentials: false` |
| 29 | a `HeadTag` `href` | a `link` carries `data:image/svg+xml`, any other `data:` type, or a scheme outside `http`, `https`, `mailto`, `tel`, `sms`: it prints no `href` (`android-app:` and `ios-app:` stay on `rel="alternate"`; a raster `data:image/` stays). Serve the file: `site.favicon` for an icon, or a same-origin path under `assets/`. `head.attribute_dropped` names the tag and attribute in dev |
| 30 | the `ScalingSignal` `'queue-depth'` | you name it, or an adapter rule reads `queue_depth` for the worker HPA: it is `'queue-demand'`, `SCALING_METRICS['queue-demand']` is `queue_demand`. Add the adapter rule `max by (queue) (queue_demand)`. `queue_depth` stays, the ready-only gauge for a backlog alert |
| 31 | a plain statement behind a full pool | you relied on it queueing past `acquireTimeoutMs`: it answers `X_DB_POOL_EXHAUSTED`. Raise `DATABASE_POOL_MAX` or fix the slow statement. A statement unanswered past the role's bound plus 5 s is `X_DB_UNAVAILABLE` and the pool is replaced; an autocommit write may have landed, and a job worker re-runs that attempt, so make such a write idempotent |
| 32 | a transaction left idle, `PoolProfile` | a transaction awaits slow outbound work: past 30 s (`web`, `sync`) or 120 s (`worker`, `scheduler`) the server closes it, `X_DB_STATEMENT_FAILED` (`25P03`). Do that work before opening it. A hand-built `PoolProfile` adds `idleInTransactionMs`. Behind a pooler, set `DATABASE_POOLER` and both bounds with `alter role` |
| 33 | keys only a mail or a push names | `x verify`'s `i18n` step reports them: `x i18n sync <locale>`, then translate |
| 34 | an `en` key another locale lacks | always, for a key reached only through a template literal: `x i18n sync <locale>`. A `⟦…⟧` marker over such a key stays missing until replaced |
| 35 | a third-party `StorageDriver` | you wrote one: implement `streamRange(key, [first, last])`, reading no byte before `first`, and `putStream(key, stream, { maxBytes, … })`, storing nothing past `maxBytes` |
| 36 | `grantUpload` | your own action builds the grant: its input carries `size: file.size` (`uploadFile` already sends it), or `X_STORAGE_UPLOAD_SIZE_UNDECLARED`. `grant.maxBytes` is now that size, not the policy's; an s3 URL accepts exactly that many bytes, so another length is 403 `SignatureDoesNotMatch` |
| 37 | `disk.signedUrl(key, { method: 'PUT', maxBytes })` on s3 | you call it: refused. Add `contentLength: file.size`, or drop `maxBytes` for a URL that binds nothing |
| 38 | the problem document's `retry` | a golden test pins a whole body, or a middleware adds `retry: errorRetry(error)`: the member is on every document, 401 and scope 404 included. Add it to the test; delete the middleware. `x manifest` regenerates `openapi.json`'s `Problem` |
| 39 | `PIPELINE_STAGES`, `StageName` | a `Record<StageName, …>`: add `compress`. A handler whose answer must not be coded sets `no-transform` |
| 40 | `csrfBlocked(pathname, reason, ip, origin)` | you call it: pass the request's `ip` and `origin` |
| 41 | `memoryRepo` and the `statements` fixture | a memory-backed test that uses `statements` loops: it now fails `X_N_PLUS_ONE_QUERY` / `X_N_PLUS_ONE_WRITE`. `preload()`, or `expectedQueryLoop('<why>', …)` |
| 42 | a read's published `rows:` | an app declaring `rows:` finds `openapi*.json` stale: `x manifest`, commit. Later, a member removed, retyped or made optional fails `contract-diff` with `X_MANIFEST_BREAKING` until the app's major moves |
| 43 | `DownloadFile.body` | code reads the field rather than handing it over: narrow the function form, `(range?) => BodyInit`, whose `size` is required |
| 44 | `REPLAYED_HEADER` | `import { REPLAYED_HEADER } from '@ultimat3/action'`: import it from `@ultimat3/core` |
| 45 | a custom `JobDriver` | implement `demand(): Promise<readonly QueueDemand[]>`: per queue, the running rows not held by a worker whose live registry row says it drains, plus the due `ready`/`delayed`/`suspended` rows of an unpaused queue; list only queues above 0, sorted by code unit |
| 46 | `x_job_workers.build` | always, for the dump: `x db gen`, commit `packages/db/schema/` |
| 47 | `suspenseBoundaries`, `ModeSpec.needsSuspense` | you pass or read them (TS2353 / TS2339): delete the key or the read. To stream, wrap the slow read: `<Hole fallback={<Skeleton lines={3} />}>{readRows}</Hole>` from `@ultimat3/render` |
| 48 | `send()` | a mail holds a key the locale lacks, a catalog value still `⟦…⟧`, or a `{slot}` the payload's top-level scalars do not carry: `X_MAIL_KEY_MISSING`, a framework `mail.*` mail included. Add the key, translate it, or put the field at the top level |
| 49 | `QueryFact.rows`, `Manifest.mounts` | an app declaring `rows:` or a mount: `x manifest`, commit. Later, a name dropped from a mount's `scopes` or a changed `prefix` fails `contract-diff` with `X_MANIFEST_BREAKING` until the app's major moves |
| 50 | `requestedUrls()` | you call it: `requestLog().map((call) => call.url)` answers the same list. `NetworkSnapshot.seen` is `NetworkSnapshot.log` |
| 51 | the worker retire | always, on a chart: a rollout leaves an old worker Terminating while it holds a job, for up to `retireSeconds`. `drain.workerRetireMs: 0` keeps the old stop. An app's own chart keeps its values until `x deploy` sets the retire |
| 52 | a job's `timeout` | it outlasts the worker's budget: `X_JOB_OUTLASTS_DRAIN` at `manifest`. Raise `drain.workerRetireMs`, or lower the `timeout` |
| 53 | `packages/db/schema/04_tables/` against the newest snapshot | a column one holds and the other does not: an edited migration. Restore the file, then `x db gen` |
| 54 | `x g query`, `x g backfill` | you named no slice: pass `--feature <slice>`, or `x g resource <name>` for a new table |
| 55 | a `packages/*` runtime import of `apps/*` | you have one: move the code down. `import type` passes, and `packages/db/src/` may read an entity module |
| 56 | `S3_FORCE_PATH_STYLE` | it holds anything but `0`, `1` or blank: `X_CONFIG_INVALID` at boot. Write `1` |
| 57 | `ERROR_PAGE_LINKS.homepage` | you read it: it is removed, and the default error page links only the repository. `ERROR_PAGE_LINKS.repository` is unchanged. An app that wants its own links ships `apps/web/site/errors/<status>.html`, as before |
| 58 | `FormSchema`, `FormValidationResult`, `FormValidationIssue`, `formatFieldPath`, `IssuePathSegment` from `@ultimat3/ui` | you import one: take `StandardSchemaV1`, `StandardResult<unknown>`, `StandardIssue`, `formatPath`, `StandardPathSegment` from `@ultimat3/schema`. A hand-written schema handed to `formBinding({ schema })` adds `version: 1` and a `vendor` beside `validate`. `parseFieldPath`, `fieldSelector` and `MAX_FIELD_INDEX` are unchanged |
| 59 | `x verify`'s `budgets` step | your stats were stale: it builds first (`x build --target static --no-preflight --out .x/verify-static`) and weighs fresh bytes, so a route stale stats hid is red. Shrink it or raise its budget by the measured figure; `x verify` can be one static build slower after an edit (8.2 s on `dummy/social-media-clone`) |
| 60 | `bin/check.ts`, `bun run check` | a script or CI step expects a new scaffold to have them: run `bun run verify`. An existing app keeps its own; it still works |
| 61 | `JSX_NODE` from `@ultimat3/render` | you import it: `import { JSX_NODE } from '@ultimat3/core/render-node'`, the same global symbol. `HOLE_NODE` and `ISLAND_NODE` live there too |
| 62 | a hand-written `JobHandle`, `JobsFacade` or `JobDriver` | you wrote one: each gains a required member. `JobHandle.enqueueMany(inputs, options?)` (a fake built from `job()` has it already). `JobsFacade.enqueueMany(handle, inputs, options?)`, or build the facade with `outboxJobsFacade()`. `JobDriver.enqueueMany(requests)`: answer each request as `enqueue` would, in order, in one round trip, opening with `assertEnqueueMany('<driver>', requests)`; a driver with no batch primitive loops its own `enqueue`. It refuses a request carrying `onConflict: 'error'` (`X_INVARIANT`): send that one alone through `driver.enqueue`. `OutboxStore.stageMany` / `markPublishedMany` stay optional |
| 63 | an `enqueue` spy on a spread `memoryJobDriver()` | a test wraps the driver as `{ ...driver, enqueue: spy }` and drives `handle.enqueueMany` or the outbox relay: both go through `driver.enqueueMany`, so the spy is never called. Wrap that member too |
| 64 | `outboxRelay()`'s default `batchSize` | it claims 500 rows a pass, not 100. Pass `batchSize: 100` to keep the old figure; the one reason to is a relay running the row loop (a driver without `enqueueMany`, such as `redisJobDriver`) against very slow publishes, where 500 rows must still publish inside the 30 s claim lease |
| 65 | `ERROR_SOURCES`, `ErrorSource` | an exhaustive `switch` on `ErrorSource` with no `default`, or a `Record<ErrorSource, …>`: add a `browser` arm. It is what `/_client-errors` reports with, once `clientErrors.enabled` is set |
| 66 | `AppConfig` | you build one by hand (a test fake, `{ … } as AppConfig` aside): it gains the required `assets` and `clientErrors` (TS2741). Spread `defineConfig({ name })`'s answer, or add `assets: { retain: undefined }` and `clientErrors: { enabled: false, anonymous: false, perMinute: 30 }` |
| 67 | `retentionPlan`, `RetentionPlan`, `Deploy` from `@ultimat3/pwa` | you import them (TS2305): delete the call, which retained nothing unless your own code acted on its answer. To keep earlier builds' hashed files served across deploys, declare `assets: { retain: { disk: '<a disk every web pod shares>', builds: <n> } }` in `app.config.ts`, with that disk in `defineStorage({ disks })` |
| 68 | `ServiceWorkerConfig.retainBuildIds` passed to `generateServiceWorker` | you pass it (TS2353, excess property): delete the key. An activating worker keeps only its own build's caches; a tab open across a deploy gets earlier builds' chunks from the server, through `assets: { retain: { disk, builds } }` |
| 69 | `DefineEvalInput` | you read `input.prompt` off one (TS2339): it is `PromptEvalInput \| AgentEvalInput`; narrow with `'prompt' in input`. A `defineEval({ prompt, … })` call is unchanged, and a custom `Scorer` typed against `{ output; expected? }` still compiles. An eval of a prompt an `agent()` runs may move to the agent arm, `defineEval({ name, agent, cases: [{ name, input }], tools: { <tool>: (input) => <answer> }, scorers, baseline, tolerance })`, with its baseline re-recorded by `ULTIMATE_EVAL_RECORD=1 x test eval` |
| 70 | `MCP_PROTOCOL_VERSION` from `@ultimat3/mcp` | you import it (TS2305; it was `'2025-06-18'`): `MCP_MODERN_VERSIONS[0]` for the modern revision (`'2026-07-28'`), `MCP_LEGACY_VERSIONS` for the handshake ones. `grep -rn MCP_PROTOCOL_VERSION apps packages` finds every caller |
| 71 | the MCP revision a server answers | a client or test pins `initialize`'s answer: it echoes an offered `MCP_LEGACY_VERSIONS` revision, else `2025-11-25` (was always `2025-06-18`). A request whose `_meta` names `2026-07-28` is served statelessly, with no `initialize` or `ping`; an unserved version in `_meta` or `MCP-Protocol-Version` is `400` `-32022`. Legacy clients (`initialize`) keep working unchanged |
| 72 | `POST /mcp` with an `Origin` | it is not this app and not in `http.cors.origins`: `403` `X_MCP_ORIGIN_REFUSED`, before `resolveToken`. Call from the app's own origin, list a sibling page's origin in `http.cors.origins`, or call from a client that sends no `Origin` |
| 73 | `McpAuthRefusal` | an exhaustive `switch` over it, or a `Record<McpAuthRefusal, …>`: add an `'origin-refused'` arm (`mcp.auth.origin-refused`, `onAudit`'s `auth-refused` with status 403) |
| 74 | `x mcp serve --transport http` | you reach it through a name that is not `localhost`, `*.localhost` or a loopback address: `421` `X_MCP_HOST_REFUSED`. Use `http://localhost:<port>/mcp` or `http://127.0.0.1:<port>/mcp`. `GET`/`DELETE` on it answer `405` `X_METHOD_NOT_ALLOWED`, not `404` |
| 75 | `setSolidRuntime` | every island that registers the runtime: add `createRoot` to the `solid-js` import and to the call, `setSolidRuntime({ createContext, useContext, createSignal, createMemo, createEffect, onCleanup, createRoot })`. A six-name call no longer compiles (TS2345). A whole `solid-js` namespace still registers |
| 76 | `DataTable`'s `rowKey` | two rows answering one key are `X_UI_INVALID_VALUE`: make the key the row's primary key — unique within `rows`, stable across updates, never an index — `rowKey={(row) => row.id}` |
| 77 | `UI_KEYS`, `UiKey` | a `Record<UiKey, string>`: add `ui.first` |
| 78 | a cursor-mode `Pagination` with no `prevCursor` | it no longer draws a disabled Previous. To give a keyset list a way back, pass `firstHref` (link mode, `listUrl().firstHref`) or `onFirst` (callback mode) |
| 79 | `refresh()` from `@ultimat3/render/client` | code that relied on the old behaviour, [the table below](#entry-79-what-refresh-no-longer-does) |
| 80 | `.contract()` on a non-public action or query | it calls your handler 16 times with generated legal input: pass `{ exercise: { actor } }` or `{ exercise: { off: '<reason>' } }`, [the rules below](#entry-80-the-exercise-assertion) |
| 81 | `sampleInput` | you imported action's `sample-input` module by path; it is gone: `import { sampleInput } from '@ultimat3/schema/sample'` |
| 82 | `ActionDescriptor`, `QueryDescriptor`, `Query` | code that assigned `.method` to a `'POST'`-typed variable widens it to `ActionHttpMethod`. A hand-built descriptor adds `errors: null`; a hand-built `Query` adds `contract` |
| 83 | `WorkloadToken` (`@ultimat3/auth`) | you build one by hand, usually a test fake: add `raw`, the decoded payload (`raw: {}` where nothing reads it) |
| 84 | a deployed role's app modules | a module throws on import or registration: the role now exits `X_APP_MODULE_LOAD_FAILED` instead of serving without it. `x manifest --json` names the module and why |
| 85 | MCP tool descriptions | you snapshot `tools/list`: an undescribed query reads `Read with the "<name>" query.`, an admin action quotes its name. Set `mcp: { description }` to keep your own wording. `exposedPrimitives()` returns opted-in primitives only |
| 86 | `QueryPoll` | you read `.ms`: keep the number you passed to `pollEvery` |
| 87 | `.contract()` / `exerciseAction` / `exerciseQuery` | you ran one with `ULTIMATE_ENV` or `NODE_ENV` set to `staging` or `production`: run it under `bun test` |
| 88 | `e2eTest`, `E2eBrowserPage` (`@ultimat3/testing`) | Every `e2eTest` now audits the browser's accessibility tree. Name what it lists — visible text, `aria-label`, `<label for>`, `alt` (`alt=""` for a decorative image), a `<title>`, `<html lang>`, nothing focusable under `aria-hidden` — or add `{ a11y: { allow: [{ role, selector, because }] } }` to that test. A tab a suite drives itself (`browser.session.newTab()`) is audited too: name what it lists, or call `allowA11y([{ role, selector, because }])` in that test before the navigation. A hand-written `E2eBrowserPage` passed to `installE2eDriver({ page })` must implement or forward `accessibilityTree(request)`. `toAxNode` is imported from `@ultimat3/testing`, not `@ultimat3/cli`'s `cdp-shot-a11y.ts` |
| 89 | `factoriesFor` (`@ultimat3/testing`) | a test reads a value it never set: it is now the column's declared default, an enumerated value or its kind's value, never derived from the name. Set the value in the call (`build({ column: … })`) or a `defineFactory`. A registry whose `$columns` are not `entity()` columns throws `X_SEED_GRAPH_UNSATISFIED`: pass real entities |
| 90 | `memoryTransactor().run` (`@ultimat3/entity`) | a memory-store write inside it that names no `tx` must survive the transaction throwing: move it outside `run`. A write that names no `tx` now rolls back with the transaction, as on Postgres |
| 91 | `x verify` (`@ultimat3/cli`) | a registered action, query or job no generated run reaches as an allowed actor: the new `exercise` step is red with `X_CONTRACT_EXERCISE_UNREACHED`. Paste the entry `x exercise --json` prints into `apps/web/exercise.ts`, or give `{ off: '<why>' }`. A script that pinned the step count reads one more (`VERIFY_STEP_NAMES`) |
| 92 | `entity()` (`@ultimat3/entity`) | an entity with no tenant column references, directly or through others, one that has one: `X_ENTITY_TENANT_UNDECLARED` from the `exercise` step. Add `orgId: uuid().tenant()` and `x db gen '<table> tenant'` (with `x g backfill` on a table holding rows), or declare `shared: '<why>'` |
| 93 | `memoryTransactor().run` (`@ultimat3/entity`) | a test writes after the transaction ended — an unawaited promise — and now gets `X_DB_TRANSACTION_CLOSED`; or it relied on a nested `run`'s `onCommit` effect running at that nested commit: it now runs at the root's, and never after the root rolls back |
| 94 | `x exercise`, the `exercise` step (`@ultimat3/cli`) | a primitive hands tenant B a row of tenant A's, or changes one, when B passes A's ids: `X_TENANT_LEAK` / `X_TENANT_WRITE_CROSSED`. Read and write by input id through the repository scoped to `ctx.actor`; `x exercise <name> --json` reruns it |
| 95 | `SeedWriter` (`@ultimat3/testing`) | you wrote one by hand: add `snapshot: async (rows) => rows.map(() => null)` at least — TS2741 otherwise. A seeded count per tenant moved: an untenanted child of a tenant-owned table now has rows under each tenant |
| 96 | the framework schema (`@ultimat3/auth`) | you commit a schema dump: five `x_oauth_*` tables appear. `x db gen`, then commit `packages/db/schema/` |
| 97 | `VerificationPurpose` (`@ultimat3/auth`) | you `switch` over a purpose or type one as the two-value union: it is `string`. Add a default arm; declare a new purpose with `defineVerificationPurpose` |
| 98 | `publishEvent` on the Postgres bus (`@ultimat3/jobs`) | you commit a schema dump: `x_job_steps_waiting_idx` appears; `x db gen`, commit. A wait that relied on the 30 s poll to notice an event published by other means than `publishEvent`: `eventPoll: '30s'` |
| 99 | `StepStatus`, step names (`@ultimat3/jobs`) | you `switch` over `StepStatus`: handle `started` and `cleared`. A step named `unwinding` or `compensate:<x>`: rename it. A hand-written driver keeps compiling: `resolveStep` is optional |
| 100 | enqueuing a tenant-declared job (`@ultimat3/jobs`) | it names another org than its `tenantId` or the acting user's: `X_JOB_TENANT_MISMATCH`. Enqueue from the job's own org, or inside `crossTenant(reason, fn)` by an actor holding `tenancy:cross` when crossing is meant. A client that read the code as a 500 now gets 403. Rows already queued that way go dead: re-enqueue them, never `x jobs retry` |
| 101 | `ScrapePage`, the wedge watchdog (`@ultimat3/scraping`) | you wrote a `ScrapePage` fake: add `activity(): void` (the shipped fakes carry it). An attached browser now closes when the watchdog fires, not when the run unwinds: a run that waits on slow work the page cannot see calls `page.activity()` |
| 102 | the schema dump (`@ultimat3/db`) | the database holds a policy, hand-written or from `rowSecurity`: it is rendered under `10_policies/` and no longer named in `unrendered.sql`. `x db gen`, commit `packages/db/schema/`. A hand-built `CatalogDescription` adds the two row-security fields |
| 103 | a prompt over the model's window (`@ultimat3/ai`) | you matched `X_AI_PROVIDER_UNAVAILABLE` or the provider's text for it: the code is `X_AI_CONTEXT_OVERFLOW`, terminal, and `agent()` compacts and retries first, ending `X_AGENT_CONTEXT_EXHAUSTED`. A run over dense tool results compacts earlier: raise `compact: { at }` (up to 1) if it summarises too soon |
| 104 | the Redis client (`@ultimat3/cache`, `@ultimat3/jobs`) | you relied on `Bun.redis` queueing commands while Redis was down: a cache read is now a miss at once and `enqueue` is `X_DRIVER_UNAVAILABLE`. Catch it where a queued retry was implied. A `client` you hand in keeps its behaviour and gets the deadline |
| 105 | the framework schema (`@ultimat3/db`, `@ultimat3/admin`) | you commit a schema dump: `x_migrations.destructive` and `x_error_groups` appear. `x db gen`, commit `packages/db/schema/` |
| 106 | a rollback (`@ultimat3/db`) | you roll back across a migration a newer build recorded as destructive: `X_MIGRATION_ROLLBACK_DESTRUCTIVE`. Check the older build on the newer schema, then `ROLLBACK_ALLOW_DESTRUCTIVE=<id>[,<id>]` on the migrate role |
| 107 | `ClientErrorsConfig` (`@ultimat3/core`) | you build one by hand: TS2741 on `vitals`. `{ ...CLIENT_ERRORS_DEFAULTS, enabled: true }` |
| 108 | a statement inside a transaction (`@ultimat3/db`) | one runs past the role's `statement_timeout` + 5 s on purpose: it now fails `X_DB_UNAVAILABLE`, where it hung. Raise the bound in that transaction: `setLocal(tx, { statement_timeout: '<ms>' })` |
| 109 | `x exercise`, the `exercise` step (`@ultimat3/cli`) | a job makes an effect outside `step.run` that a retry repeats: `X_JOB_CRASH_DIVERGED`. Wrap the effect the finding names in `step.run('<name>', …)`; there is no pin |
| 110 | the chart (`docker/helm`) | your cluster serves the Prometheus operator and you did not want the ServiceMonitor or the alert rules: set `serviceMonitor.enabled: false` and `alerts.enabled: false`. A dashboard grouping on the scrape's labels sees `app_kubernetes_io_instance` |
| 111 | `AppConfig` (`@ultimat3/core`) | you build one by hand (a test fake, `{ … } as AppConfig` aside): TS2741 on `failureCapture` and `time`. Spread `defineConfig({ name })`'s answer, or add `failureCapture: FAILURE_CAPTURE_DEFAULTS` and `time: TIME_DEFAULTS` |
| 112 | the framework schema (`@ultimat3/db`) | you commit a schema dump: `x_failures` appears and `drift` is `X_SCHEMA_DUMP_DRIFT`. `x db gen`, commit `packages/db/schema/` |
| 113 | `/llms.txt`, the `seo` step (`@ultimat3/seo`) | a public, static `site/` page has a `title` and no `description`: `X_SEO_LLMS_DESCRIPTION_MISSING`. Add `description` to its `defineRoute({ meta })`, or set `seo: { llms: false }` in `app.config.ts`. |
| 114 | `TimeZoneConfig` (`@ultimat3/http`) | you build a full `TimeZoneConfig` or `HttpConfig` literal: TS2741 on `detectedCookie`. Spread `DEFAULT_TZ_CONFIG`; `configureHttp({ tz })` is unaffected |
| 115 | `McpResource.read`, `ResourceRegistry.read` (`@ultimat3/mcp`) | you call either yourself: TS2554. Pass the admitted caller: `resource.read(caller)`, `registry.read(uri, caller)`. A resource whose `read()` takes no argument is unchanged |
| 116 | `DevCapabilities` (`@ultimat3/mcp`) | you wrote a `DevHost`: TS2741 on `queryGraph`. Implement `queryGraph(question)` — `x impact <node> --json`'s data for `{ kind: 'impact' }`, `x graph --from --to --json`'s for `{ kind: 'path' }` — or throw for a host with no graph |
| 117 | `DevSources` (`@ultimat3/admin/dev`) | you build one by hand: TS2741 on `mailTemplates`. Add `mailTemplates: async () => []`, or build it with `defaultDevSources()` |
| 118 | `x exercise`, the `exercise` step (`@ultimat3/cli`) | a statement no index serves, a limited read that sorts, or a loop over rows: `X_QUERY_UNINDEXED`, `X_QUERY_SORT_UNSERVED`, `X_QUERY_SCALES_WITH_ROWS`. `x exercise --json`; paste the printed `indexes:` line into that `entity()` and run its `x db gen`, or declare the reason: `entity({ scan: '<why>' })`, `expectedSeqScan('<why>', fn)`, `expectedQueryLoop('<why>', fn)`; a loop is usually a missing `preload()` |
| 119 | `OpenGraph` (`@ultimat3/seo`) | you extend it, or spread one while setting `image`: TS2312, TS2375. Write `type MyOg = OpenGraph & { … }`, and `{ ...og, image, capture: undefined }` |
| 120 | `postgresAuthAdapter()` (`@ultimat3/auth`) | you build it with no client and rely on it keeping that client past a later `setDbClient`, or outside a `withTransaction` it is now called in: pass the client, `postgresAuthAdapter(client)` |
| 121 | `QueryAccessor.refetch` (`@ultimat3/realtime`) | you hand-build an accessor (a test fake): TS2322 on `refetch`. Write `refetch: async () => {}`. Where `noFloatingPromises` is on, `void x.refetch();` or `await x.refetch();` |
| 122 | `UI_KEYS`, `UiKey` (`@ultimat3/ui`) | a `Record<UiKey, string>`: add the 48 keys entry 122 lists, or build it with `uiCatalog(t)`. Code that read `Object.keys(UI_KEYS)` in declaration order reads it alphabetical |
| 123 | `ChartPoint`, `barRects`, `BarChartProps`, `chartTable` (`@ultimat3/ui`) | you read `point.value` or a `barRects()` rect as always there, extend `BarChartProps`, or call `chartTable()` yourself: TS18047, TS2312, TS2345. Check `value === null` and skip a `null` rect; `type X = BarChartProps & { … }`; pass `none: t(UI_KEYS.chartNone)` |
| 124 | `BarChart`, `Sparkline`, `LineChart`, `AreaChart`, `deltaOf` (`@ultimat3/ui`) | you pass a negative value you expected drawn at zero, a series whose `values` do not match `keys`, or test an empty gap cell or `deltaOf(x, 0) === undefined`: clamp it yourself (`Math.max(0, v)`); give each series one value per key, `null` for a gap (`X_UI_INVALID_VALUE`); assert `ui.chart.none`'s text and the signed difference |
| 125 | `TabsProps` (`@ultimat3/ui`) | you extend it or index `TabsProps['onChange']`: TS2312, and `onChange` is `\| undefined`. Name the mode you mean: `TabsButtonProps`, or `TabsLinkProps` for link tabs |
| 126 | `CommandPalette`, `filterItems` (`@ultimat3/ui`) | a test pins the filtered order, or that an accented label stays out: assert the ranked order, label prefix first |
| 127 | `CONTRAST_PAIRS`, `defineTheme()` (`@ultimat3/ui`) | your brand sets `chart-1` or `chart-5` under 4.5:1 against `bg-soft`, or `fg-strong`, `accent` or a status role under 3:1 on a surface: `X_UI_CONTRAST_INSUFFICIENT` names the pair and its ratio. Move that role until it passes |
| 128 | the test preload (`@ultimat3/testing`) | a test passed by reading a module another file mocked: mock it in the file that needs it. `X_TEST_MODULE_MOCK_UNRESTORABLE` on a file's first test: the file before it mocked a module that does not load. Hand that dependency to the code under test as a parameter, or run `x test unit --isolate` |
| 129 | `x build --target static`, `responsiveImage()` (`@ultimat3/cli`) | a static page names an image the export does not hold, or asks for `avif`: `X_IMAGE_SOURCE_UNREADABLE`, `X_IMAGE_UNSUPPORTED`. Put the file under `apps/web/site/assets/` and pass `asset('assets/<file>')`, or an absolute URL; drop `avif` from that route's `formats`. A CDN rule keyed on `?w=` now sees `/_img/` paths |
| 130 | `/assets/*` (`@ultimat3/cli`) | a served `responsiveImage()` over `asset()` passes its own `widths` or `formats`, or a link adds `?q=`: 404 `X_ASSET_VARIANT_UNDECLARED`. Drop the override, or store the image and serve it from `/media`, which answers any width |
| 131 | `.island.tsx` `mount` (`@ultimat3/cli`) | `x verify --only boundaries` is red with `X_ISLAND_DISPOSER_MISSING`: end `mount` with `return render(() => <Island {...props} />, el)` and type it `(): () => void`; a plain-DOM island returns a function that removes what it added (an `AbortController`'s `abort`) |
| 132 | `AuthAdapter` (`@ultimat3/auth`) | an adapter you wrote is TS2420 until it implements `PasskeyStore`'s nine methods; `passkey-postgres.ts` is the reference. The built-in adapters need nothing |
| 133 | `ActionDescriptor.rateLimit` (`@ultimat3/action`) | a reader that met a function `limit` there reads `rateLimitPerCall`; `rateLimit` is now the fixed limit or `null` |
| 134 | `McpConfirmationStore`, `McpConfirmation` (`@ultimat3/mcp`) | a custom store's `decide` takes the signature as its fifth argument and records it; a hand-built confirmation carries `quorum`, `approvers` and `approvals`. The Postgres store's three new columns are added at boot |
| 135 | `x.manifest.json`, the contract diff (`@ultimat3/manifest`) | `x manifest` adds `actions[].meter`: commit it. Introducing or tightening a meter is now `breaking` in `x verify --only contract-diff` |
| 136 | a websocket upgrade (`@ultimat3/cli`) | `x verify --only boundaries` is red with `X_SOCKET_HAND_ROLLED` on `server.upgrade` or `Bun.serve({ websocket })`: declare `deviceSocket({ path, resolveToken, onFrame })` instead |
| 137 | `PushDeviceStore`, `TokenCache` (`@ultimat3/notify`) | a store you wrote is TS2420 until it implements `noteBadToken` and `clearBadToken`; a caller of `invalidate()` passes the token the provider refused. The built-in stores need nothing; `x_push_devices.bad_tokens` is added at boot |
| 138 | `history: true` images (`@ultimat3/db`) | `x db gen "history exact images"` reinstalls the trigger; a reader that did arithmetic on a `bigint` or `decimal` value in `before`/`after` parses the string; timestamps are UTC `…Z`. Rows already written keep the old spelling |
| 139 | `signPart`, `completeUpload` (`@ultimat3/storage`) | pass the policy the grant was made under — the app's own, never a value from the request; without it both throw `X_INVARIANT`. The browser's `MultipartUploadClient` is unchanged |
| 140 | `LiveHandle` (`@ultimat3/realtime`) | a handle you wrote is TS2741 until it implements `retry(): boolean`: re-send the subscribe of a refused registration and answer whether it did |
| 141 | `CsrfCheckInput`, the `csrf` stage (`@ultimat3/http`) | a caller of `checkCsrf` passes `authorization: request.header('authorization')`; a write a browser sends with only cached Basic, Digest or Negotiate credentials is now judged like a cookie session — send `Authorization: Bearer`, or list the origin in `cors.origins` |
| 142 | `enqueueInTx` (`@ultimat3/jobs`) | TS2305 on the import: call `handle.enqueue(input)` (or `jobsFacade().enqueue`) inside the transaction — it joins it and runs the refusals `enqueueInTx` skipped |
| 143 | `EventLookup.find` (`@ultimat3/jobs`) | a custom event bus returns each event's `id` and seeks strictly past `(afterMs, afterId)` when `afterId` is given. A job live across the deploy was queued with no tenant, so a plain enqueue of its key afterwards is a new job |

### Entry 25: a hand-written `DeliveryLedger`

A compile error until it does:

| Was | Now |
|---|---|
| `claim(claim, at): Promise<boolean>` | `claim(claim, at): Promise<DeliveryClaimAnswer>`: `{ outcome: 'owned', claimId }`, `{ outcome: 'sent' }` or `{ outcome: 'held', retryAfterMs }` |
| `settle(claim, status, at): Promise<void>` | `settle(claim, status, at, claimId): Promise<boolean>`: `false` when `claimId` no longer owns a `sending` row, and nothing changes |

A `sending` row is no longer re-claimable at once: it is held for `reclaimAfterMs`, default `DEFAULT_DELIVERY_RECLAIM_MS` (5 minutes). A retry landing inside it raises `X_NOTIFY_DELIVERY_HELD` and is rescheduled past the window with the attempt uncounted.

### Entry 79: what `refresh()` no longer does

Only an app that relied on the old behaviour has anything to do:

| Relied on | Now | Do |
|---|---|---|
| focus landing on `<main>` after `refresh()` | focus stays on the control the visitor was in; `<main>` only when it is gone | call `document.querySelector('main')?.focus()` after `await refresh()` where that is wanted |
| the title read out after `refresh()` | nothing is announced | announce in the app's own live region |
| `refresh()` cancelling a navigation in flight | it resolves and does nothing; that navigation lands | `await navigate(location.href, { replace: true })` to replace it |
| `refresh()` re-fetching the page under an open modal | nothing is fetched | `closeModal()` first, then `refresh()` |

### Entry 80: the exercise assertion

`.contract()`'s fourth assertion calls the handler 16 times with input `input:` accepts, inside a rolled-back transaction.

| Case | Answer | Do |
|---|---|---|
| no `exercise`, on a non-public action or query | `X_CONTRACT_EXERCISE_UNDECLARED` | `{ exercise: { actor } }`, or `{ exercise: { off: '<reason>' } }`. A public one (its policy admits an anonymous caller) runs as the signed-out caller with nothing declared |
| an input a generated uuid cannot satisfy: a row id, an org the policy compares | every run stops before the handler | a binder: `{ exercise: { actor, input: (drawn) => ({ ...drawn, postId, orgId }) } }` |
| the handler throws uncoded, fails its output schema, or answers a coded 5xx on a legal input | `X_CONTRACT_DEFECT`; an `errors:`-undeclared code counts as a 5xx | fix the handler. The `fix:` is the `bun test <file> -t '<name>: handler survives generated input'` that replays the run |
| no run reaches the handler: every run denied, or a sealed network | `X_CONTRACT_EXERCISE_UNREACHED` | a grant the actor holds, or a binder |
| the memory store (`storeMode` `memory`) | each run's writes roll back, as on Postgres (since entry 90; before it, what a run wrote stayed until the next `seed()`) | nothing |

### Not breaking, but you will see it

| What moved | Do |
|---|---|
| with `DATABASE_REPLICA_URL` set, a request that wrote sets `__Host-x-pos` and `x-ultimate-position` | nothing. A proxy with a cookie allowlist passes `__Host-x-pos`; stripped, the next read may land on a standby that has not replayed the write |
| a job attempt that completed and was acked leaves `ctx.signal` un-aborted (`As of 2026-11-07`); before, its timers' writes and enqueues were refused `X_ABORTED`, "was cancelled" | nothing. A body that read an aborted signal as "the run ended" reads the settle instead (`onSettled`); work that must outlive a FAILED attempt too runs in `runToCompletion(() => work)` from `@ultimat3/core` |
| `onSettled`'s `ctx.signal` is live | a hook that treated an aborted signal as "the run ended" reads `settled.outcome` instead. It is aborted at `onSettledTimeout`, 30 s across every try by default: raise it on a hook that takes longer |
| `publishEvent` inside a transaction commits and rolls back with it | nothing, unless a rolled-back event must still resume a run: publish it in `outsideTransaction(fn)` |
| the `drift` step's `rollingSince` rail is off until set | optional: set `rollingSince` in `x.verify.json` to your newest applied migration id. `x doctor` reminds you |
| any other `HeadTag` attribute drops as `attributePair` does: `on*`, `srcdoc`, a non-http(s) `href` or `src` on `base` or `script` | nothing to migrate: these never belonged in a document |
| `disk.delete` still leaves a variant's bytes, now unreadable once its source is gone | an erasure of one object also calls `deleteVariants({ disk, key })` |
| a websocket upgrade from an unlisted origin is refused whatever `sec-fetch-site` it carries | add a sibling host to `allowedOrigins` |
| the page's live socket is dialled with `&refused=frame` after `?build=` | a test that pins the whole address expects it too; nothing else reads it. A 33.1.x server ignores it |
| stored `isr` entries re-render once, for the new key | nothing |
| an `isr` route's `isr.query.undeclared` log line is gone | remove an alert keyed on it |
| a public text answer of 1 KiB to 256 KiB with a declared length leaves as gzip with a weak `etag`; a signed-in one only when `immutable` | a handler that must not be coded sets `no-transform` |
| `html`, `textResponse` and `jsonResponse` set `content-length` | a handler that rewrites such a body drops the header |
| a mount declaring `rateLimit` lifts the token's per-route cap of 120 a minute, and a mount's 422s and pipeline 403s spend the allowance | check the mount's number is the ceiling you meant |
| `Link: rel="successor-version"` on a mount names the mounted path, or is absent when this token cannot follow it | nothing |
| `rpc` or `queryClient` pointed at a mount's prefix never reached it | call a mount from its own OpenAPI document |
| `DEFAULT_CORS` allows and exposes more headers | an app with its own `allowHeaders` or `exposeHeaders` adds the new names itself |
| `RemoteActionError.meta` and a `problemError`'s `meta` gain `requestId` | a `toEqual` on a whole `meta` gains the key |
| a rendered `fix:` prints `bunx x` where the app's own bin exists | an agent parsing the string for `x ` adjusts |
| a positional `x deploy <word>` is refused | `x deploy --image <ref>`, or `x deploy verify` |
| `x deploy verify` with no `DATABASE_URL` passes with `graded: false` and reads no queue | give the step the database credentials to grade the workers |
| `x new`'s `docker/Dockerfile.dockerignore` drops `**/*.test.ts`, `**/*.test.tsx` and `docs` | optional: append the three lines to your own; `!docs/<path>` re-includes a served file |
| `x jobs show` / `inspectJob(driver, id).input` is `'[redacted]'` for a job name this process has not registered with `job()` | to read such a payload, register the job again (a stub `job({ name, input: t.json(), … })`) in the process that inspects it |
| a field marked `.sensitive()` (last in the chain) is masked in the audit record and `x jobs show`; one reachable from an action `output` or a query `rows` fails boot with `X_SCHEMA_SENSITIVE_OUTPUT` | optional: mark what must never be written down. An app's own `logger.info('x', input)` is not covered: keep `redactKeys` or a `Secret` there |
| every builtin schema refusal carries `rule` (`SCHEMA_RULES`) and `params`, on the wire and on `FormIssue` | key a form's `messageFor` on `issue.rule`, not the English `issue.message`; keep a fallback, since a third-party schema library sends no `rule` |
| app codes declare with `defineError({ code, title, status \| offSocket, cause, fix })` from `@ultimat3/core`, which registers the status in the same call | optional: replace `class X extends UltimateError` with `defineError`; `X.is(error)` replaces `instanceof`, and a base class becomes a code prefix. `x g guard error-declared` adds the guard that keeps it so; `x g guard bare-error --force` refreshes the bare-error guard's fix. An app code with no status still answers 500. From 31.4.1 the import is `@ultimat3/core/page` ([the `31.0.0` section's table](#not-breaking-but-you-will-see-it)) |
| the Sentry envelope carries `fingerprint: [errorFingerprint(report)]` | nothing: each existing issue reopens once under its new group. A reporter of your own groups the same way with `errorFingerprint(report)` |
| OTLP export retries 429, 502, 503, 504 and a transport failure, inside the exporter's `timeoutMs` (default 10 s) | lower `timeoutMs` if a shorter hold on the in-flight batch matters more than delivery. A collector that accepted a batch then answered 503 receives it twice; span ids dedupe it |
| `X_DEV_ALREADY_RUNNING`'s fix is `x stop --json` | a script that killed `x dev` by pid calls `x stop --json`, which returns once the next `x dev` can boot |
| the AI gateway skips a provider for 30 s once it fails five passes in a row | to keep re-spending every attempt on every call: `providerGateway({ …, breaker: 'off' })`; your own per provider: `breaker: (provider) => breaker({ … })` |
| after the replica breaker's cooldown, one read probes the replica and the rest take the primary until it answers | nothing |
| `x doctor` lists `raw-fetch` as a shipped guard your app lacks | `bunx x g guard raw-fetch`, then give each server `fetch(` a `signal`, or call `outbound()` from `@ultimat3/core/outbound` |
| `DeadlineTimer` and `platformDeadlineTimer` left `@ultimat3/scraping`'s `clock.ts` (never on its barrel) | import them from `@ultimat3/core/outbound` |
| `breaker()`'s `admit()` returns a ticket (or `undefined`) that `succeeded`, `failed` and `released` take; `defaultBreakerClassify` is not exported | pass the ticket back; write your own `classify` |
| `registerErrorStatus`'s table is core's: the writers are on the internal subpath `@ultimat3/core/internal/error-status`, never a barrel | nothing: call `registerErrorStatus` from `@ultimat3/http`, or declare an app code with `defineError` |
| `x new` writes `.mcp.json` and mounts a refusing `POST /mcp` | optional: copy `.mcp.json` (`{ "mcpServers": { "<app>": { "command": "bunx", "args": ["@ultimat3/cli", "mcp", "serve", "--transport", "stdio"] } } }`) and `apps/web/mcp.ts` (`defineAppMcp({ include: 'exposed', resolveToken: apiKeyResolver(() => appAuth().adapter) })`) from a fresh `bunx create-ultimate`, or set `ai: { mcp: { expose: false } }` to silence `X_MCP_APP_UNMOUNTED`. Spell commands `bunx x …` in `AGENTS.md`, `CLAUDE.md` and `.claude/` |
| `x docs` reads the wiki and every installed `@ultimat3/*` package; its hits move | nothing: the `--json` shape is unchanged |
| an app test file through `@ultimat3/testing/preload` starts on the installed frozen instant: the clock is reset at every file boundary | a file that relied on an EARLIER file's `advanceClock` calls `setFrozenClock()` itself |
| `@ultimat3/core/render-nodes` ships the node-tree walker for tests | optional: a test that copied a walker (a `Symbol.for('ultimate.render.jsx')` check over `type`/`props`) imports `renderNodes`, `nodesOf`, `byTag`, `byComponent`, `withAttr`, `one`, `attachRef` and `fire` from it; `examples/dummy/apps/web/app/settings/page.test.ts` is the worked example |
| `x new` writes `AGENTS.md` as a symlink to `CLAUDE.md`; `x upgrade` links an `AGENTS.md` byte-identical to `CLAUDE.md` and reports a different one as `data.agentsMd: "differs"` | optional: merge what only `AGENTS.md` says into `CLAUDE.md`, then `ln -sf CLAUDE.md AGENTS.md`. The `manifest` step then holds `CLAUDE.md` to the 12 kB `AGENTS.md` budget: raise `agentsMdMaxBytes` in `x.verify.json` if it needs more. A Windows clone without `core.symlinks` checks the link out as a file reading `CLAUDE.md` |
| `x env init --production` writes `.env.production`; `x deploy --method compose` refuses without one | add `.env.production` to `.gitignore` if yours does not list it (`x env init` does this itself) |
| `x dev` and the `statements` fixture report a loop of `await job.enqueue(input)` as `X_N_PLUS_ONE_WRITE`, naming `handle.enqueueMany` | replace the loop with `await job.enqueueMany(inputs)`: one round trip per 1,000 inputs |
| a duplicate job enqueue with a different payload, or one still in flight, never threw `X_IDEMPOTENCY_CONFLICT`, whatever the wiki said: it answers `{ deduped: true, id }` of the live row, and the first payload wins | a `catch` for `X_IDEMPOTENCY_CONFLICT` around `<job>.enqueue()` never runs: read `result.deduped`. A job re-enqueuing itself from its own body arms nothing, because its own `running` row holds the key: re-arm from outside the run, for example a `task` on a cron |
| `webhookReceiver()` from `@ultimat3/jobs` is the one supported door for an inbound webhook; a pinned action (`http: { path }`) or a hand-mounted `runtime.ts` route keeps working | optional: replace it with `webhookReceiver({ name, path, tenant, verify, handle })`. In `verify(inbound)` run the signature check (`verifyBodyHmac(...)`, answering `{ text }`, or `verifyWebhookSignature(inbound.request(), { secret })`) and return `{ eventId, payload }` read **from the verified data**, never an unsigned header; move the work into `handle`. List it in `defineApi({ jobs })`, delete the `runtime.ts` line, and point the vendor at the new path, which must not sit under `/api` or `/_x` (`X_WEBHOOK_RECEIVER_INVALID`). A `verify` that parses the body catches the parser's error and throws its own code: Bun's `JSON.parse` message quotes the token it stopped at. Past the queue's live window `handle` runs at least once per `eventId`; the stored payload stays in `x_jobs` until `jobs.doneRetentionMs` / `jobs.deadRetentionMs` |
| `importRows()` from `@ultimat3/jobs` reads a CSV or ndjson object page by page into the app's `handle` | optional: replace a hand-rolled import with `importRows({ name, input, tenant, source: () => disk('…'), key, format, columns, schema, handle, errors: { sink, prefix } })`, writing with `upsertAll` in `handle`, since a page can be handled more than once. A cell `exportRows()` prefixed with `'` comes back with the `'` |
| browser reporting, `clientErrors` in `app.config.ts`, is off by default | optional: `clientErrors: { enabled: true }` mounts `/x-client-errors.js` and `POST /_client-errors` and reports each `app/` document's uncaught failures as `X_CLIENT_ERROR`. Signed-in members only, 30 reports a minute each; `anonymous: true` opens it to visitors with no session, limited per address |
| `assets: { retain: { disk, builds } }` keeps earlier builds' hashed files reachable across a deploy; off unless declared | optional: name a disk every web pod can read (an S3-compatible bucket, or a volume shared on one box) and size the window, `assets: { retain: { disk: 'deploys', builds: 3 } }`. Each app and environment gets its own prefix (`x-build-assets/<config.name>/<environment>/`). A `disk` the app did not declare refuses the web boot with `X_CONFIG_INVALID`; a file over the disk's `maxPutBytes` is skipped and named in one `assets.retain_skipped` line |
| `/admin/audit` refuses a parameter it does not read with a 400 (`X_ADMIN_FILTER_INVALID`), not the unfiltered trail | drop the parameter. An app that overrode `admin.audit.empty` for the row's history card moves that text to `admin.audit.empty-row`; `admin.audit.empty` is the trail's "nothing matches". An app's own `AuditLog` honours `outcome`, `since` and `until` in `entries()` with `auditWindow(subject, query)` and `auditEntryMatches(entry, query)`, or the screen drops the entries that do not match and pages draw short |
| `x ci` gains `tested`; `--branch`, `--run`, `--tail`, `--full` and `--event` belong to `runs` | nothing: `x ci` with no subcommand is `x ci runs`, as before |
| `X_DB_LOCK_TIMEOUT`'s `fix:` reads `x db diagnostics --json \| jq '.data.blockers.rows[] \| {pid, blockedBy, blockerState}'` | a script that matched the old `psql "$DATABASE_URL" -c "select pid, state, query from pg_stat_activity …"` text matches on the code instead. `--limit` on `x db` is accepted by `diagnostics` as well as `backfill` |
| `x new` writes `storeMode(env) === 'memory' ? testDriver() : postgresDriver()` in `packages/db/src/client.ts` | optional, one line: `import { type Driver, database, postgresDriver, testDriver } from '@ultimat3/entity'`, then change the memory arm of `selectDriver` to `testDriver()`. Without it nothing changes; with it a test file that runs the [Testing](Testing#database-state-and-what-a-run-leaves-behind) recipe reads and writes its migrated database through `db`, and a file that installs no client behaves as before. A web workspace that runs the recipe lists `@ultimat3/db` (and `@ultimat3/cli`) among its dependencies |
| hand-rolled polling in an island (`setInterval(…)` beside a `visibilitychange` listener) | optional: `visibleInterval(run, ms)` from `@ultimat3/core/page`, or `useQuery(ref, input, { poll: pollEvery(ms) })` for a read; `x g guard raw-interval` adds the guard that refuses the bare call. A channel event that re-renders the page is `scheduleRefresh()` from `@ultimat3/render/client`, not `refresh()` |
| `errors:` on `action()`, `mutator()` and `query()` is optional | an operation that does not declare it keeps its behaviour and its OpenAPI bytes. To close a contract, list each 4xx code the handler throws, importing the `defineError` class and listing its `.code` (the import registers the status before `action()` checks the list): `errors: [PostNotFound.code, 'X_FORBIDDEN']`. Then `x verify --only contract`: a 4xx the list does not name is `X_ERROR_UNDECLARED`, whose `fix:` names the code to add |
| `http.path` takes `:param` templates, and `http.method` is new | nothing for an app that pins no parameterised path: every static route, its OpenAPI bytes and its manifest fact are unchanged. To serve a resource-shaped URL pin it on the primitive and write no route file: `http: { path: '/orders/:id/refund', method: 'POST' }`, each `:param` a required `t.string` key of `input:`. Call it with `action.client()` or `read.client()`; `derivePath('refundOrder')` throws, so use `actionHttpPath('refundOrder', { id })` |
| a body or search string naming a `:param`'s key | it carries the URL's value or leaves the key out; a different value is 400 `X_HTTP_PATH_INPUT_CONFLICT` |
| every action pinned before 30.0.0 gains `http: { path, method: 'POST' }` in `x.manifest.json` | `additive` in `contract-diff`, not breaking: regenerate with `x manifest` |
| an app with no `persist: true` entity: a `useQuery` / `useRecord` island is no longer held | nothing: it paints earlier |

## 28.x → 29.0.0, entry by entry

**Two entries** — `CHANGELOG.md`'s 29.0.0 breaking entries in their order, grouped by
package, lowest tier first. No legacy path, no codemod, no shim. **Entry 1 is the whole upgrade for
almost every app**: Bun 1.4.4 everywhere your app runs — laptop, CI, image. A later slice appends
its rows below the last one and never renumbers; each row's `CHANGELOG.md` line names it as `(#N)`
after the dash.

Why 1.4.4 is a floor: the floor names the one patch the release was tested on, and every pin site
moves with CI's (`scripts/bun-pin.test.ts`). Nothing in the framework needed 1.4.4 to compile; the
edits are your app's pins — plus two things 1.4.4 itself moves, which step 3 and 4 cover.

### The upgrade, top to bottom

| # | Do | What you see until you do | Entries |
|---|---|---|---|
| 1 | install Bun 1.4.4 (`bun upgrade`, or `curl -fsSL https://bun.sh/install \| bash -s bun-v1.4.4`) and pin it where your app pins Bun: `.bun-version`, `packageManager`, `engines.bun` (`>=1.4.4`), CI's `setup-bun` `bun-version`, every `oven/bun:` base image (`1.4.4-alpine` / `1.4.4-slim`, by digest) | `X_BUN_VERSION` from `x` and `x doctor` on 1.4.0–1.4.3 | 1 |
| 2 | pin every `@ultimat3/*` to the one new version, `bun install` | nothing yet — a mixed install is untested | — |
| 3 | an app that reaches `@ultimat3/*` through `file:` folder dependencies or overrides (a local checkout of the framework) under `linker = "hoisted"`: drop the forced linker and install with Bun's default isolated one. Under the hoisted linker 1.4.4 copies a `file:` folder per dependent instead of symlinking it, so each `@ultimat3/*` package carries its own `@ultimat3/core` and a primitive registers into the wrong one | `X_REGISTRAR_MISSING` from `x` at boot, `bun run setup`, `x db gen` | — |
| 4 | `x verify` — if `unit` reports `X_COVERAGE_BELOW_FLOOR` on functions with no test or source changed, 1.4.4's `--coverage` counts fewer functions and keeps the uncovered ones: re-measure and set `x.verify.json`'s `coverage.funcs` to the new figure, the reason in its `why` | green, or a finding whose `fix:` is the edit | — |
| 5 | **before the deploy,** read every worker Deployment that sets `WORKER_QUEUES`: each entry must be in `jobs.queues` or be a registered job's queue (`x jobs list --json`). Write patterns out (`banks-*` is a literal name, never expanded); add a queue only `enqueue({ queue })` reaches to `jobs.queues` | `X_WORKER_QUEUE_UNKNOWN` at the worker's boot, the new pods crashing and the roll stalled on the old ones | 2 |

### Entry by entry

Every package (1). Tier 5 — `@ultimat3/cli` (2).

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `engines.bun` `>=1.4.4`, `REQUIRED_BUN`, the scaffold's images | you run any Bun below 1.4.4 anywhere: `x` and `x doctor` refuse it with `X_BUN_VERSION`. Step 1 |
| 2 | `WORKER_QUEUES` | a worker Deployment names a queue that is neither in `jobs.queues` nor a registered job's queue — a typo, a pattern (`banks-*`, `*`), or a queue only `enqueue({ queue })` reaches. It booted and claimed nothing there; it now refuses with `X_WORKER_QUEUE_UNKNOWN`, whose `fix:` is the `WORKER_QUEUES=` line to set. Step 5 |

## 27.x → 28.0.0, entry by entry

**Two entries** — `CHANGELOG.md`'s 28.0.0 breaking entries in their order, grouped by
package, lowest tier first. No legacy path, no codemod, no shim. **Entry 1 is the whole upgrade for
almost every app**: Bun 1.4.3 everywhere your app runs — laptop, CI, image. A later slice appends
its rows below the last one and never renumbers; each row's `CHANGELOG.md` line names it as `(#N)`
after the dash.

Why 1.4.3 is a floor: it changed what Bun's own transform makes of a `.tsx`. Under the scaffold's
`jsx: "preserve"` + `jsxImportSource: "solid-js"`, 1.4.2 compiled `<div/>` to
`React.createElement` and 1.4.3 to `import { jsxDEV } from "solid-js/jsx-dev-runtime"`, which
solid-js does not export — a link-time `SyntaxError: Export named 'jsxDEV' not found` in any file
that imports a component, before a line of it runs (issue #883). Every framework path installs its
own transform first; a path your app built itself must too (step 4).

### The upgrade, top to bottom

| # | Do | What you see until you do | Entries |
|---|---|---|---|
| 1 | install Bun 1.4.3 (`bun upgrade`, or `curl -fsSL https://bun.sh/install \| bash -s bun-v1.4.3`) and pin it where your app pins Bun: `.bun-version`, `packageManager`, `engines.bun` (`>=1.4.3`), CI's `setup-bun` `bun-version`, every `oven/bun:` base image (`1.4.3-alpine` / `1.4.3-slim`, by digest) | `X_BUN_VERSION` from `x` and `x doctor` on 1.4.0–1.4.2 | 1 |
| 2 | pin every `@ultimat3/*` to the one new version, `bun install` | nothing yet — a mixed install is untested | — |
| 3 | delete a hand-written test preload whose only job was `import '@ultimat3/render'` / `'@ultimat3/render/server'` — `@ultimat3/testing/preload` now installs the render loader in every test process, an app root or a package below it | nothing — it is redundant, and harmless while it stays | — |
| 4 | `grep -rnE "Bun\.build\(\|bun build" apps packages scripts` — a bundle YOUR app builds that reaches a `.tsx` (a server `--compile`, a byte measurement) adds `plugins: [serverTsxBuildPlugin]` from `@ultimat3/render/server` (server code) or builds it as an island (`x build`); the CLI's `bun build` takes no plugin, so use `Bun.build` | `No matching export in "…/solid-js/dist/solid.js" for import "jsxDEV"` | 1 |
| 5 | `x verify` | green, or a finding whose `fix:` is the edit | — |

### Entry by entry

Every package (1). Tier 4 — `@ultimat3/ui` (2).

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `engines.bun` `>=1.4.3`, `REQUIRED_BUN`, the scaffold's images | you run any Bun below 1.4.3 anywhere: `x` and `x doctor` refuse it with `X_BUN_VERSION`. Steps 1 and 4 |
| 2 | `@ultimat3/ui/jsx-probe`, `probe`, `unprobe` | you imported them. They set a `globalThis.React` nothing reads from Bun 1.4.3 on; delete the import and the `beforeAll(probe)` / `afterAll(unprobe)` calls |

## 26.x → 27.0.0, entry by entry

**Two entries** — `CHANGELOG.md`'s 27.0.0 breaking entries in their order, grouped by
package, lowest tier first. No legacy path, no codemod, no shim. **Entry 2 can 404 a read your app
relies on**: find every un-scoped key a page links before the deploy (upgrade step 2). A later
slice appends its rows below the last one and never renumbers; each row's `CHANGELOG.md` line names
it as `(#N)` after the dash.

### The upgrade, top to bottom

| # | Do | What you see until you do | Entries |
|---|---|---|---|
| 1 | pin every `@ultimat3/*` to the one new version, `bun install` | nothing yet — a mixed install is untested | — |
| 2 | **before the deploy:** `find apps -type f -exec grep -nE '/_storage/\|/media/\|signedUrl\(' {} +` — for each key that is NOT built with `scopedKey(orgId, …)` (no `org/<id>/` prefix) and that readers must still fetch, add its prefix to `defineStorage({ shared: { <disk>: ['<prefix>/'] } })`; leave everything else unshared | `404 X_STORAGE_KEY_UNSHARED` on that link | 2 |
| 3 | `bun run typecheck` — a hand-written `AsyncContext` or `Storage` object | TS2741 naming `exit` or `isShared` | 1, 2 |
| 4 | `x verify` | green, or a finding whose `fix:` is the edit | — |

### Entry by entry

Tier 0 — `@ultimat3/core` (1). Tier 1 — `@ultimat3/storage`, with `@ultimat3/cli`'s routes (2).

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `AsyncContext.exit(fn)` | you implement `AsyncContext` yourself rather than calling `asyncContext()`: TS2741. Add `exit: (fn) => fn()` for a context with no store, or your store's own `exit` |
| 2 | `GET /_storage/:disk/*key`, `GET /media/*key`, `StorageConfig.shared`, `Storage.isShared` | a page, island or client reads a key outside `org/<id>/` through either route — a brand asset on a disk, a shared upload. 26.x served it to every holder of `storage:read`; 27.0.0 answers `404 X_STORAGE_KEY_UNSHARED` unless `defineStorage({ disks, shared: { uploads: ['brand/'] } })` lists its prefix for that disk (whole segments ending in `/`, never `org/`, never the whole disk — `X_CONFIG_INVALID` at boot otherwise). Or move a truly public file to `apps/web/site/assets/` and name it with `asset()`. A hand-built `Storage` adds `isShared(disk, key)` (TS2741). Tenant-scoped reads are unchanged |

## 25.x → 26.0.0, entry by entry

**Six entries** — `CHANGELOG.md`'s 26.0.0 breaking entries in their order, grouped by
package, lowest tier first. No legacy path, no codemod, no shim. **Entry 1 can refuse sign-ins** on
a host whose egress cannot reach the provider's `jwks_uri` — check it before the deploy (upgrade
step 2). A later slice appends its rows below the last one and never renumbers; each row's
`CHANGELOG.md` line names it as `(#N)` after the dash.

### The upgrade, top to bottom

| # | Do | What you see until you do | Entries |
|---|---|---|---|
| 1 | pin every `@ultimat3/*` to the one new version, `bun install` | nothing yet — a mixed install is untested | — |
| 2 | **before the deploy, an app with an OIDC sign-in:** from a production pod, `curl -sS -m 5 https://www.googleapis.com/oauth2/v3/certs` (or the `jwks_uri` of each provider you registered); where it cannot be reached, return `'token-endpoint-tls'` for that provider only from `oauthLogin(auth, { idTokenKeys })` (entry 1 shows the function) | `X_OAUTH_EXCHANGE_FAILED` (stage `jwks`) on every sign-in through that provider | 1 |
| 3 | `bun test` — a test that feeds `exchangeOAuthCode`, `completeOAuthLogin` or `oauthLogin` an unsigned id token: sign it and serve the key set at the provider's `jwksUri` from the injected `fetch`, or pass `keys` / `idTokenKeys: 'token-endpoint-tls'` | `X_OAUTH_TOKEN_INVALID` where the test signed in; an extra key-set URL in a recorded endpoint list | 1 |
| 4 | `bun run typecheck` for the removed exports: `APPLE_PROVIDER`, `ServerHandle.describe()`, `AgentRecovery`, `Recovery`, `ROUTE_FILENAME.api` | TS2305 / TS2339 at each site | 2, 3, 5 |
| 5 | `find apps -path '*/api/*' \( -name route.ts -o -name page.tsx \)` — move each into an action, or a plain route in `runtime.routes` | `X_ROUTE_FILE_INVALID` at boot | 4 |
| 6 | `grep -rnE "x (jobs (ls\|rm)\|(actions\|queries\|entities) describe\|db branch (ls\|drop))\b" .github scripts bin package.json docs` and swap each for `list`, `delete`, `show` | `X_CLI_UNKNOWN_COMMAND` naming the new verb | 6 |
| 7 | `x verify` | green, or a finding whose `fix:` is the edit | — |

### Entry by entry

Tier 2 — `@ultimat3/auth` (1–2), `@ultimat3/http` (3). Tier 4 — `@ultimat3/render` (4),
`@ultimat3/scraping` (5). Tier 5 — `@ultimat3/cli` (6).

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `exchangeOAuthCode`, `completeOAuthLogin`, `oauthLogin` — the id token's signature | your egress cannot reach a provider's `jwks_uri`, or a test hands the exchange an unsigned id token. 25.x accepted any id token read off the token endpoint over TLS; 26.0.0 checks its signature against the provider's published key set whenever the provider has a `jwksUri` (`providerJwks`, cached per provider). `X_OAUTH_TOKEN_INVALID` for a bad signature, `X_OAUTH_EXCHANGE_FAILED` (stage `jwks`) for an unreachable key set. Opt one provider out with `oauthLogin(auth, { idTokenKeys: (provider) => provider === 'bigco-sso' ? 'token-endpoint-tls' : undefined })` — `undefined` keeps the default; `providerJwks(providerFor(id))` there throws for GitHub, which publishes no `jwks_uri`; `completeOAuthLogin(auth, { idTokenKeys })` and `exchangeOAuthCode(…, { keys })` take the value directly |
| 2 | `APPLE_PROVIDER`, `BUILTIN_OAUTH_PROVIDERS`, `BUILTIN_OAUTH_PROVIDER_IDS` | you import `APPLE_PROVIDER` (TS2305) or list `'apple'` in `defineAuth({ providers })` (an unknown provider). Apple answers a `form_post` and the callback is a GET, so it never completed a login. Delete it, or `registerOAuthProvider` your own |
| 3 | `ServerHandle.describe()` | you call it. TS2339; read `x routes --json`, or call `describeRoutes(table)` from `@ultimat3/http` |
| 4 | `api/**/route.ts`, `ROUTE_FILENAME`, `RouteEntry.surface` | a route file lives under `api/`: `X_ROUTE_FILE_INVALID` (was `X_ROUTE_MODE_INVALID`). Make it an action, or a plain route in `runtime.routes`. `ROUTE_FILENAME` is `Record<RouteSurface, string>`; type a surface with the new `RouteSurface` export of `@ultimat3/render` |
| 5 | `recover: 'agent'`, `AgentRecovery`, `Recovery` | a scrape passes `'agent'` (refused at `scrape()`; 25.x threw `X_NOT_IMPLEMENTED` on the first moved selector) or imports a removed type. Write a `RecoveryHook` function and call your own `llm()` from it; `import type { Recovery }` becomes `RecoveryHook`. `@ultimat3/scraping` is tier 4 now — nothing to edit in an app |
| 6 | `x jobs ls`, `x jobs rm`, `x actions\|queries\|entities describe`, `x db branch ls`, `x db branch drop` | a script runs an old verb: `X_CLI_UNKNOWN_COMMAND` with the new one in its fix. `list`, `delete`, `show`, `list`, `delete`; a bare `x jobs` still lists, and `--json` is unchanged |

## 24.x → 25.0.0, entry by entry

**Forty entries** — `CHANGELOG.md`'s `25.0.0` breaking entries in their order: Bun
first, then grouped by package, lowest tier first. No legacy path, no codemod, no compatibility
shim — every break is a build error or an `X_*` error naming the rewrite. Most of the major is
deletion: a second spelling, a second projection or a second page shape removed, and the keys and
re-exports a deprecation promised to remove. **Entries 2 and 8 refuse the boot** of an app that
still writes a deleted or an undeclared key. **Entry 12 is silent:** a per-action bucket in `configureHttp` stops
limiting anything, so move it before the deploy — upgrade step 9. **Entries 22–24 refuse every AI
call** until the app registers its own models and names one — upgrade step 8. Entries 31–40 landed
after the cut, so they sit below 30 rather than with their packages. **Entry 38 is silent:** a worker
Deployment that set `WORKER_QUEUES` stops claiming every queue it does not list — upgrade step 12. A later slice
appends its rows below the last one and never renumbers; each row's `CHANGELOG.md` line names it
as `(#N)` after the dash.

### The upgrade, top to bottom

| # | Do | What you see until you do | Entries |
|---|---|---|---|
| 1 | `bun upgrade` to 1.4.2 and move the app's own image to a 1.4.2 base | `X_BUN_VERSION` from `x` and `x doctor` | 1 |
| 2 | pin every `@ultimat3/*` to the one new version, `bun install` | nothing yet — a mixed install is untested | — |
| 3 | delete the removed keys from `app.config.ts` and each overlay — the seven of 25.0.0, the ten of earlier majors, and any key the refusal says is not one (fix the typo it suggests); declare the locales in `defineCatalogs` (`packages/i18n/src/index.ts`); move a non-`/mcp` `ai.mcp.path` to the first `defineAppMcp({ path })` in `apps/<app>/mcp.ts`; move `drainTimeoutMs` to `drain: { deadlineMs }` and delete `buildIdHeader` from `configureHttp` | TS2353 in a typed config; `X_CONFIG_INVALID` naming the key and its replacement, or the nearest real key, at the first import | 2, 8 |
| 4 | `bun run typecheck` for the renames and removed exports: factory spellings (every `create<Thing>` and `new` of a class now a type), every value a second package re-exported, the renamed value names, `checkEnvExample`, `fingerprint`, `nearestName`, `promptHash`, `entity`'s `Page`, `SQL_*`, `createNatsDriver` and `createRedisDriver` imports | TS2305 / TS2724 at each import; TS1485 / TS1362 at a class now exported as a type | 3, 5–7, 14, 15, 20, 28, 31, 32 |
| 5 | `bun run typecheck` for the MCP projection, the MCP block and the page shape: `.tool()` and `toolFromAction` → `toolFrom`, `QueryMcp` / `McpExposure` / `McpAnnotationHints` → core's `McpExposureDeclaration` family, `mcp.name` → the primitive's `name`, `endCursor` / `hasNextPage` → `nextCursor` / `hasMore`, a storage page's `objects` / `truncated` / `cursor` → `rows` / `hasMore` / `nextCursor` | TS2339 / TS2305 / TS2353 at each site | 7, 10, 11, 18 |
| 6 | `bun run typecheck` for the members a custom implementation owes: `AuditRecord.name` / `.primitive`, `IdempotencyStore.keepsRedaction` and `settle(…, redacted)`, `WebhookLedger.isDisabled`, `ChangeEvent.write`, `ChangeEvent.table` for `.entity`, `DigestAppend.appender`, a `StorageDriver.list()` that answers `Page<StorageListEntry>`; drop `counted` from every `ack`; widen a `Menu` trigger's `aria-controls`; read `listenerFor` instead of `listeners`; narrow a read of `config.jobs.concurrency` with `typeof … === 'number'`; pass an `OAuthGrantContext` where code calls a `ResolveOAuthGrants` | TS2741 / TS2554 / TS2322 / TS2339 / TS2353 at each site | 4, 7, 13, 16, 17, 21, 25, 26, 33, 34, 37, 40 |
| 7 | `bun run typecheck` for ai: pass `models` to each `anthropicProvider(…)`, replace `OPENAI_MODEL_IDS` with the app's ids | TS2554 / TS2305 at each site | 23 |
| 8 | **before the deploy, where the app calls a model:** `registerModel` every model it names (by convention in its own `models.ts`), and name one on each declaration or as `providerGateway({ defaultModel })`; a test registers its rows in `beforeEach` and passes `model` to `echoProvider()`'s requests | `X_AI_MODEL_UNKNOWN` before any provider call; `X_AI_MODEL_UNRESOLVED` at a call that names none | 22–24 |
| 9 | **before the deploy:** move each `rateLimit.buckets.<actionName>` from `configureHttp` to that action's `rateLimit: { limit, windowMs }` | `X_CONFIG_INVALID` at boot, naming the bucket and the action | 12 |
| 10 | `x env example` (an app exporting `envSchema`), `x manifest`, commit `.env.example`, `x.manifest.json` and `openapi.json` | `X_ENV_EXAMPLE_DRIFT` / `X_MANIFEST_STALE` from the `manifest` step | 11, 35 |
| 11 | `x verify --only boundaries,unit,contract,e2e` and fix what it fails: move an app wildcard off a `bearerMount` prefix, list every projected tool under a scope, give each offline scrape a `robots: { ignore }` reason, move a page's repo read into a query, pass an e2e's external `DATABASE_URL` / `S3_ENDPOINT` in `startE2eApp({ env })` | `X_ROUTE_CONFLICT`; `X_MCP_SCOPE_UNCOVERED` at boot; `X_SCRAPE_ROBOTS_DISALLOWED`; `X_BOUNDARY_ROUTE_TO_DB`; an e2e that read the external database's rows fails against the embedded one | 9, 19, 27, 30, 36 |
| 12 | read each script or CI job that runs `x shot --cdp-url` against a hosted browser, passes `--to` or `--dry-run` to `x jobs drain`, or reads `data.next` from `x jobs list --json`; **before the deploy,** read each worker Deployment that sets `WORKER_QUEUES` and list every queue it must serve; pass `concurrency: 5` to a hand-built `jobWorker` that must keep 5 slots | `X_CDP_CALL_FAILED` where a capture used to proceed; `X_CLI_BAD_FLAG`; `undefined` where a cursor was; `jobs.worker.queue-unserved` at a worker's boot and jobs left `ready` on the queues it no longer claims; 8 jobs at once where 5 ran | 7, 15, 29, 38, 39 |
| 13 | `x verify` | green, or a finding whose `fix:` is the edit | — |

### Entry by entry

Every package (1). Tier 0 — `@ultimat3/core` (2–5). Tier 1 and up — the factory spellings of
`db`, `cache`, `storage`, `auth`, `action`, `jobs`, `realtime`, `mail`, `notify`, `ai` and
`testing` (6). Tier 2 — `@ultimat3/entity` (7),
`@ultimat3/http` (8–9). Tier 3 — `@ultimat3/action` and `@ultimat3/query` (10–14),
`@ultimat3/jobs` (15–16), `@ultimat3/realtime` (17). Tier 4 — `@ultimat3/mcp` (18–19),
`@ultimat3/manifest` (20), `@ultimat3/notify` (21), `@ultimat3/ai` (22–24), `@ultimat3/ui` (25).
Tier 5 — `@ultimat3/testing` (26), `@ultimat3/scraping` (27), `@ultimat3/cli` (28–30). After
the cut — `@ultimat3/ai` (31), the value names of every package (32), `@ultimat3/jobs` (33).
Sweep 12c — `@ultimat3/core` (34), `@ultimat3/cli` (35), `@ultimat3/testing` (36); its review round —
`@ultimat3/auth` (37), `@ultimat3/cli` (38), `@ultimat3/jobs` (39), `@ultimat3/realtime` (40).

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `engines.bun`, `x`, `x doctor` | you run Bun 1.4.0 or 1.4.1. `X_BUN_VERSION`; `bun upgrade`, and a 1.4.2 base image in the app's own Dockerfile |
| 2 | `app.config.ts`: any key it does not declare, at any depth; keys removed: `locales`, `defaultLocale`, `defaultTimeZone`, `defaultCurrency`, `theme.tokens`, `jobs.driver`, `ai.mcp.path`, and from earlier majors `realtime.heartbeatMs`, `database.urlEnv`, `database.poolSize`, `database.schema`, `pwa.installPrompt`, `auth.afterSignInPath`, `ai.modelEnv`, `cache.driver`, `cache.urlEnv`, `realtime.tier` | a layer writes one. `X_CONFIG_INVALID` naming the path and either its replacement or, for a key that never existed, the nearest real one (`did you mean drain?`); TS2353 in a typed config; TS2339 where code reads `config.locales`. The locales and their default are `defineCatalogs({ default, locales })` in `packages/i18n/src/index.ts`; the zone is passed per call, the currency per `Money`; the theme is `defineTheme` in `apps/web/shared/theme.ts`; the driver is `setJobDriver(postgresJobDriver({ executor }))`. Delete `ai.mcp.path`: every MCP endpoint, #0 included, mounts at its own `defineAppMcp({ path })` (default `/mcp`) — if yours was not `/mcp`, pass it as `path` to the first `defineAppMcp` in `apps/<app>/mcp.ts`. `McpConfig` is `{ expose }`. Of the ten older keys only `cache.driver` was read (→ `cache: { tiers: [...] }`); the rest were read by nothing — delete the line, and the `fix:` names what does the job (`REMOVED_CONFIG_KEYS`, `packages/core/src/config-removed.ts`) |
| 3 | `assertEnvExample`, `EnvExampleDriftError`, `resolveSpeculation` | you import one. `checkEnvExample(…)` returns findings instead of throwing — or let `x verify --only manifest` run it; speculation is `defineConfig({ navigation: { speculation } })` |
| 4 | `AuditRecord`, `normalizeAuditRecord`, `NormalizedAuditRecord` | a sink or test reads `record.action` or builds a record without `name` and `primitive`. TS2339 / TS2741. Read and write `name` and `primitive`; no DDL changed |
| 5 | `Deprecation`, `DeprecationField`, `DeprecationRender`, `recordDeprecatedCall`, `renderDeprecation`; the values `createClientFlight` (now `clientFlight`), `DEFAULT_CLIENT_RETRY`, `isSuperseded`, `isTransientFailure`, `getAuditSink`, `setAuditSink`, `resetAuditSink`; every other value a second package re-exported — the Entry 5 table below, including `formatIssues` (`mcp`), `MAX_MONEY_SCALE` (`money`), `ULTIMATE_ERROR_BRAND` (`core`), `JOB_STATES` and `TEST_TYPES` (`cli`) | you import one from a package that is not its home. TS2305; change the module specifier per the table — `@ultimat3/core` unless the row names another, and under core's own name where the row gives one. `action` and `query` re-export types only; scraping's `throwIfAborted(signal)` is `signal.throwIfAborted()` |
| 6 | every `createMemory*`, `createPg*`, `pgSchedulerState`, `createPostgresClient`; a `Memory*` / `InMemory*` / `Pg*` / `BuiltinAdapter` class `new`-ed as a value; every `create<Vendor>Driver`; storage's `memoryDriver`; every other `create<Thing>` factory; ai's `new AnthropicProvider` / `EchoProvider` / `HashEmbedder` / `RemoteEmbedder` / `BudgetLedger`, mcp's `new McpServer`, query's `new Builder` | you call one. TS2305 / TS2724; TS1485 / TS1362 where the class is now a type only. Rename per the table below. Arguments are unchanged; a type a factory takes or builds is renamed to the factory's spelling (TS2724 at the old name — the type-renames table below), so `import type { BuiltinAdapter }` is `PostgresAuthAdapter` and `MemoryAdapter` is `MemoryAuthAdapter`. A budget ledger is the gateway's (`gateway.callLedger(keys)`, `gateway.scope(…)`); a query builder is `from(…)`'s. `createBranch`, `createSession` and `createApp` keep their names: they are verbs |
| 7 | `Page` from `@ultimat3/entity` | you annotate a `findMany` or `.page()` result with it. Import `Page` from `@ultimat3/core` (or `@ultimat3/query`): `findMany` answers it, so the page now carries `hasMore` too. A hand-written `Repo` builds its page with core's `pageOf(rows, nextCursor)` (TS2741 / TS2322 at a `{ rows, nextCursor }` literal). **And** `ListPage` from `@ultimat3/storage`: `list()` answers `Page<StorageListEntry>` — read `rows` / `hasMore` / `nextCursor` for `objects` / `truncated` / `cursor` (`null` on the last page), pass `cursor: page.nextCursor`; a custom driver returns `pageOf(entries, nextCursor)`. **And** a script reading `x jobs list --json`: `data.next` is `data.nextCursor`, beside `data.hasMore` |
| 8 | `configureHttp({ drainTimeoutMs })`, `defineHttpConfig({ drainTimeoutMs })`; the same two with `buildIdHeader` | you pass one. `X_CONFIG_INVALID`, refused by key so a spread is caught too. `drainTimeoutMs`: declare `drain: { deadlineMs }` in `app.config.ts` — every role, web included, drains on it. `buildIdHeader`: delete it; the header is core's `BUILD_ID_HEADER` (`x-ultimate-build`), the only one any client sends |
| 9 | `bearerMount` | the app declares a wildcard at the mount's own `<prefix>/*rest`. `X_ROUTE_CONFLICT` at registration; the mount answers every method under its prefix |
| 10 | `.tool()`, `toMcpTool(s)`, `toQueryTool(s)`, `isExposed`, `toolFromAction`, `toolFromQuery`, `McpToolDescriptor`, `McpInvokeOptions`, `QueryTool*` | you project or call a tool by hand. `toolFrom(x)` for an action or a query (`toolFromAction` renamed, no alias), `toolListEntry(tool)` for the `tools/list` entry, `invoke(x, input, { ctx, surface: 'mcp' })` to call, `(await sourceFor(q, input, { surface: 'mcp' })).execute()` to read, `isMcpExposed(x.mcp)` from `@ultimat3/core` |
| 11 | query `Page`, the `?_first=` envelope, `openapi.json` | a client reads `endCursor` or `hasNextPage`. Read `nextCursor` and `hasMore`; pass `nextCursor` as `after` (`_after=` on the wire). Run `x manifest`. **And** a client keeps the LAST page's cursor — to poll for rows appended after it, or because it reads `nextCursor` without `hasMore`: the last page's `nextCursor` is now `null` (it is `null` exactly when `hasMore` is false, on every surface), so a `while (page.nextCursor)` loop no longer fetches an empty page past the end. To tail a listing, keep the cursor of the last page that had one, or re-read the first page |
| 12 | `http.rateLimit.buckets.<actionName>` | you limited an action through a named bucket. It is refused at boot with `X_CONFIG_INVALID` (a bucket keyed by a mounted action's or query's name): delete it from `configureHttp` and declare `rateLimit: { limit, windowMs }` on the action |
| 13 | `IdempotencyStore` | you wrote your own. Declare `keepsRedaction: true`, keep `settle`'s 4th argument `redacted` and return it as `IdempotencyRecord.redacted` |
| 14 | `SQL_*` exports of `action`, `jobs`, `notify`, `admin` | you import a statement other than a table DDL (`SQL_AUDIT_TABLE`, `SQL_IDEMPOTENCY_TABLE`, `SQL_JOBS_TABLE`, `SQL_NOTIFY_*_TABLE`, `SQL_ADMIN_AUDIT_TABLE`) — `SQL_CLAIM`, `SQL_OUTBOX_RELEASE` and `SQL_NOTIFY_INBOX_MARK_READ` included. Call the store that runs it, or copy the text into the app |
| 15 | `createNatsDriver`, `NatsDriverOptions`, `createRedisDriver`, `RedisDriverOptions`; the `--to` and `--dry-run` flags of `x jobs drain` | you import one — every method threw `X_NOT_IMPLEMENTED`. Postgres is the durable driver: `postgresJobDriver({ executor })`. Or a script passes either flag: `X_CLI_BAD_FLAG`; `x jobs drain` is still planned (`X_NOT_IMPLEMENTED`), so delete the call |
| 16 | `WebhookLedger` | you wrote your own. Add `isDisabled(endpointId): Promise<boolean>` |
| 17 | `ChangeEvent` | a custom change feed builds one. Pass `write: null` where it has no write name |
| 18 | `McpExposure` and its `name`; `QueryMcp`, `QueryMcpAnnotations`, `QueryListParams`, `QueryListFilterOp` (`query`); `McpAnnotationHints` (`action`) | a hand-built primitive handed to `toolFrom` sets `mcp: { name }` — rename the primitive instead. Or you name one of the types: import `McpExposureDeclaration`, `McpAnnotationHints`, `McpListParams`, `McpListFilterOp` from `@ultimat3/core`. An action's block is `ActionMcp`, `Omit<McpExposureDeclaration, 'listParams'>` |
| 19 | `defineAppMcp({ scopes })` | the map leaves a projected tool out — `include: 'exposed'` and hand-written tools such as `whoami` included. `X_MCP_SCOPE_UNCOVERED` at boot; list each tool under a scope |
| 20 | `contentHash` from `@ultimat3/manifest` | you import it. `fingerprint(body)` from `@ultimat3/core`, the same 16 hex characters |
| 21 | `DigestAppend`, `DigestStore` | you wrote a store. Key its replay on the required `appender` |
| 22 | `DEFAULT_MODEL`, a call with no model | a declaration, its prompt and the gateway all leave the model out. `X_AI_MODEL_UNRESOLVED` naming the three places; `echoProvider()` needs `model` too, and so does a request to a provider called directly (`anthropicProvider`, `openAiProvider`), which runs `request.model` and nothing else. `describeAgents()` answers `model: null` there |
| 23 | `anthropicProvider()` (24.x: `new AnthropicProvider()`), `ANTHROPIC_MODEL_IDS`, `OPENAI_MODEL_IDS` | you construct a provider without `models` or with the built-in list. TS2554 / TS2305; an empty list is `X_AI_REQUEST_INVALID`. Pass the ids the app registered |
| 24 | the built-in catalogue, `registerOpenAiModels()` | the app names a model it never `registerModel`-ed. `X_AI_MODEL_UNKNOWN` before any provider call. Register each model at boot, with its source and date beside each number |
| 25 | `Menu` trigger props | you type `aria-controls` as `string`. It is `string \| undefined`; a closed menu carries none |
| 26 | `FakeElement.listeners` | a test reads it. `element.listenerFor(name)`, or `island.fire(selector, type)` |
| 27 | an offline `scrape()` test with `fakeBrowser` / `fixtureBrowser` | it declares no `robots: { ignore }`. `X_SCRAPE_ROBOTS_DISALLOWED` under `bun test`; write the reason the run is permitted |
| 28 | `nearest` from `@ultimat3/cli` | you import it. `nearestName` from `@ultimat3/core` |
| 29 | `x shot --cdp-url` | the provider refuses the browser-target attach. `X_CDP_CALL_FAILED`; point at a browser that allows it, or drop the flag |
| 30 | the `boundaries` step | a `page`, `layout` or `route` imports a slice's `repo`. `X_BOUNDARY_ROUTE_TO_DB`; read through a query |
| 31 | `contentHash` from `@ultimat3/ai` | you import it. `promptHash(input)`, the same argument and the same hash; `contentHash` is `@ultimat3/render/server`'s byte hash only |
| 32 | a value name two packages declared: `forbidden`, `unauthenticated`, `json`, `text`, `validate`, `money`, `isEnabled`, `describeRoutes`, `channel`, `guard`, `guardBeforeInput`, `resetRegistry`, `explain`, `actorLabel`, `allowed`, `denied`, `relationsFor`, `invariant`, `uuid`, `cacheKeyFor`, `DEFAULT_RETRY`, `NO_TENANT`, `chunk`, `normalize`, `tokenize`, `introspect`, `isDestructive`, `assertNoDrift`, `safeUrl`, `formatBytes` (ui), `resetIdCounter`, `srcsetFor`, `frozenClock`, `testClock` (scraping), `sessionExpired` | you import one. TS2305 / TS2724; rename per the Entry 32 table below — same arguments, same answer, no alias. Scraping's `testClock` is `testScrapeClock`: `@ultimat3/testing`'s `testClock` is the former `createTestClock`, a different clock |
| 33 | `AckOptions.counted` | a custom `JobDriver.ack` reads it, or a caller passes it. TS2353 at a literal; delete it — every ack counts |
| 34 | `JobsConfig.concurrency` (`JobsConcurrency`) | code reads `config.jobs.concurrency` as a `number`. It is `number \| Readonly<Record<string, number>>`, slots per queue; narrow with `typeof concurrency === 'number'`, and read a queue's row as `concurrency[queue] ?? JOBS_CONCURRENCY_DEFAULT` (both exported by `@ultimat3/core`). An empty table, a blank queue name or a count below 1 is `X_CONFIG_INVALID` |
| 35 | `.env.example`, `x env example` | the app exports `envSchema`. The projection now ends in a `Framework` section — `ULTIMATE_CURSOR_SECRET`, `STORAGE_SIGNING_SECRET` — so the committed file is `X_ENV_EXAMPLE_DRIFT` in the `manifest` step; run `x env example` and commit it. A key the schema already declares is not repeated |
| 36 | `startE2eApp` | an e2e relied on an exported `DATABASE_URL` or `S3_ENDPOINT` reaching the app. Neither is inherited any more; pass it: `startE2eApp({ root, env: { DATABASE_URL: '<the external url>' } })` |
| 37 | `ResolveOAuthGrants` | code calls a `ResolveOAuthGrants`-typed function with one argument — typically an app's unit test of its grants function. TS2554; pass an `OAuthGrantContext` (`provider`, `tokens`, `idTokenClaims`, `userinfo()`) as the second argument. A one-argument implementation still assigns to the type |
| 38 | `WORKER_QUEUES` | a worker Deployment sets it and relied on also serving `jobs.queues` and every registered job's queue (24.x read nothing by that name). It is now exactly the listed queues: jobs on any other queue stay unclaimed by that worker, which warns `jobs.worker.queue-unserved` at boot naming them. List every queue the Deployment must serve, or unset the variable for the union. An empty entry (`banks,,mail`) is `X_CONFIG_INVALID` |
| 39 | `jobWorker({ concurrency })` | you build a `jobWorker` by hand and pass no `concurrency`, or a table that leaves a queue out. That queue runs `JOBS_CONCURRENCY_DEFAULT` (8, `@ultimat3/core`) slots, was 5; pass `concurrency: 5` to keep it. A worker `x` boots is unchanged |
| 40 | `ChangeEvent.entity` (`@ultimat3/realtime`) | a custom `ChangeFeed`, test or consumer builds or reads a change event. Rename `entity:` to `table:` — it holds the relation (table) name on every producer. TS2353 / TS2339. A sync node still reads a 24.x replicator's `entity` off the bus, so the rolling deploy needs no ordering |

Entry 6, the renames:

| Package | Was | Is |
|---|---|---|
| `db` | `createPostgresClient` | `postgresClient` |
| `cache` | `createMemorySemanticCache` | `memorySemanticCache` |
| `jobs` | `createMemoryDriver`, `createPgDriver` | `memoryJobDriver`, `postgresJobDriver` |
| `jobs` | `createPgLeader`, `createPgLeaseLeader`, `pgSchedulerState` | `postgresLeader`, `postgresLeaseLeader`, `postgresSchedulerState` |
| `jobs` | `createPgEventBus`, `createPgOutboxStore` | `postgresEventBus`, `postgresOutboxStore` |
| `jobs` | `createMemoryEventBus`, `createMemoryOutboxStore`, `createMemoryStepStore` | `memoryEventBus`, `memoryOutboxStore`, `memoryStepStore` |
| `jobs` | `createMemoryLeaseStore`, `createMemorySchedulerState`, `createMemoryBackfillLedger` | `memoryLeaseStore`, `memorySchedulerState`, `memoryBackfillLedger` |
| `mail` | `createMemoryDriver` | `memoryMailDriver` |
| `notify` | `createMemoryDeliveryLedger`, `createMemoryDigestStore`, `createMemoryInboxStore`, `createMemoryPreferenceStore` | `memoryDeliveryLedger`, `memoryDigestStore`, `memoryInboxStore`, `memoryPreferenceStore` |
| `notify` | `createPgDeliveryLedger`, `createPgDigestStore`, `createPgInboxStore` | `postgresDeliveryLedger`, `postgresDigestStore`, `postgresInboxStore` |
| `storage` | `memoryDriver`, `MemoryDriverOptions` | `memoryStorageDriver`, `MemoryStorageDriverOptions` |
| `auth` | `new BuiltinAdapter(…)`, `new MemoryAdapter(…)` | `postgresAuthAdapter(…)`, `memoryAuthAdapter(…)` |
| `action` | `new MemoryIdempotencyStore(…)` | `memoryIdempotencyStore(…)` |
| `realtime` | `new MemoryLocalStore()`, `new MemoryQueueStore()` | `memoryLocalStore()`, `memoryQueueStore()` |
| `realtime/server` | `new InMemoryAdvisoryLock(…)`, `new PgAdvisoryLock(…)` | `memoryAdvisoryLock(…)`, `postgresAdvisoryLock(…)` |
| `realtime/server` | `new InMemoryChangeFeed(…)`, `new PgLogicalReplicationFeed(…)`; `PgOutputDecoder` | `memoryChangeFeed(…)`, `postgresChangeFeed(…)`; not exported — the feed decodes |
| `mail` | `createSmtpDriver`, `createResendDriver`, `createLogDriver`, `createUnconfiguredDriver` | `smtpMailDriver`, `resendMailDriver`, `logMailDriver`, `unconfiguredMailDriver` |
| `ai` | `new PgVectorStore(…)`, `new MemoryVectorStore(…)`, `new MemoryBudgetStore()` | `postgresVectorStore(…)`, `memoryVectorStore(…)`, `memoryBudgetStore()` |
| `testing` | `createSubscribeDriver()` | `subscribeDriver()` |
| `auth` | `createAuthLimiter`, `createJwksClient`, `createKdfGate`, `createPkce`, `createTotpReplayGuard` | `memoryAuthLimiter`, `jwksClient`, `boundedKdfGate`, `pkcePair`, `memoryTotpReplayGuard` |
| `cache` | `createCacheStack`, `createCdnTier`, `createLruTier`, `createMemoTier`, `createRedisTier` | `cacheStack`, `cdnTier`, `lruTier`, `memoTier`, `redisTier` |
| `core` | `createClientFlight`, `createContext`, `createFence`, `createFlightGate` | `clientFlight`, `ctxOf`, `generationFence`, `flightGate` |
| `core` | `createLogger`, `createRaster`, `createSingleFlight` | `structuredLogger`, `blankRaster`, `singleFlight` |
| `db` | `createPgliteClient`, `createRecordingClient` | `pgliteClient`, `recordingClient` |
| `http` | `createPipeline`, `createRateLimiter`, `createRequestContext`, `createRouter`, `createServer` | `httpPipeline`, `rateLimiter`, `requestContext`, `httpRouter`, `httpServer` |
| `i18n` | `createTranslator` | `catalogTranslator` |
| `jobs` | `createJobsFacade`, `createLimiter`, `createOutboxRelay`, `createPacer` | `outboxJobsFacade`, `concurrencyLimiter`, `outboxRelay`, `backfillPacer` |
| `jobs` | `createScheduler`, `createStepRunner`, `createWorker` | `jobScheduler`, `stepRunner`, `jobWorker` |
| `realtime` | `createOutbox`, `createSyncNode` | `localOutbox`, `syncNode` |
| `realtime/server` | `createEntry`, `createFrameRouter`, `createReplicator` | `queryEntry`, `frameRouter`, `changeFeedReplicator` |
| `mcp` | `createDevServer`, `createMcpServer`, `new McpServer(…)` | `devMcpServer`, `mcpServer`, `mcpServer(…)` |
| `pwa` | `createInstallController` | `installController` |
| `render` | `createIslandCollector`, `createIsrController` | `islandCollector`, `isrController` |
| `ai` | `new AnthropicProvider(…)`, `new EchoProvider(…)`, `new HashEmbedder(…)`, `new RemoteEmbedder(…)` | `anthropicProvider(…)`, `echoProvider(…)`, `hashEmbedder(…)`, `remoteEmbedder(…)` |
| `ai` | `createGateway`, `CreateGatewayInput`; `new BudgetLedger(…)` | `providerGateway`, `ProviderGatewayInput`; `gateway.callLedger(keys)` or `gateway.scope(…)` |
| `ui` | `createFocusTrap`, `createFormBinding`, `createRovingTabindex`, `createToastStore` | `focusTrap`, `formBinding`, `rovingTabindex`, `toastStore` |
| `testing` | `createTestClock`, `createTestMail`, `createTestNetwork`, `createTestStatements` | `testClock`, `testMail`, `testNetwork`, `testStatements` |
| `testing` | `createRunJobs`, `createLiveNode`, `createTemplateSql` | `testJobs`, `liveNode`, `templateSql` |
| `scraping` | `createArtifactWriter`, `createPacer`, `createPrompt`, `createRing` | `artifactWriter`, `scrapePacer`, `scrapePrompt`, `boundedRing` |
| `scraping` | `createRobotsGate`, `createSecretBag`, `createUsageMeter` | `robotsGate`, `secretBag`, `usageMeter` |
| `query` | `new Builder(…)` | `from(…)` |

Each class above stays nameable as a type (`import type { MemoryVectorStore }`) — under the
factory's spelling where the two differed. Entry 6, the type renames (TS2724 at the old name):

| Package | Was | Is |
|---|---|---|
| `jobs` | `PgDriverOptions`, `MemoryDriverOptions`, `PgEventBusOptions` | `PostgresJobDriverOptions`, `MemoryJobDriverOptions`, `PostgresEventBusOptions` |
| `jobs` | `PgOutboxOptions`, `MemoryOutboxOptions`, `PgLeaseLeaderOptions` | `PostgresOutboxStoreOptions`, `MemoryOutboxStoreOptions`, `PostgresLeaseLeaderOptions` |
| `mcp` | `CreateMcpServerInput`, `CreateDevServerInput` | `McpServerInput`, `DevMcpServerInput` |
| `ai` | `PgVectorStore`, `PgVectorStoreInput`, `CreateGatewayInput` | `PostgresVectorStore`, `PostgresVectorStoreInput`, `ProviderGatewayInput` |
| `auth` | `BuiltinAdapter`, `MemoryAdapter` | `PostgresAuthAdapter`, `MemoryAuthAdapter` |
| `notify` | `PgDigestStore`, `PgDigestStoreOptions`, `PgInboxStore`, `PgInboxStoreOptions` | `PostgresDigestStore`, `PostgresDigestStoreOptions`, `PostgresInboxStore`, `PostgresInboxStoreOptions` |
| `notify` | `PgDeliveryLedger`, `PgDeliveryLedgerOptions`, `MemoryLedgerOptions` | `PostgresDeliveryLedger`, `PostgresDeliveryLedgerOptions`, `MemoryDeliveryLedgerOptions` |
| `realtime/server` | `InMemoryAdvisoryLock`, `PgAdvisoryLock`, `PgAdvisoryLockOptions` | `MemoryAdvisoryLock`, `PostgresAdvisoryLock`, `PostgresAdvisoryLockOptions` |
| `realtime/server` | `InMemoryChangeFeed`, `InMemoryChangeFeedOptions`, `PgLogicalReplicationFeed`, `PgLogicalReplicationOptions` | `MemoryChangeFeed`, `MemoryChangeFeedOptions`, `PostgresChangeFeed`, `PostgresChangeFeedOptions` |
| `storage` | `MemoryDriverOptions` | `MemoryStorageDriverOptions` |

Entry 5, each value at its home — `@ultimat3/core` unless the right-hand column names another:

| Was imported from | Values | Import from |
|---|---|---|
| `action` | `BUILD_ID_HEADER`, `IDEMPOTENCY_HEADER`, `pluralize`, `actorOf` | `@ultimat3/core` |
| `action` | `toBucket` | `@ultimat3/http` |
| `action`, `query` | `admitsAnonymous`, `policyPermissions`, `policyCapability` | `@ultimat3/policy` |
| `query` | `CursorInvalidError`, `actorOf`; `derivePath` | `@ultimat3/core`; as `queryPath` |
| `query` | `MAX_PAGE_SIZE` | `@ultimat3/entity` |
| `http` | `escapeHtml`, `readCookie`, `REQUEST_TIMEOUT_HEADER`, `isCanonicalWebhookField`, `WEBHOOK_ID_HEADER`, `WEBHOOK_SIGNATURE_HEADER`, `WEBHOOK_SIGNATURE_VERSION`, `WEBHOOK_TOPIC_HEADER` | `@ultimat3/core` |
| `jobs` | `WEBHOOK_FIELD_MAX`, `webhookHeaders`, `webhookMac`, `webhookSignature`, `webhookSigningString`, `classifyThrown`; types `WebhookMacInput`, `WebhookSigningInput` | `@ultimat3/core` |
| `flags` · `time` · `auth`, `storage` | `fnv1a` · `localeInvalid` · `timingSafeEqual` | `@ultimat3/core` |
| `i18n` | `DEFAULT_LOCALE`, `directionOf`, `isRtl`, `localeSegment`; `FRAMEWORK_CATALOG_LOCALE` | `@ultimat3/core`; as `DEFAULT_LOCALE` |
| `mail` | `escapeHtml`; `MAIL_CATALOG_LOCALE` | `@ultimat3/core`; as `DEFAULT_LOCALE` |
| `ai` | `MAX_SEMANTIC_CACHE_SCOPES` | `@ultimat3/core`, as `MAX_CACHED_FORMATTERS` |
| `cache` | `TIER_ORDER`; `createSingleFlight`, types `FlightJoin`, `SingleFlight` | `@ultimat3/core`, as `CACHE_TIERS`; as `singleFlight` |
| `render` | `formatBytes`, `RENDER_MODES`, `HYDRATE_STRATEGIES`, `OFFLINE_STRATEGIES`, `THEME_STORAGE_KEY`, `CLIENT_PATH_STYLE_META`, `CLIENT_PERSIST_META`, `CLIENT_SCOPE_META`, `CLIENT_BUILD_META`, `CLIENT_SYNC_META`, `CLIENT_SYNC_WORKER_META` | `@ultimat3/core` |
| `render` | `NAVIGATION_HEADER`, `NAVIGATION_SURFACE_HEADER`, `NAVIGATION_SCOPE_HEADER`, `NAVIGATION_LOCATION_HEADER` | `@ultimat3/core`, as `CLIENT_NAVIGATION_HEADER`, `CLIENT_NAVIGATION_SURFACE_HEADER`, `CLIENT_NAVIGATION_SCOPE_HEADER`, `CLIENT_NAVIGATION_LOCATION_HEADER` |
| `render` | `tagKeys` | `@ultimat3/cache` |
| `pwa` | `formatBytes`, `BUILD_ID_HEADER`; `BUILD_ID_META`; `APP_UPDATE_AVAILABLE` | `@ultimat3/core`; as `CLIENT_BUILD_META`; as `APP_UPDATE_MESSAGE` |
| `ui` | `THEME_STORAGE_KEY` | `@ultimat3/core` |
| `admin` | `REDACTED`; `ADMIN_AUDIT_TABLE`, `SQL_ADMIN_AUDIT_TABLE` | `@ultimat3/core`; `@ultimat3/admin/schema` |
| `realtime` | `isJsonObject` | `@ultimat3/core` |
| `scraping` | `ANY_HOST`, `hostDecision`, `hostMatches`; types `HostRule`, `HostDecision` | `@ultimat3/core` |
| `scraping` | `DEFAULT_CONTENT_TYPE` | `@ultimat3/storage` |
| `scraping` | `throwIfAborted(signal)` | nowhere: `signal.throwIfAborted()` |
| `mcp` · `money` · `core` | `formatIssues` · `MAX_MONEY_SCALE` · `ULTIMATE_ERROR_BRAND` | `@ultimat3/schema` |
| `cli` | `JOB_STATES` | `@ultimat3/jobs` |
| `cli` | `TEST_TYPES` | `@ultimat3/testing` |

Two re-exports stay, pinned in `scripts/lib/package-reexports.ts`: schema's `t` through the eight
primitive barrels (`action`, `ai`, `entity`, `jobs`, `mail`, `mcp`, `notify`, `query`), and core's
`describeValue` and `isIsoDateTime` over the declared `core → schema` edge. `bun run flight-copies`
refuses any other (`X_HELPER_COPY`), and a blind `export *` in shipped package source.

Entry 32, one name per meaning:

| Package | Was | Is |
|---|---|---|
| `auth` | `forbidden`, `unauthenticated` | `authForbidden`, `authUnauthenticated` |
| `policy` | `forbidden` | `policyForbidden` |
| `http` | `json`, `text`, `validate` | `jsonResponse`, `textResponse`, `validateBody` |
| `money` · `pwa` · `render` · `notify` | `money()` · `isEnabled` · `describeRoutes` · `channel` | `fromMinor()` · `hasCapability` · `describePages` · `deliveryChannel` |
| `action` | `guard`, `guardBeforeInput`, `resetRegistry` | `guardAction`, `guardActionBeforeInput`, `resetActions` |
| `query` | `guard`, `guardBeforeInput`, `resetRegistry`, `explain` | `guardQuery`, `guardQueryBeforeInput`, `resetQueries`, `explainQuery` |
| `admin` | `actorLabel`, `allowed`, `denied`, `relationsFor` | `adminActorLabel`, `adminAllowed`, `adminDenied`, `relationDataFor` |
| `core` | `invariant`, `InvariantOptions`, `uuid` | `assertCoded`, `AssertCodedOptions`, `uuidV7` |
| `ai` | `cacheKeyFor`, `DEFAULT_RETRY`, `NO_TENANT` | `promptCacheKey`, `DEFAULT_GATEWAY_RETRY`, `NO_VECTOR_TENANT` |
| `ai` | `chunk`, `normalize`, `tokenize` | `chunkDocument`, `normalizeVector`, `wordTokens` |
| `db` | `introspect`, `isDestructive`, `assertNoDrift` | `introspectSchema`, `isDestructiveMigration`, `assertNoSchemaDrift` |
| `mail` | `safeUrl` | `safeMailHref` |
| `ui` | `formatBytes`, `resetIdCounter`, `srcsetFor` | `formatFileSize`, `resetUseIdCounter`, `variantSrcset` |
| `testing` | `frozenClock(now, body)` | `withFrozenClock(now, body)` |
| `scraping` | `testClock`, `sessionExpired` | `testScrapeClock`, `scrapeSessionExpired` |

`@ultimat3/i18n`'s `t('key')` and `@ultimat3/schema`'s `t` keep one name on purpose: no file imports
both (`scripts/factory-names-pins.ts` holds the measurement).

### Before → after

Entry 2 — `app.config.ts`, and where each key went:

```diff
 export const config = defineConfig({
   name: 'my-app',
-  locales: ['en', 'es'],
-  defaultLocale: 'en',
-  defaultTimeZone: 'UTC',
-  defaultCurrency: 'USD',
-  theme: { defaultMode: 'system', tokens: { brand: '#0a84ff' } },
-  jobs: { driver: 'postgres' },
-  ai: { mcp: { expose: true, path: '/agents' } },
+  theme: { defaultMode: 'system' },
+  ai: { mcp: { expose: true } },
+  drain: { deadlineMs: 25_000 }, // entry 8: was configureHttp({ drainTimeoutMs })
 });

 // apps/web/mcp.ts — an endpoint's path is its own; /mcp needs no line
+export const mcp = defineAppMcp({ path: '/agents', /* name, tools, resolveToken … */ });

 // packages/i18n/src/index.ts — the one declaration of the locales and their default
+export const catalogs = defineCatalogs({ default: 'en', locales: { en, es } });

 // at each format call — there is no ambient zone
-formatDate(at, { locale });
+formatDate(at, { locale, zone: 'Europe/Paris' });
```

Entry 10 — the one MCP projection:

```diff
-import { toMcpTool, isExposed } from '@ultimat3/action';
-import { toQueryTool } from '@ultimat3/query';
+import { invoke } from '@ultimat3/action';
+import { isMcpExposed } from '@ultimat3/core';
+import { toolFrom, toolListEntry } from '@ultimat3/mcp';
+import { sourceFor } from '@ultimat3/query';

-const entry = publishPost.tool();                       // or toMcpTool(publishPost)
+const entry = toolListEntry(toolFrom(publishPost)); // an action or a query
-await toMcpTool(publishPost).invoke(input, { ctx });
+await invoke(publishPost, input, { ctx, surface: 'mcp' });
-await toQueryTool(postList).read(input);
+await (await sourceFor(postList, input, { surface: 'mcp' })).execute();
-if (isExposed(publishPost)) …
+if (isMcpExposed(publishPost.mcp)) …
```

Entry 11 — a page:

```diff
 const page = await client.postList({ _first: 20 });
-if (page.hasNextPage) next = page.endCursor;
+next = page.nextCursor; // null exactly when !page.hasMore — the last page carries no cursor
```

Entry 12 — a per-action limit:

```diff
-configureHttp({ rateLimit: { buckets: { publishPost: { capacity: 10, refillPerSecond: 0.1 } } } });
 export const publishPost = action({
   input: t.object({ id: t.uuid }),
+  rateLimit: { limit: 10, windowMs: 60_000 },
   …
 });
```

Entries 4, 13, 16, 17 and 21 — the members a custom implementation owes:

```diff
-const record = { action: 'publishPost', /* … */ };
+const record = { name: 'publishPost', primitive: 'action', /* … */ };

 const store: IdempotencyStore = {
+  keepsRedaction: true,
-  settle: (key, value, reservationId) => …,
+  settle: (key, value, reservationId, redacted) => …, // keep it; return it as record.redacted
 };

 const ledger: WebhookLedger = {
+  isDisabled: (endpointId) => Promise.resolve(disabled.has(endpointId)),
 };

-await feed.emit({ entity, op, before, after, lsn, txid, orgId, at });
+await feed.emit({ entity, op, before, after, lsn, txid, orgId, at, write: null });
```

Entries 22–24 — the app brings its models. Every number below is a placeholder: copy the vendor's
published limits and prices into the app's own `models.ts`, with the source and the date beside
each, as `examples/dummy/apps/web/app/models.ts` does.

```ts
import { anthropicProvider, providerGateway, registerModel } from '@ultimat3/ai';

const usd = (minor: number) => ({ minor, currency: 'USD' }) as const;

export const appModel = registerModel({
  id: 'your-model-id',
  family: 'your-vendor',
  contextWindow: 200_000,
  maxOutput: 32_000,
  inputPerMillion: usd(300),
  outputPerMillion: usd(1_500),
  cacheMinimumTokens: 1_024,
  reasoning: { effort: true, adaptive: true, disableThinkingUpTo: undefined },
});

// apps/<app>/runtime.ts — the boot installs it
export const runtime = {
  aiGateway: providerGateway({
    providers: [anthropicProvider({ models: [appModel.id] })],
    defaultModel: appModel.id,
  }),
};
```

```diff
-new AnthropicProvider()
+anthropicProvider({ models: [appModel.id] })                 // entry 6: a factory, not a class
-openAiProvider({ apiKey, models: [...OPENAI_MODEL_IDS] })
+openAiProvider({ apiKey, models: [appModel.id] })
-beforeEach(() => registerOpenAiModels());
+beforeEach(() => registerModel(testModelRow));
-new EchoProvider().generate({ prompt })
+echoProvider().generate({ prompt, model: appModel.id })
-createGateway({ providers, defaultModel })
+providerGateway({ providers, defaultModel })
```

Entries 6 and 32 — a factory name and three value names, after the edit:

```ts
import { structuredLogger, uuidV7 } from '@ultimat3/core';
import { jsonResponse } from '@ultimat3/http';
import { fromMinor } from '@ultimat3/money';

const log = structuredLogger(); // was createLogger()

export function quote(): Response {
  const id = uuidV7(); // was uuid()
  const price = fromMinor(1_999, 'USD'); // was money(1_999, 'USD')
  log.info('quoted', { id, minor: price.minor });
  return jsonResponse({ id, price }); // was json({ id, price })
}
```

Entry 7 — a storage page and the `x jobs list --json` page:

```diff
 let cursor: string | null = null;
 do {
   const page = await disk.list({ prefix: 'avatars/', cursor });
-  for (const entry of page.objects) seen.push(entry.key);
-  cursor = page.truncated ? page.cursor : null;
+  for (const entry of page.rows) seen.push(entry.key);
+  cursor = page.nextCursor; // null exactly when !page.hasMore
 } while (cursor !== null);

-x jobs list --json | jq -r '.data.next'
+x jobs list --json | jq -r 'select(.data.hasMore) | .data.nextCursor'
```

### Not breaking, but you will see it

| Surface | What changed |
|---|---|
| `x shot`, the PWA manifests, the service worker, the prerender, the speculation rules, the sitemap, `x g --locales`, `x i18n`, the e2e default locale | read the locales from the app's `defineCatalogs()` through one reader, `appLocaleSet(root)` (`@ultimat3/i18n/app-catalogs`), never `app.config.ts` — an app with no `packages/i18n/src/index.ts` is `en` alone on every one of them (`UNDECLARED_LOCALES`) |
| `x jobs list` | a full last page no longer prints `--after <cursor>` to an empty page |
| Helm grace periods | sized from `drain.deadlineMs` (the worker's from `drain.workerDeadlineSeconds` when > 0, since 26.0.0), which `x deploy --method helm` passes on every upgrade |
| `x jobs drain` | still planned: `X_NOT_IMPLEMENTED` before it boots the queue or leases a job; it takes no `--to` or `--dry-run` (entry 15), since no durable second driver ships |
| `describeAgents()` | `model` and `modelFrom` are `null` where nothing names a model; `'built-in-default'` is gone |
| fix lines | no `fix:` names a vendor's model as the default |
| `pwa.offline.fallback`, `.image`, `.font` | must be paths on this origin: `//host`, `/\host` and absolute URLs are `X_CONFIG_INVALID` at config load |
| a raw MCP tool with no `destructive` | billed to the write bucket and listed as `(action)`; set `destructive: false` on a hand-registered read |
| `BarChart` | renders a `<figure>` around `<svg role="img">`; `class` lands on the figure |
| `x shot --matrix` | directories are `<theme>-<w>x<h>`, were `<theme>-<w>` |
| `/admin` home | counts a resource only when it declares `count: true` |
| `x env check`, `x doctor` | report `ULTIMATE_CURSOR_SECRET` and `STORAGE_SIGNING_SECRET` off one list, the published development cursor key counted as unset; `x env check` judges a table as the boot does (a table naming no environment is deployed), `x doctor` only where this machine's environment is named `staging` or `production`; neither reports the storage key when `S3_ENDPOINT` selects object storage. `X_CURSOR_SECRET_DEV` at boot prints the same fix, `export ULTIMATE_CURSOR_SECRET="$(openssl rand -hex 32)"` |
| `ROLE=worker` on SIGUSR2 | retires: stops claiming, finishes every held job, aborts nothing, logs `jobs.worker.retiring` / `jobs.worker.retired`, drains, exits 0. Both Helm charts send it from a worker `preStop` when `roles.worker.retireSeconds` > 0 (default `0`, off) and add those seconds to the worker's grace period. A no-op on Windows |
| a table two producer kinds publish | a sync node keeps the kind it read first for that table and drops the other's changes, logged once as `X_REALTIME_PRODUCER_CONFLICT` |
| `x dev` restart | retires the worker first and waits, on stderr, for its running jobs to finish |

### Where the sites are

```sh
grep -rnwE "locales|defaultLocale|defaultTimeZone|defaultCurrency|tokens|driver|drainTimeoutMs|buildIdHeader|heartbeatMs|urlEnv|poolSize|schema|installPrompt|afterSignInPath|modelEnv|tier" app.config.ts apps packages --include=*.ts
grep -n "mcp" app.config.ts
grep -rnwE "createMemory[A-Z]\w*|createPg[A-Z]\w*|pgSchedulerState|createPostgresClient|create[A-Z]\w*Driver|(Nats|Redis|Memory)DriverOptions|memoryDriver|MemoryIdempotencyStore|(Pg|Memory)VectorStore|MemoryBudgetStore|(Builtin|Memory)Adapter|Memory(Local|Queue)Store|(InMemory|Pg)AdvisoryLock|InMemoryChangeFeed|PgLogicalReplicationFeed|PgOutputDecoder" apps packages --include=*.ts --include=*.tsx
grep -rnwE "assertEnvExample|EnvExampleDriftError|resolveSpeculation|normalizeAuditRecord|NormalizedAuditRecord|contentHash|nearest" apps packages scripts --include=*.ts --include=*.tsx
grep -rnwE "create(AuthLimiter|JwksClient|KdfGate|Pkce|TotpReplayGuard|CacheStack|CdnTier|LruTier|MemoTier|RedisTier|ClientFlight|Context|Fence|FlightGate|Logger|Raster|SingleFlight|Pipeline|RateLimiter|RequestContext|Router|Server|Translator|JobsFacade|Limiter|OutboxRelay|Pacer|Scheduler|StepRunner|Worker|Outbox|SyncNode|Entry|FrameRouter|Replicator|DevServer|McpServer|InstallController|IslandCollector|IsrController|Gateway|PgliteClient|RecordingClient|FocusTrap|FormBinding|RovingTabindex|ToastStore|TestClock|TestMail|TestNetwork|TestStatements|RunJobs|LiveNode|TemplateSql|ArtifactWriter|Prompt|Ring|RobotsGate|SecretBag|UsageMeter)|CreateGatewayInput|AnthropicProvider|EchoProvider|HashEmbedder|RemoteEmbedder|BudgetLedger|McpServer|Builder|authLimiter|totpReplayGuard" apps packages --include=*.ts --include=*.tsx
grep -rnwE "PgDriverOptions|MemoryDriverOptions|PgEventBusOptions|PgOutboxOptions|MemoryOutboxOptions|PgLeaseLeaderOptions|CreateMcpServerInput|CreateDevServerInput|PgVectorStore(Input)?|BuiltinAdapter|MemoryAdapter|Pg(DigestStore|InboxStore|DeliveryLedger)(Options)?|MemoryLedgerOptions|InMemoryAdvisoryLock|InMemoryChangeFeed(Options)?|PgAdvisoryLock(Options)?|PgLogicalReplication(Feed|Options)" apps packages --include=*.ts --include=*.tsx
grep -rnwE "BUILD_ID_HEADER|IDEMPOTENCY_HEADER|pluralize|toBucket|admitsAnonymous|policyPermissions|policyCapability|actorOf|CursorInvalidError|MAX_PAGE_SIZE|derivePath|escapeHtml|readCookie|REQUEST_TIMEOUT_HEADER|isCanonicalWebhookField|WEBHOOK_[A-Z_]+|webhook(Headers|Mac|Signature|SigningString)|Webhook(Mac|Signing)Input|classifyThrown|fnv1a|localeInvalid|timingSafeEqual|DEFAULT_LOCALE|directionOf|isRtl|localeSegment|FRAMEWORK_CATALOG_LOCALE|MAIL_CATALOG_LOCALE|MAX_SEMANTIC_CACHE_SCOPES|FlightJoin|SingleFlight|TIER_ORDER|formatBytes|RENDER_MODES|HYDRATE_STRATEGIES|OFFLINE_STRATEGIES|THEME_STORAGE_KEY|CLIENT_[A-Z_]+_META|NAVIGATION_(SURFACE_|SCOPE_|LOCATION_)?HEADER|tagKeys|BUILD_ID_META|APP_UPDATE_AVAILABLE|REDACTED|(SQL_)?ADMIN_AUDIT_TABLE|isJsonObject|ANY_HOST|host(Decision|Matches)|Host(Rule|Decision)|throwIfAborted|DEFAULT_CONTENT_TYPE|formatIssues|MAX_MONEY_SCALE|ULTIMATE_ERROR_BRAND|JOB_STATES|TEST_TYPES" apps packages --include=*.ts --include=*.tsx
grep -rnwE "forbidden|unauthenticated|json|text|validate|money|isEnabled|describeRoutes|channel|guard|guardBeforeInput|resetRegistry|explain|actorLabel|allowed|denied|relationsFor|invariant|InvariantOptions|uuid|cacheKeyFor|DEFAULT_RETRY|NO_TENANT|chunk|normalize|tokenize|introspect|isDestructive|assertNoDrift|safeUrl|resetIdCounter|srcsetFor|frozenClock|testClock|sessionExpired" apps packages --include=*.ts --include=*.tsx | grep "@ultimat3/"
grep -rnwE "McpExposure|QueryMcp|QueryMcpAnnotations|QueryListParams|QueryListFilterOp|McpAnnotationHints|ListPage|truncated|counted" apps packages --include=*.ts --include=*.tsx
grep -rnE "(Deprecation\w*|recordDeprecatedCall|renderDeprecation|createClientFlight|DEFAULT_CLIENT_RETRY|isSuperseded|isTransientFailure|(get|set|reset)AuditSink).*from '@ultimat3/(action|query)'" apps packages --include=*.ts --include=*.tsx
grep -rnE "\.tool\(\)|toMcpTools?\b|toQueryTools?\b|isExposed\b|toolFromAction|toolFromQuery|McpToolDescriptor|McpInvokeOptions|QueryTool(Descriptor|ReadOptions|Answer)" apps packages --include=*.ts --include=*.tsx
grep -rnwE "endCursor|hasNextPage|SQL_[A-Z_]+|AuditRecord|IdempotencyStore|WebhookLedger|ChangeEvent|DigestAppend|DigestStore|FakeElement" apps packages --include=*.ts --include=*.tsx
grep -rnE "Page\b.*from '@ultimat3/entity'|bearerMount\(|scopes:|buckets:|aria-controls|robots:|fakeBrowser\(|fixtureBrowser\(" apps packages --include=*.ts --include=*.tsx
grep -rnwE "DEFAULT_MODEL|ANTHROPIC_MODEL_IDS|OPENAI_MODEL_IDS|registerOpenAiModels|AnthropicProvider|EchoProvider|defaultModel|registerModel" apps packages --include=*.ts --include=*.tsx
grep -rnE "cdp-url|x shot|jobs drain|jobs (ls|list)|data\.next\b" .github scripts package.json bin
grep -rnE "jobs\.concurrency|startE2eApp\(|jobWorker\(|ResolveOAuthGrants|resolveGrants" apps packages --include=*.ts --include=*.tsx
grep -rn "WORKER_QUEUES" . --include=*.yaml --include=*.yml --include=*.env --include=Dockerfile* --exclude-dir=node_modules
```

The `typecheck` step finds 3–7, 10, 11, 13–18, 20, 21, 23, 25–28, 31–34, 37 and 40 at the import or
the member, and 2 in a typed `app.config.ts`. Entries 2 and 8 also refuse at the first import of the
config (`X_CONFIG_INVALID`), 19 at boot, 9 at route registration and 22 and 24 at the first model
call. The `manifest` step finds 11's stale `openapi.json` and 35's stale `.env.example`, `boundaries` finds 30, and the unit and
e2e suites find 27. Nothing finds 12 — a bucket keyed by an action's name is read by nobody — or 29
until a capture runs; read each `configureHttp` for 12 and each `x shot --cdp-url` caller for 29.
A shell script that parses `x jobs list --json` (7) or passes `--to` to `x jobs drain` (15) fails only
when it runs: the last grep above finds it. Nothing finds 36 but an e2e that reads the external
database's rows; the `startE2eApp` grep finds each caller. Nothing finds 38 or 39 either — a worker
leaves an unlisted queue's jobs `ready` with one boot warning, and a hand-built `jobWorker` simply
runs more at once — so the last two greps list every `WORKER_QUEUES` and every `jobWorker(` to read.
Entry 1 is `x doctor`'s first line.

## 23.x → 24.0.0, entry by entry

**Two hundred and two entries** — `CHANGELOG.md`'s 24.0.0 entries in their order: grouped by package, lowest tier first. No legacy path, no
codemod, no compatibility shim — every break is a build error or an `X_*` error naming the rewrite.
`As of 2026-10` slices 01–10 have landed: `@ultimat3/schema` and `@ultimat3/core`; tier 1 —
`i18n`, `time`, `db`, `flags`; then `cache`, `seo`, `storage` and one `render` entry; then slice 04, complete — tier 2's `entity`, `policy` and `http`, with one `testing` entry; then slice 05, `auth`; then slice 06, complete — `query`, `mcp`, `admin`, then `action` and the `manifest` step; then slice 07, `jobs`; then slice 08, `realtime`; then slice 09, complete — `render` and `pwa`, with one `http` entry, then `ui`; then slice 10, complete — `http` again, `mcp`, `mail`, `notify` and `manifest`, then `ai`; then slice 11, complete — `testing`,
`scraping` and `admin`; then slice 12a — `cli`'s build, generator, test-selection and policy half, with
`seo`, `policy` and `testing`; then slice 12b — `cli`'s runtime and commands, with `http` and the
chart; then slice 13a, the repository's guards, with one `cli` entry; then slice 13b, CI and the
chart; then slice 14, one home per helper — `render`, `cli`, `schema` and `core`. **Realtime has three operator steps: entries
88–90, upgrade steps 32–34.** **A deployment with MFA-enrolled users has an
operator step: entry 58, upgrade steps 18–20.** **A gateway that declares `actor` or `org`
ceilings: entry 123, upgrade step 49.** **The `policy` and `drift` steps go red on an
existing app: entries 169–170, upgrade step 61.** **Every deploy runs `ROLE=migrate` before its
serving roles: entry 174, upgrade step 65.** **A chart upgrade needs its values read first:
entries 192–194, upgrade step 72.** A later slice appends
its rows below the last one and never renumbers; each row's `CHANGELOG.md` line names it as
`(#N)` after the dash.

### The upgrade, top to bottom

| # | Do | What you see until you do | Entries |
|---|---|---|---|
| 1 | pin every `@ultimat3/*` to the one new version, `bun install` | nothing yet — a mixed install is untested | — |
| 2 | `bun run typecheck`, then `x verify --only typecheck,unit` | `X_SCHEMA_DEFAULT_INVALID` or `X_CONFIG_INVALID` at the first import of the file that declares it | 4, 6 |
| 3 | read the deploy environment: `LOG_LEVEL`, `ULTIMATE_CURSOR_SECRET`, `OTEL_EXPORTER_OTLP_TRACES_HEADERS`, `OTEL_EXPORTER_OTLP_METRICS_HEADERS`, `OTEL_TRACES_SAMPLER` | a boot that exits on `X_INVARIANT` or `X_CURSOR_SECRET_DEV`; a collector that rejects one signal; every root trace sampled where a leftover ratio thinned them | 7, 13, 14, 16 |
| 4 | `x verify --only unit,contract,e2e` and fix the tests it fails | a date, URL, object or query number that validated and is now refused; a redacted field a test read | 1–3, 5, 8–11 |
| 5 | repoint error-monitor rules from `extra.<key>` to `extra.meta.<key>`; add an exact host rule for each internal address a wildcard used to admit | a saved search that matches nothing; a refused request to `127.0.0.1` | 12, 15 |
| 6 | `bun run typecheck` again for the tier-1 types: add `zone` to each `formatRelative` call, `wildcardTime` to a hand-built `CronExpression`, `case 'changed-primary-key':` to a `DriftKind` switch, `.expression` to a `CatalogColumn.generated` read | TS2741 / TS2339 at each site | 18, 20, 26, 28 |
| 7 | load the app once (`x verify --only unit`) and fix each cron and flag declaration it refuses | `X_CRON_INVALID`, `X_FLAG_EXPIRY_INVALID` at the first import of the declaring file | 19, 30 |
| 8 | `x db gen` where the database holds an object entry 29 lists; commit `packages/db/schema/` | a dump that no longer matches the one the gate regenerates | 29 |
| 9 | `x verify --only unit,contract,job,live` and fix the tests it fails; read every `catch` and every `Promise.all` inside a `withTransaction` body | `X_DB_TRANSACTION_ABORTED` where a call used to resolve; `X_DB_SIBLING_SCOPE_TIMEOUT` after a 30 s wait; `⟦name⟧` in a rendered string; a relative date counted in calendar days | 17, 20–25, 27, 31 |
| 10 | `bun run typecheck` for the storage types: add `policy` to each `promoteAttachment` call, `stat()` to a hand-written `StorageDriver`, a guard to each `lastModified` read, a base path to `canonicalRequest` / `signConstraints` | TS2741 / TS18048 / TS2554 at each site | 35–37, 41 |
| 11 | load the app once (`x verify --only unit`) and rename each cache tag and `revalidate.tags` entry it refuses | `X_ROUTE_MODE_INVALID` at registration; `X_CACHE_PURGE_FAILED` where a tagged response is built | 33, 43 |
| 12 | `x verify --only unit,contract,e2e` and fix the tests it fails; add the real media types to each upload policy; pass `{ formats: FORMAT_ORDER }` where your driver encodes AVIF | a header or `<picture>` snapshot that changed; `X_STORAGE_TOO_LARGE` from a `get()`; an upload refused for its sniffed type | 32, 34, 38, 40, 42 |
| 13 | after the deploy: list and delete the old-shape image variants; expect signed URLs minted before it to fail for 15 minutes; purge the CDN once if a collection bust must reach older edge copies | orphaned variant files; an outstanding signed URL that no longer verifies | 32, 39, 41 |
| 14 | `bun run typecheck` for tier 2: add `transactor()` to a hand-built or wrapping `Driver`, import `dbDrift` from `@ultimat3/db`, retype a `403` denial status as `DenialStatus` | TS2741 / TS2305 / TS2322 at each site | 44, 45, 48 |
| 15 | `x verify --only unit,contract,policy` and fix the tests it fails; read every `catch` around `assertAllowed` and every policy predicate's return | `X_UNAUTHENTICATED` and a 401 where a test expected `X_FORBIDDEN` and 403; a denial where a malformed decision allowed; `X_INVARIANT_VIOLATED` from a preload over 10,000 rows | 46–49 |
| 16 | set the http config the deploy needs: `trustClientCertHeader: true` where `ctx.peer` is read behind a proxy that strips the header, `healthDetailPeers` for an off-box health reader, `cors.origins` for a cross-origin browser form, `hostname` for an embedder | `ctx.peer` is `null`; a health body of three fields; `X_CSRF_BLOCKED` on an anonymous form post | 50, 51, 53, 56 |
| 17 | `x verify --only unit,contract,e2e` and fix the tests it fails: `await` every browser `close()`, send `content-type` with every body, write `private, max-age=N` where a handler meant a per-user lifetime | `X_BODY_INVALID`; a rewritten `cache-control`; 429 after repeated 401s; a leaked Chrome | 52, 54, 55, 57 |
| 18 | **before the deploy, where any user has MFA:** `x secrets init`, or set `ULTIMATE_SECRETS_KEY` in the deploy | `X_SEAL_KEY_MISSING` at `login()` for an enrolled user | 58 |
| 19 | `bun run typecheck` for auth: a custom `AuthLimiter` implements `reserve` / `refund`; a custom `AuthAdapter` implements the eight members; callers of `verifyApiKey` read `.record`; delete imports of `redeemRecoveryCode`, `mfaRequired`, `authNotImplemented`; enrolment writes through `saveTotpSecret`; set `APP_URL` | TS2741 / TS2305 / TS2339 at each site; `X_ENV_MISSING` from `oauthLogin` | 60, 61, 64, 65, 67 |
| 20 | **deploy, then `x auth seal-mfa --json` once** | `X_MFA_SECRET_UNSEALED` (500) at the second factor for every enrolled user | 58 |
| 21 | `x verify --only unit,contract,e2e`; move the second-factor client to `meta.challenge` and `completeMfa`; list each API key's scopes and pass `grantsOf` where users hold roles | a key that resolves with fewer scopes or 401; a client still reading `meta.userId`; `X_AUTH_WRITE_FAILED` where a test matched `X_DB_UNIQUE_VIOLATION`; `X_CDP_CALL_FAILED` from an `offline()` a page refused | 61–63, 66, 68 |
| 22 | once every replica runs this release: `x doctor --json`, then `psql "$DATABASE_URL" -c 'drop table if exists x_auth_failures'` | `X_FRAMEWORK_TABLE_ORPHANED` from `x doctor` | 59 |
| 23 | `bun run typecheck` for slice 06: delete `compareValues`, pass `kindsOf(shape.entity)` to `compareRows` / `matchesFilter` / `isAfterKey`, replace `adminPermissions` with `...ADMIN_PERMISSIONS` in `definePermissions([...])` | TS2305 / TS2554 at each site | 69, 72 |
| 24 | `x verify --only unit,contract,e2e`; drop `.limit()` from each read a client pages to the end; read the row, not `.rows`, from a `single: true` MCP tool | a listing that ends at its limit; `X_CURSOR_INVALID` once for a cursor minted before the deploy; an MCP answer of a different shape | 70, 71 |
| 25 | add `idempotent: true` to every `mutator({ … })`; on more than one replica also `configureIdempotency({ scope: 'shared' })`. A hand-built `postgresIdempotencyStore` adds `origin` and `reclaimAfterMs` | TS2741 at each site; `X_MUTATOR_NOT_IDEMPOTENT` at declaration from untyped code | 73, 77 |
| 26 | `x manifest`, commit `x.manifest.json` and `openapi.json` | the `manifest` step is `X_MANIFEST_STALE` | 74, 79 |
| 27 | `x db gen`, commit `packages/db/schema/` | the `drift` step is `X_SCHEMA_DUMP_DRIFT` for `x_idempotency` | 75 |
| 28 | `x verify --only unit,contract,job`; read each test that rolls back an idempotent action or asserts a cache bust inside `withTransaction` | a record left `in-flight` after a rollback; a bust that fires at commit; `X_IDEMPOTENCY_RESERVATION_LOST` (409) on a slow attempt | 76, 78 |
| 29 | `bun run typecheck` for jobs: a custom `EventBus` returns a promise from `purgeExpired()`, a custom `EventLookup` adds `now()`, a hand-built `Lease` adds `abandon()`, a hand-built `RetentionStores` adds `events`; a caller of `SQL_CLAIM` / `SQL_SCHEDULER_FIRE` binds the extra parameter | TS2741 / TS2322 at each site; a statement that fails to bind | 81, 85, 87 |
| 30 | read every job with `retry.attempts: 1`, every script that cancels a finished job, and every `runId` passed to `enqueue` | a job buried `dead` after its worker died; `X_JOB_NOT_CANCELLABLE`; `X_ID_INVALID` | 80, 82, 84, 86 |
| 31 | `x verify --only unit,job` and fix the tests it fails | `X_JOB_LEASE_LOST` from a step write after a lapsed lease; a dead letter where a test expected a re-run | 80, 83 |
| 32 | **before the deploy:** make `APP_URL` on the `sync` role the origin the pages are served on — a declared origin is the whole allow-list; add it to `.env.production` for an older compose file | every websocket upgrade is `403 X_SOCKET_ORIGIN_REFUSED` | 88 |
| 33 | **where a channel is declared with params:** `x db gen "replica identity full"`, then `x db migrate` | `replication.channel_identity_partial` in the replicator log; deletes on those channels not announced | 89 |
| 34 | **before the deploy:** check the replication role's password method and the connection's `sslmode`; set `?sslmode=verify-full`, move the role to scram-sha-256, or state `?sslmode=disable` | `X_REPLICATION_FAILED` when the replicator dials | 90 |
| 35 | roll `replicator` and `sync` together — they must run the same major; point an off-box health reader of the sync role at `healthDetailPeers` | rows that do not parse across a mixed fleet; a health body of three fields | 91, 93 |
| 36 | `bun run typecheck` for realtime: a custom `Transport` adds `onReconnect`, a custom `AdvisoryLock` adds `onLost` and `abandon`, a custom `ChangeFeed` adds `abandon`, an `UpgradeTarget` adds `requestIP`, `UpgradeDeps` adds `healthDetailPeers`; replace `.hasOwnProperty(` on decoded records with `Object.hasOwn(` | TS2741 at each site; a `TypeError` on a null-prototype object | 92, 96 |
| 37 | `x verify --only unit,live,e2e` and fix the tests it fails | `X_TOPIC_FORBIDDEN` where a channel kept delivering; `X_OFFLINE_QUEUE_ABANDONED` for a write queued across a sign-out | 94, 95 |
| 38 | `bun run typecheck` for render: add `case 'unparsable':` to an exhaustive `switch` over `NativeReason` | TS2322 / TS2366 at the switch | 99 |
| 39 | load the app once (`x verify --only unit`) and give each `isr` route whose only trigger is a zero-length `ttl` a positive `ttl` or `tags` | `X_ROUTE_MODE_INVALID` at registration, naming the file | 98 |
| 40 | `x build`, then `x verify --only unit,contract,e2e`; handle `path === ''` in each catch-all handler, read an escaped CSS-module class by its unescaped name, replace a stored `specificity` with a comparison, point each push `url` at this origin | a 200 where a test expected a 404 at a catch-all's bare prefix; a snapshot holding the old scoped class name; `styles['w-1']` undefined; a tap that opens the app root | 97, 100–102 |
| 41 | `bun run typecheck` for ui: add `current()` and `appDefault()` to a hand-built `ThemeEnv`; delete each import of `THEME_INLINE_SCRIPT` / `themeInlineScript*`, its hand-inlined `<script>` and its `sha256-…` in your CSP; widen a `Popover` trigger's `aria-controls` to `string \| undefined` | TS2741 / TS2305 / TS2322 at each site | 103, 105, 106 |
| 42 | `x build --target static`, then `x verify --only unit,e2e,budgets`; set `theme: { defaultMode: 'system' }` where the page must follow the OS; read each upload test that posts a file the control refuses | `X_BUDGET_UNMEASURED` on every budgeted route until the build; a "System" pick that stays dark; a refused file missing from the request | 104, 107 |
| 43 | `bun run typecheck` for http: a hand-written `RateLimitStore` adds `peek(key, bucket, nowMs)`, a hand-written `RateLimiter` adds `peek(key, bucketName)` | TS2741 at each site | 108 |
| 44 | **before the deploy:** list every probe, monitor, script or agent that sends a credential that can fail — to an `auth: 'required'` route or to the MCP endpoint — from an address real users or agents share; raise `rateLimit.defaultBucket` or `rateLimits.unauthenticated`, or move it | `429 X_RATE_LIMITED` / `429 X_MCP_RATE_LIMITED` for a right credential after a run of wrong ones | 109, 114 |
| 45 | `x manifest`, then `x db gen`; commit `x.manifest.json`, `openapi.json` and `packages/db/schema/`. Where `x manifest` refuses `X_MANIFEST_FACT_INVALID`, make the declaration at `meta.path` finite and run it again | `X_MANIFEST_STALE` from the `manifest` step; `X_MANIFEST_BREAKING` for `jobs.mail.send.input` from `contract-diff`; `X_SCHEMA_DUMP_DRIFT` for `x_notify_digests` from `drift` | 116–119 |
| 46 | `x verify --only unit,contract,job,e2e` and fix the tests it fails; read each MCP client that parses a 5xx `cause`, each `db.query` an agent runs, each hand-registered tool's `destructive`, each `manage_resource` list call, each `send()` inside `withTransaction` and each recipient a mail is sent to | a fixed cause where the server's was; `X_MCP_QUERY_REJECTED`; a writing tool listed as `query`; `X_INPUT_INVALID` for a list key; a mail sent only after the commit; `X_MAIL_ADDRESS_INVALID` or `X_VALIDATION_FAILED` at `send()` | 110–113, 115, 116 |
| 47 | before dropping a default from a NOT NULL column: bump the app's major in `package.json`, or keep the default | `X_MANIFEST_BREAKING` from `contract-diff` naming `…hasDefault` | 120 |
| 48 | `bun run typecheck` for ai: a hand-written `BudgetStore` adds an atomic `take(key, tokens, limit)`; a hand-written or wrapping `Gateway` implements `callLedger(keys)`; a hand-written `VectorStore` adds `prune(filter, keep)`; replace each `fnv1a` import with core's `fingerprint` | TS2741 / TS2554 / TS2305 at each site | 121, 122, 125, 129 |
| 49 | **before the deploy, where `createGateway({ budget })` declares `actor` or `org`:** size each ceiling for every `llm()`, `agent()` and hive member a caller makes — every anonymous caller shares one counter — and key each `gateway.scope()` with `budgetKeysFor(actor)` | `X_AI_BUDGET_EXCEEDED` where the call ran | 123 |
| 50 | load the app once (`x verify --only unit,eval`); give each `numericTolerance` a finite, non-negative bound; bind a tenant on each vector store read inside an org's request, or open the backfill store with `scope: UNSCOPED` | `X_INVARIANT` at the eval file's import; `X_VECTOR_UNSCOPED` (500) at the read | 128, 131 |
| 51 | `x verify --only unit,eval,e2e` and fix what it fails: re-index every store `HashEmbedder` filled; give each app code an agent tool throws for the model to read a 4xx `registerErrorStatus` row or a public cause; move a `source` passed to `chunk()` under another key; make a fixture's invented `finish_reason` `stop` | a ranking or vector snapshot that changed; a tool result reading `CODE: ` and a fixed sentence; `X_LLM_TRUNCATED` where an answer was repaired | 124, 126, 127, 130 |
| 52 | `bun run typecheck` for scraping: a hand-written launcher or test double's browser adds `target()` answering `createCDPSession()`, whose session has `send` and `on`; a `burnSession` call passes the version of the record the run used | TS2741 / TS2554 at each site | 137, 139 |
| 53 | load the app once (`x verify --only unit`) and write each `expect.maxDrop` as a fraction | `X_INVARIANT` at `scrape()`, naming the scrape | 140 |
| 54 | `x verify --only unit,e2e` and fix the tests it fails: read `app()` inside a `test` body, set up per mount the state a test carried between island mounts | `X_TEST_APP_NOT_BOOTED` where a test expected `ReferenceError`; a mount that no longer sees the last one's module state; an assertion on key order or a count of clock announcements that changed | 132–135 |
| 55 | `x verify --only unit,job` and fix the scraping runs it fails: move a proxy switch out of `localBrowser({ options: { args } })` into `proxy` or `egress`; add an exact `allowHosts` rule for each internal host a wildcard reached and for each host a `robots.txt` redirects to; re-record each fixture with no readable `recordedAt` | `X_SCRAPE_LAUNCH_ARGS_INVALID`; `X_SCRAPE_HOST_BLOCKED`; `X_NOT_IMPLEMENTED` from a jar-less browser; `X_SCRAPE_FIXTURE_STALE`; a redaction snapshot or a header that changed; robots rules that no longer apply | 136, 138, 141–145 |
| 56 | `bun run typecheck` for admin: a custom `AdminRepo#list` handles a `null` `keyset.value`; an `AdminForm` rendered by hand passes `version`; an exhaustive `switch` over `CrudResult` handles `'stale'` | TS2345 / TS18047 / TS2741 at each site; a switch that no longer compiles | 146, 148, 149 |
| 57 | load the app once (`x verify --only unit`) and rename a list scope declared as `*` | `X_ADMIN_FILTER_INVALID` where the resource is declared | 153 |
| 58 | `x verify --only unit,contract,e2e` and fix the tests it fails: post the rendered `_version` with each hand-posted edit form; read each policy rule over `input` for what an admin create or update writes; read each test that expects an action's or a batch's write to outlive a failed audit entry, or another org's audit rows; fix each link that sends a blank, hex, exponent or off-calendar filter | a 409 where an edit used to save; a denial on a create or update; a rolled-back write with a `failed` entry; an audit list without another org's rows; `X_ADMIN_FILTER_INVALID` | 147, 150–152, 154 |
| 59 | `bun run typecheck` for slice 12a: a hand-built `ProcessRegistrySnapshot` adds `permissionSites`; a one-argument `restorePermissions(names)` call passes the `permissionDeclarationSites()` captured with the names | TS2741 at each snapshot; TS2554 at each `restorePermissions` call | 156, 171 |
| 60 | **where a sitemap is split** (past `maxUrls`, 50,000 by default): `x build --target static`, upload the new `sitemaps/` folder, delete or redirect each old `sitemap-<n>.xml`, re-submit `/sitemap.xml`. A running web role answers SEO from a one-hour memo — restart it to publish a change sooner | a search console reporting the old parts as 404; a sitemap change that shows an hour late | 155, 166 |
| 61 | `x verify --only policy,drift`: add each permission it names to the app's own `definePermissions([...])`; `x db gen "record replica identity full"`, then `x db migrate` | `X_PERMISSION_BORROWED` naming the file; `X_DB_SCHEMA_UNMIGRATED` for `replica identity full` | 169, 170 |
| 62 | `x verify --only filesize,errors,i18n,unit,live,e2e` and fix what it fails | a guard or an `apps/*/server.ts` / `prerender.ts` over 500 lines or with an unrunnable `fix:`; a test under a slice named `build`, `examples` or `dummy` that never ran and now fails | 164, 165 |
| 63 | read each build and CI script: empty a custom `--out` once or build to `.x/static`; drop `--tag` / `--out` / `--no-preflight` where the target never reads it; fix each module `x verify --only manifest --json` lists; read `ok` and the findings of `x g --dry-run`; rename a generator name it refuses; expect more work from `--affected` after a change under `scripts/` or `guards/` | `X_BUILD_OUT_UNSAFE`; `X_BUILD_FAILED`; `X_CLI_BAD_FLAG`; `X_GENERATE_CONFLICT`; a CI job that runs every workspace | 157–163 |
| 64 | optional, to match a fresh scaffold: pin `solid-js` `1.9.15`; set `"typecheck": "tsc --noEmit -p ../../tsconfig.json"` in `apps/web/package.json` and `apps/admin/package.json` | an app typecheck that now reports what the gate already refused | 167, 168 |
| 65 | **before the deploy:** make `ROLE=migrate` run to completion before every serving role. The shipped chart's pre-install/pre-upgrade hook and `docker-compose.prod.yml` already do; a deploy of your own adds the step | every `web`, `sync`, `worker`, `scheduler` and `replicator` pod refuses to boot: `X_FRAMEWORK_SCHEMA_UNAPPLIED` | 174 |
| 66 | read the deploy environment and the monitors: `TRUSTED_PROXY_HOPS` decimal 1–64, `PORT` and `METRICS_PORT` decimal; repoint an alert on `X_PORT_INVALID` for hops to `X_TRUSTED_PROXY_HOPS_INVALID`, and a match on `x routes list --json` to `x routes --json` | a boot that exits on `X_PORT_INVALID` or `X_TRUSTED_PROXY_HOPS_INVALID`; an alert that never fires | 173, 175, 176 |
| 67 | roll the chart: `docker/helm` carries the replicator probe; a chart `x new` wrote copies the two edits from `docker/helm/templates/_helpers.tpl` and `service.yaml`; read each alert on a not-ready replicator | a replicator at 0/1 while its stream is down; a worker that stops claiming at SIGTERM | 178, 179 |
| 68 | `bun run typecheck`: a hand-built `DoctorProbe` adds `appUrl` | TS2741 at each site | 182 |
| 69 | `x verify --only unit,contract,e2e` and fix what it fails: read each handler that sets its own CSP, each link to an uploaded non-media file, each script or test of `/_x/db`, `x routes list`, `x verify merge` parts and MCP `tests.run` | a page under two policies; a download where a tab opened; `405`, `421` or `X_CSRF_BLOCKED` from `/_x`; `X_CLI_UNKNOWN_COMMAND`; `X_VERIFY_MERGE_INPUT`; `failed ≥ 1` | 172, 177, 183, 187, 188, 190 |
| 70 | read each script and CI job that calls `x`: `x help`, `x i18n add\|sync`, `x db seed`, `x db backfill`, `x doctor` behind a `PORT`, `x jobs` with an id, `x shot --out`, the `x dev` and `x mcp serve` port fixes | exit 1 where 0 was; a probe of `PORT`; `X_APP_URL_PORT_MISMATCH`; `X_JOB_UNKNOWN`; a screenshot in the cwd; `X_PORT_IN_USE` | 180–182, 184–186, 189 |
| 71 | where a repository of your own calls `checkErrorCodesThrown`: pass the codes it retired as the third argument | `X_ERROR_CODE_UNTHROWN` for a code whose row says "not thrown"; `X_ERROR_CODE_UNTHROWN_STALE` for a listed code that is constructed again | 191 |
| 72 | **before the chart upgrade:** read the values — a scraper outside the cluster in `networkPolicy.metricsFrom` (or `networkPolicy.enabled: false`); `tmp.sizeLimit` for a role that writes more than 512Mi; `existingSecret` or `roles.<role>.existingSecret` for every role. A chart `x new` wrote copies `templates/_volumes.tpl`, `templates/networkpolicy.yaml` and the two values blocks from a fresh scaffold | `helm template` failing on `tmp.sizeLimit` or on a role with no Secret; a scraper that reads nothing; a pod evicted for `/tmp` | 192–194 |
| 73 | read each test or tool that runs `x dev --port 0` or `startRoles({ port: 0 })` and dials the sync node at the web port + 1: read `syncUrl` from the boot's answer | a refused connection to web + 1 | 195 |
| 74 | `x verify` | green, or a finding whose `fix:` is the edit | — |

### Entry by entry

Tier 0 — `@ultimat3/schema` (1–5), `@ultimat3/core` (6–16). Tier 1 — `@ultimat3/i18n` (17),
`@ultimat3/time` (18–21), `@ultimat3/db` (22–29), `@ultimat3/flags` (30–31), `@ultimat3/cache`
(32–33), `@ultimat3/seo` (34), `@ultimat3/storage` (35–42). Tier 4 — `@ultimat3/render` (43).
Tier 2 — `@ultimat3/entity` (44–46), `@ultimat3/policy` (47–49), `@ultimat3/http` (50–56). Tier 5 —
`@ultimat3/testing` (57). Tier 2 — `@ultimat3/auth` (58–67). Tier 5 —
`@ultimat3/testing` again (68). Tier 3 — `@ultimat3/query` (69–70), with `@ultimat3/mcp` (71). Tier 5 —
`@ultimat3/admin` (72). Tier 3 — `@ultimat3/action` (73–78). Tier 5 — `@ultimat3/cli` (79).
Tier 3 — `@ultimat3/jobs` (80–86). Tier 5 — `@ultimat3/cli` again (87). Tier 3 —
`@ultimat3/realtime` (88–96). Tier 2 — `@ultimat3/http` again (97). Tier 4 — `@ultimat3/render`
(98–101), `@ultimat3/pwa` (102), `@ultimat3/ui` (103–107). Tier 2 — `@ultimat3/http` again
(108–109). Tier 4 — `@ultimat3/mcp` (110–114), `@ultimat3/mail` (115–116), `@ultimat3/notify`
(117), `@ultimat3/manifest` (118–120), `@ultimat3/ai` (121–131). Tier 5 — `@ultimat3/testing`
(132–135), `@ultimat3/scraping` (136–145), `@ultimat3/admin` (146–154). Tier 1 —
`@ultimat3/seo` (155). Tier 2 — `@ultimat3/policy` (156). Tier 5 — `@ultimat3/cli` (157–170),
`@ultimat3/testing` (171). Tier 2 — `@ultimat3/http` (172–173). Tier 5 — `@ultimat3/cli`
(174–190), and again (191). Deploy — the chart, with `@ultimat3/cli`'s scaffold (192–195).
Tier 4 — `@ultimat3/render` (196). Tier 5 — `@ultimat3/cli` (197). Tier 0 — `@ultimat3/schema`
(198–199), `@ultimat3/core` (200–202).

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `t.date`, `isIsoDateTime`, `fromIso`, `timestamp()` columns, feed dates, `DateTime` | a fixture, seed, import or client sends a day its month does not have (`'2026-02-30'`, `'2026-04-31'`), month `00`/`13`, day `00`/`32`. Refused at validation; it used to roll over into the next month. Correct the date at its source |
| 2 | `t.url` | a value has a leading or trailing space or control character, or a tab, CR or LF anywhere. `value.trim()` before validating; an interior tab, CR or LF survives `.trim()` — strip or percent-encode it at the source. A stored row that already holds one fails the next time it is validated |
| 3 | `t.object`, `t.record`, `t.money` | you pass a `Map`, a `Date` or a class instance. Pass a plain object: `{ ...instance }`, `Object.fromEntries(map)`. Null-prototype objects are still accepted |
| 4 | `.default(v)` | `v` fails the schema it is declared on (`t.number.min(5).default(1)`). `X_SCHEMA_DEFAULT_INVALID` at the first import of the file; the cause quotes the rule. Edit the default, or relax the rule |
| 5 | HTTP query and form coercion | a client sends `0x10`, `0b11` or `0o17` for a number. It stays a string and fails as `expected a number`. Send decimal |
| 6 | `defineConfig` | `app.config.ts` or an overlay holds: an unknown `roles` entry, `jobs.backoff`, `database.driver` or `theme.defaultMode`; a non-boolean `database.ssl`, `realtime.enabled` or `ai.mcp.expose` (`'false'` from an env variable read as on — write `process.env.X === 'true'`); `auth.signInPath` with no leading `/` (`ai.mcp.path`, then also checked here, is deleted in 25.0.0); `cache.tiers: []`; an empty or non-string `jobs.queues` entry; one locale twice (`['EN', 'en']`); a section set to `null`. `X_CONFIG_INVALID` names each key |
| 7 | `LOG_LEVEL` | a deploy sets a value that is not `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent`, lower-case — `DEBUG` and `verbose` included. The process exits at import (`X_INVARIANT`); it used to log at `info`. Unset and empty are unchanged |
| 8 | `retry()`, `retryDecision()` | `attempts` can be `NaN`, infinite, negative or a fraction, or `timeBudgetMs` `NaN` or infinite — typically `Number(process.env.X)` on an unset variable. `X_INVARIANT` before the first try. Parse and default the value before passing it. `attempts: 0` still runs once |
| 9 | `createFlightGate` | `maxConcurrent` or `maxQueued` is `NaN`, infinite, negative or a fraction (`X_INVARIANT` at construction), or `maxConcurrent` is `0` and you expected callers to wait: each is refused with `X_FLIGHT_GATE_OVERLOADED` |
| 10 | `withChildContext({ signal })` | the child's work was meant to survive the request. The child's signal now aborts when the parent's does. Move that work to a job |
| 11 | redaction: logs, audit rows, the error monitor | a test, a log query or an audit reader expects the value of a field named like a credential — `currentPassword`, `mfaSecret`, `resetToken`, `recoveryCode`, `webhookSecret`, `passwordHash`, `tokenHash`, `keyHash`. It reads `[redacted]`. A name ending in `token` (`NPM_TOKEN`, `confirmationToken`), qualified key material (`privateKey`, `AWS_ACCESS_KEY_ID`) and a value embedding a credential (`connectionString`, `databaseUrl`) read `[redacted]` too. Ask `isRedactedKey('<name>')` for any other name. `idempotencyToken`, `continuationToken`, `maxTokens`, `cacheKey` and `code` are unchanged |
| 12 | the Sentry envelope | a monitor rule, alert or saved search reads an error's `meta` key at `extra.<key>`. It is `extra.meta.<key>`. `scope.extra` keys stay at `extra.<key>`, except `fix`, `docs`, `stack`, `requestId` and `actorId`, which the framework's own values now win |
| 13 | `OTEL_EXPORTER_OTLP_TRACES_HEADERS`, `OTEL_EXPORTER_OTLP_METRICS_HEADERS` | a deploy sets either one and also `OTEL_EXPORTER_OTLP_HEADERS`. The per-signal variable was ignored; it now replaces the generic one for that signal. Put every header the signal needs in it, or unset it |
| 14 | `OTEL_TRACES_SAMPLER=parentbased_always_on` | `OTEL_TRACES_SAMPLER_ARG` is also set. The ratio is ignored and every root is sampled. For a ratio: `OTEL_TRACES_SAMPLER=parentbased_traceidratio` |
| 15 | `hostDecision`, every `allowHosts` list | a `'*'` or `'*.suffix'` rule was how a request reached a loopback, private, link-local or metadata address literal. Add the exact rule: `allowHosts: ['*', '127.0.0.1']`. Hostnames are unaffected, including one that resolves inward |
| 16 | `ULTIMATE_CURSOR_SECRET` | a compose file or chart sets it to the empty string. Outside local development the boot is `X_CURSOR_SECRET_DEV`: `x secrets set ULTIMATE_CURSOR_SECRET`. Cursors issued under the empty key stop verifying — clients restart from page one |
| 17 | `t(key)` with no vars | a caller relied on the template coming back raw: a key whose message holds `{name}` or `{{`. It renders `⟦name⟧` and `{`. Pass the vars, or read the template with `t.raw(key)` |
| 18 | interval crons, `CronExpression` | a task with `*` or `*/n` in its minute or hour field must not run twice in a fall-back hour — make the body idempotent for that hour, or give it a fixed time. A hand-built `CronExpression` adds `wildcardTime` (TS2741) |
| 19 | cron expressions | one spells a name loosely (`mond`, `thurs`, `sept`) or has an extra `-` or `/` part (`1-5-7`, `1/2/3`). `X_CRON_INVALID` where the task is declared. Write `mon` or `monday`; write one range, one step |
| 20 | `formatRelative` | always: add `zone` (TS2741). A test that asserted on "tomorrow" / "in N days" re-reads its expectation — the count is midnights crossed in that zone |
| 21 | `addDaysInZone`, `formatDuration`, `formatDurationIso`, `plainDateUtc`, `addPlainDays`, `plainDateIn` | a computed argument can be a fraction, `NaN`, infinite, or a date outside years 0000–9999. `X_SCHEDULE_INVALID` or `X_INVARIANT` at the call. Round or default the number before passing it |
| 22 | `withTransaction` | a body catches a statement error and carries on. `X_DB_TRANSACTION_ABORTED`; it used to resolve with nothing stored. `await withTransaction(() => fallible()).catch(fallback)` around the statement, or rethrow |
| 23 | `X_DB_COMMIT_UNKNOWN`, `onRollback` | you retry on `X_DB_UNAVAILABLE` from a commit, or an `onRollback` undo had to run when the socket died mid-`COMMIT`. Neither list runs now. In a `psql "$DATABASE_URL"` session, select a row the transaction wrote; re-run only when it is absent |
| 24 | a nested `withTransaction(fn, options)` | it passes `isolation`, `readOnly: true`, `deferrable: true` or another `client` (`X_INVARIANT`). Move the first three to the outermost call; run the other client's work after the outer scope returns |
| 25 | sibling nested `withTransaction` scopes | a nested body awaits another scope under the same parent (`X_DB_SIBLING_SCOPE_TIMEOUT` after 30 s — it is a cycle), code relied on two siblings interleaving under `Promise.all`, or the first sibling runs longer than 30 s. Await them in sequence: `await withTransaction(first); await withTransaction(second)`. For a long first sibling pass `{ siblingWaitMs }`; `0` removes the deadline |
| 26 | `DriftKind`, the drift check | you `switch` over `DriftKind` exhaustively: add `case 'changed-primary-key':`. A table re-keyed by hand now fails the check; the finding's `fix:` is one `psql "$DATABASE_URL" -c '…'` command to run against that database, then `x db migrate` re-checks |
| 27 | `introspect()` | you compare `ColumnDescription.dataType` to `'numeric'`, `'ARRAY'` or `'USER-DEFINED'`, or assume every `IndexDescription.columns` entry is a column name. Compare to `numeric(12,2)`, `text[]`, the enum's name; skip entries in parentheses |
| 28 | `CatalogColumn.generated` from `@ultimat3/db/schema-dump` | you read it as a string. Read `generated.expression`; `generated.storage` says `stored` or `virtual` |
| 29 | the schema dump's `unrendered.sql` | the database holds extended statistics, forced row security, non-default column storage, an unpopulated materialized view, or a trigger on a partitioned table. `x db gen`, commit the directory |
| 30 | a temporary flag's `expiresAt` | it is not ISO-8601 (`'December 1, 2026'`, `'12/01/2026'`) or names a day its month lacks. `X_FLAG_EXPIRY_INVALID` at declaration. Write `'2026-12-01'` |
| 31 | `configureFlags({ reportEveryMs })` | the value can be `NaN`, infinite, negative or a fraction — `Number(process.env.X)` unset. `X_INVARIANT`. Parse and default it first; `0` is legal |
| 32 | `Surrogate-Key` / `Cache-Tag` from `cacheHeaders()` | a test asserts the header value, or a CDN rule parses it: each tagged response adds `e:<entity>`. After the deploy a collection bust misses edge copies cached before it until their `s-maxage` passes — purge the CDN once if that window matters |
| 33 | cache tags | a tag's entity or id holds whitespace or a comma. `X_CACHE_PURGE_FAILED` from `cacheHeaders()`, `surrogateKeys()` and the CDN tier's bust. Rename it in its `declareTags(...)` call |
| 34 | `responsiveImage()`, `usableWidths` | your image driver encodes AVIF and you relied on the default offering it: pass `{ formats: FORMAT_ORDER }`. A snapshot of `<picture>` markup loses its AVIF `<source>`. A source wider than 8192 gets `?w=8192` as its widest candidate. An intrinsic width that is `NaN`, zero or negative is `X_INVARIANT` |
| 35 | `promoteAttachment` | always: add `policy` (TS2741; `X_INVARIANT` from untyped code) — the `uploadPolicy()` the upload was granted under. An upload over `policy.maxBytes` is `X_STORAGE_TOO_LARGE` and stays under `pending/` |
| 36 | a hand-written `StorageDriver` | you ship one: add `stat(key): Promise<StorageObject \| undefined>` (TS2741) |
| 37 | `StorageListEntry.lastModified`, `StorageObject.lastModified` | you read it without a guard (TS18048), or relied on `sweepOrphans` deleting objects with no reported date. Handle `undefined` |
| 38 | `disk.get(key)` | an object can exceed the disk's `maxPutBytes` (10 MB unless set) — a presigned upload, a file written by another tool. `X_STORAGE_TOO_LARGE`. Use `disk.stream(key)`, or set `maxGetBytes` on the driver |
| 39 | stored image variants | always, if variants exist: keys are `<source key>@<transform>.<ext>` with the source's extension kept. Old-shape variants are orphaned; delete them with the commands below. A stored reference to a variant key is recomputed with `variantKey()` |
| 40 | `variantKey`, `fitDimensions` | a width or height can be `NaN`, zero, negative or a fraction (`X_INVARIANT`): round it first. A caller that relied on `contain` upscaling a small source gets the source's size |
| 41 | signed URLs on the local and memory disks | always: URLs minted before the deploy stop verifying (15 minutes by default) — a client retries with a fresh grant. A caller of `canonicalRequest` / `signConstraints` adds the base path: `signedUrlBasePath(baseUrl)` |
| 42 | upload policies | a policy allowed `video/mp4` and took AVIF, HEIC, MOV, M4A or 3GP under it. Add `image/avif`, `image/heic`, `video/quicktime`, `audio/mp4`, `video/3gpp` as needed |
| 43 | a route's `revalidate.tags` | a tag holds whitespace or a comma. `X_ROUTE_MODE_INVALID` at registration, naming the file. Rename the tag |
| 44 | a hand-built `Driver`, a hand-built `SealedMeta` | you ship or wrap an entity driver: add `transactor()` — a wrapper writes `transactor: () => inner.transactor()` (TS2741). A hand-built `SealedMeta` adds `plaintext`. A hand-built driver kept in a file under the app's own `packages/db/` moves the schema hash when it gains `transactor()`: `x verify` answers `X_DB_DRIFT`, and `x db gen "<name>"` re-records the hash and writes no migration |
| 45 | `dbDrift`, `ENTITY_ERROR_CODES` from `@ultimat3/entity` | you import `dbDrift` from entity: `import { dbDrift } from '@ultimat3/db'` (TS2305). A list built from `ENTITY_ERROR_CODES` no longer holds `X_DB_DRIFT` |
| 46 | `preload(relation)` | one page attaches more than 10,000 related rows. `X_INVARIANT_VIOLATED`; pass the bound the relation really has: `.preload('comments', { max: 50000 })`, or page the relation itself. The last `{ max }` stated on a chain wins. The refusal's `fix:` is `x entities show <entity> --json`; the edit is in its cause |
| 47 | `assertAllowed` | a `catch` or a test expects `X_FORBIDDEN` for a caller with no actor, or for a `denied(reason, code)` with the app's own code. It is `X_UNAUTHENTICATED`, or that code, as a `PolicyDenialError` |
| 48 | `HttpDenial.status`, `problem.status`, `problem.title` | you type either status as `403`, or assert on them: no actor is 401, and the title is the code's registered title. Type them `DenialStatus` |
| 49 | policy predicates, `definePolicy({ check })` | one returns something other than a boolean or a `PolicyDecision` — `{ allowed: 'yes' }`, an object from another library, nothing. It denies now. Return `true`, `false` or `denied(reason, code)` |
| 50 | `ctx.peer` | you read the client certificate identity behind a proxy. It is `null` until `configureHttp({ trustClientCertHeader: true })` — set it only where the proxy strips or overwrites `x-forwarded-client-cert` |
| 51 | anonymous `POST` / `PUT` / `PATCH` / `DELETE` from a browser | a page on another origin posts to this app without a session — an embedded sign-up form, a marketing site on its own domain. `X_CSRF_BLOCKED` (403). List the origin: `configureHttp({ cors: { origins: ['https://www.example.com'] } })`. Requests with no `Origin` and no `sec-fetch-site` are unaffected |
| 52 | repeated 401s | a client, probe or test sends many requests that fail `auth: 'required'` from one address: past `rateLimit.defaultBucket` they are 429 with `Retry-After`. Authenticate the probe, point it at `/healthz`, or raise the bucket |
| 53 | `/healthz`, `/readyz` bodies on the web role | a monitor off the box reads `buildId`, the in-flight count or the check names. It gets `{ state, ready, role }`. `configureHttp({ healthDetailPeers: ['loopback', 'private'] })`, or an exact address. Probes that read only the status need nothing. The sync role's routes are unchanged for now |
| 54 | `cache-control` set by a handler | it says `max-age=N`, `must-revalidate` or `proxy-revalidate` with no `private`: the response is rewritten as a shared-cache offer would be. For a per-user lifetime write `private, max-age=N` |
| 55 | request bodies | a client sends a non-empty body with no `content-type`. `X_BODY_INVALID` (422). Send `content-type: application/json`; a handler that wants raw bytes reads `bodyBytes()` |
| 56 | `defineHttpConfig` | an embedder relied on `HOSTNAME` to choose the bind address: pass `hostname`. A config with `buildId: null` and `BUILD_ID` set now runs with skew detection off |
| 57 | `E2eBrowser.close()`, `LaunchedBrowser.close()`, `CdpLaunchFailedError` | a test or script calls `close()` without `await`, or reads `closed`: `await browser.close()`. A hand-built `CdpLaunchFailedError` passes `{ executable, attempts }` |
| 58 | **operator action** — `x_users.mfa_secret` | any user has MFA enrolled. Do the three steps under the table, in order. Until `x auth seal-mfa` has run, each enrolled user gets `X_MFA_SECRET_UNSEALED` (500) at the second factor. App code that writes the secret calls `saveTotpSecret(auth, userId, secret)` |
| 59 | `x_auth_failures`, `x_auth_lockouts` | always, after the rollout completes: `x doctor` reports `X_FRAMEWORK_TABLE_ORPHANED`; run `psql "$DATABASE_URL" -c 'drop table if exists x_auth_failures'`. The new `x_auth_lockouts` columns are added at boot. Failure counts restart; live lockouts carry over |
| 60 | a custom `AuthLimiter` | you implement one: replace `assertAllowed` / `recordFailure` with `reserve(key)` and `refund(reservation)` (TS2741). A caller of either removed method calls `reserve` before the check and `refund` on success |
| 61 | `verifyApiKey`, `apiKeyActor` | you call either: read `.record` off the result and pass a store with `findUserById`. A key whose owner is disabled or gone stops working. A key issued with a `userId` that is not an `x_users` id: reissue it without `userId` |
| 62 | API key scopes | a key holds `*` or `<res>:*`, or more than its owner is granted: the extra scopes are dropped. `issueApiKey` with a wildcard is `X_CONFIG_INVALID` — list the scopes. Where users hold roles, pass `apiKeyResolver(store, { grantsOf })` or their keys resolve with no scopes |
| 63 | `X_MFA_REQUIRED` | a client or handler reads `meta.userId` to run the second factor. Read `meta.challenge` and call `completeMfa(auth, challenge, code)` within 5 minutes |
| 64 | `redeemRecoveryCode`, `mfaRequired`, `authNotImplemented` | you import any (TS2305). A recovery code goes to `completeMfa`; throw the challenge with `mfaChallengeRequired(auth, userId)` |
| 65 | a custom `AuthAdapter` | you ship one: implement the eight members TS2741 names. `BuiltinAdapter` and `MemoryAdapter` are the references |
| 66 | `BuiltinAdapter` write errors | you match `X_DB_UNIQUE_VIOLATION` on a user write. Match `X_AUTH_WRITE_FAILED` and read `meta.column` (`email`, `external_id`, `id`) |
| 67 | `oauthLogin` | neither `baseUrl` nor `APP_URL` is set. `X_ENV_MISSING` at the start leg: set `APP_URL` to the app's public origin |
| 68 | `E2eSession.offline()` | an e2e test toggles offline while a page refuses the script — a page mid-navigation, a crashed tab. `X_CDP_CALL_FAILED` where the call used to resolve and leave that page online. Wait for the page to settle, or close it, before `offline()` |
| 69 | `compareValues`, `compareRows`, `matchesFilter`, `isAfterKey` from `@ultimat3/query` | you wrote a custom `SqlSource` or matcher: delete `compareValues` (TS2305) and pass `kindsOf(shape.entity)` as the kinds argument of the other three (TS2554) |
| 70 | a read with `.limit()` | a client pages it past the limit with `.page()` / `?_first=` and a cursor. The listing now ends at the limit: the last page inside it answers `hasMore: false` and `nextCursor: null`. Drop the `.limit()` to page to the end. A cursor a client held across the deploy on a limited read is `X_CURSOR_INVALID` once — restart from the first page |
| 71 | the MCP tool of a `single: true` read | an agent, prompt or test reads `{ rows }` from it. It answers the row itself, or `X_NOT_FOUND`; its `outputSchema` is the row |
| 72 | `adminPermissions`, permissions declared by importing `@ultimat3/admin` | you import `adminPermissions` (TS2305), or your own closed permission set relies on the import having declared `admin:*` before `defineAdmin()` runs: add `...ADMIN_PERMISSIONS` to `definePermissions([...])` |
| 73 | `mutator({ … })` | always, for every mutator: add `idempotent: true` (TS2741; `X_MUTATOR_NOT_IDEMPOTENT` from untyped code). `x g mutator` writes it. Running more than one replica: `configureIdempotency({ scope: 'shared' })` |
| 74 | `openapi.json` | always, if the file is committed: the `Problem` schema gained `instance`, `requestId`, `issues`, `meta` and lost the `code` pattern. `x manifest`, commit. A generated client that validated `code` against the pattern regenerates |
| 75 | `packages/db/schema/` | always, if the dump is committed: `x_idempotency` gains `tx_bound`. `x db gen`, commit. The column itself is added at boot |
| 76 | an idempotent action inside `withTransaction` | a test or caller expects the idempotency record `settled` after a rollback: it is `in-flight`, and the key can be retried. A retry that overtakes a slow first attempt makes that attempt fail `X_IDEMPOTENCY_RESERVATION_LOST` (409) |
| 77 | `postgresIdempotencyStore` | you build the store yourself: add `origin: () => client` and `reclaimAfterMs: requestDeadlineMs` (TS2741). The framework's boot needs nothing |
| 78 | `cache.invalidates`, `bustAfterCommit` | a test reads the cache inside the transaction and expects the bust to have happened, or uses `bustAfterCommit`'s return value unguarded: it is `undefined` when deferred to the commit |
| 79 | the `manifest` step, `x manifest --check` | a script reads `X_MANIFEST_DRIFT` for a missing `x.manifest.json` — it is `X_MANIFEST_MISSING`; or relied on `contract-diff` to report a stale `openapi.json` — the `manifest` step does, as `X_MANIFEST_STALE` |
| 80 | a job whose worker can die mid-run | it declares `retry.attempts: 1`, or relied on being re-claimed after every lapse. A lease that lapses on the final attempt buries the row `dead` (`failed` with `retry.deadLetter: false`), `lastError` `LEASE_LAPSED_FINAL_ATTEMPT`. Raise `retry.attempts`; requeue a buried row with `x jobs retry <id>` |
| 81 | a custom `JobDriver`, `SchedulerState` or `Lease`; a caller of `SQL_CLAIM` / `SQL_SCHEDULER_FIRE` | you ship one: `claim` buries a final-attempt lapse and reports it through `onExhausted`, honouring `dropExhausted`; `fire` lands `watermarkMs`; `Lease` adds `abandon()`. `SQL_CLAIM` binds a fifth parameter and returns buried rows; `SQL_SCHEDULER_FIRE` binds `$4` |
| 82 | `cancel` on a finished job | a script or admin action cancels a `dead`, `failed`, `done` or `cancelled` job: `X_JOB_NOT_CANCELLABLE`. To remove a dead letter: `x jobs delete <id>` |
| 83 | step writes after a lapsed lease | a job body runs longer than its visibility timeout: its next `step` write is `X_JOB_LEASE_LOST`. Raise the job's visibility timeout or split the step. A custom `StepStore.put` accepts the second argument |
| 84 | `enqueue(..., { runId })` | you pass a `runId` that is not a lowercase uuid — an upper-case uuid, a slug, a number as text. `X_ID_INVALID` before anything is staged. Pass `crypto.randomUUID()`, or omit it |
| 85 | a custom `EventBus` / `EventLookup` | you ship one: `purgeExpired()` returns `Promise<number>` and rejects on failure; the lookup adds `now(): Promise<number>` (TS2741 / TS2322) |
| 86 | list cursors, `backfills.list({ runId })`, `retry.attempts` | a cursor's id is not a uuid (`X_JOB_PAGE_INVALID`), a ledger `runId` is not one (`X_ID_INVALID`), or `retry.attempts` is `Infinity` or a fraction. Take the cursor from the previous page; declare a whole number of attempts |
| 87 | a hand-built `RetentionStores`, a reader of `PurgeReport.swept` | you build the stores yourself: add `events` (TS2741). `swept` has a sixth entry, `x_job_events` — read it by name, not by position |
| 88 | **operator action** — the sync websocket's origin rule | always, where `APP_URL` is set on the `sync` role or `allowedOrigins` is passed: a declared origin is the whole allow-list, so it must be the origin the pages are served on. Otherwise every socket is `403 X_SOCKET_ORIGIN_REFUSED`; its `fix:` is an `export APP_URL=…`. Up to 33.4 it holds the origin that asked, which may be anybody's: put your own pages' origin there, as the `fix:` says from 33.5 on. Compose requires `APP_URL` on `sync`; the Helm chart sets it from `ingress.host`; `x dev` adds its own web origin to the list. Undeclared, the node admits the origin it was reached on. A hand-built `SocketOriginRefusedError` passes `{ reason, asked, admitted }` |
| 89 | **operator action** — channels declared with params | the app declares one: `x db gen "replica identity full"`, then `x db migrate`. Until then deletes on those channels are not announced, and the replicator logs `replication.channel_identity_partial` |
| 90 | **operator action** — the replication connection | the server asks the replication role for a cleartext or md5 password and the URL's `sslmode` is `prefer` (the default) or `allow`: `X_REPLICATION_FAILED`. Append `?sslmode=verify-full` (or `verify-ca`), move the role to scram-sha-256, or state `?sslmode=disable`. `require` also connects, but verifies no certificate — it protects the password from a passive listener only |
| 91 | `parseEnvelope`, `parseChange`, the bus wire | you read change rows off the bus: `timestamp()` columns are `Date`, `bytes()` columns `Uint8Array` (base64 on the wire). A fleet with `replicator` and `sync` on different majors does not interoperate — deploy both together |
| 92 | a custom `Transport`, `AdvisoryLock`, `ChangeFeed`, `UpgradeTarget`, `UpgradeDeps` | you ship one: add `Transport.onReconnect(listener)`, `AdvisoryLock.onLost(listener)` and `AdvisoryLock.abandon()`, `ChangeFeed.abandon()`, `requestIP(request)`, `healthDetailPeers` (TS2741). `abandon()` is synchronous and writes no goodbye |
| 93 | `/healthz`, `/readyz` bodies on the sync role | a monitor off the box, or any reader whose request carries `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP` or `Via`, reads more than `{ state, ready, role }`. List the reader in `healthDetailPeers` and reach the node directly. Status codes are unchanged |
| 94 | channel guards and subscribes | a subscriber with no actor sat on a channel that declares `row`, or a guard throws a tenancy refusal: the seat is denied (`X_TOPIC_FORBIDDEN`). A guard that throws anything else suspends the seat until a later pass. A channel param value over 128 characters is refused, and a socket holding `maxTopicsPerSocket` latched denials gets no new topic |
| 95 | the offline queue | a write is queued, in flight or being flushed while the principal changes — sign-out, switch of org. It rejects with `X_OFFLINE_QUEUE_ABANDONED` and is not sent. Handle the rejection as any outbox refusal; `useMutation` already rolls its optimistic row back. Not covered: the server does not bind a replayed write to its principal — see [Known gaps](Known-Gaps) |
| 96 | decoded `records.adopt` / `records.remove` / channel `params` | you call `.hasOwnProperty(…)` or rely on `Object.prototype` members on them: use `Object.hasOwn(value, key)` |
| 97 | a catch-all route (`/docs/*path`) | a test or client expects a 404 at the bare prefix (`/docs`, `/docs/`), or the handler assumes a non-empty rest: it is reached with `path: ''`. Handle `path === ''`, or declare a static `/docs`, which still wins the prefix |
| 98 | `revalidate: { ttl }` | an `isr` route's only trigger is a zero-length string — `'0s'`, `'0ms'`, `'0m'`. `X_ROUTE_MODE_INVALID` at registration; the page never expired. Write a positive `ttl`, or `tags`. `parseTtlMs('0s')` is `null` |
| 99 | `NativeReason` | you `switch` over it exhaustively: add `case 'unparsable':` — an `href` or form action no URL parses, left to the browser |
| 100 | CSS modules (`*.module.css`, `*.module.scss`) | always, after a rebuild: every scoped class name changes once — the suffix hashes the compiled CSS. A snapshot holding one updates. An escaped class (`.w-1\.5`) is one key, `styles['w-1.5']`; it was `styles['w-1']`. A word in a declaration or comment (`local(Inter.Regular)`) is no longer a key of `classes` |
| 101 | `CompiledPattern.specificity`, `compilePattern` | you store or compare against a number: it is a positional rank, every value changed, higher still wins — compare two patterns' `specificity`. The regex now also matches a catch-all's bare prefix and a percent-encoded literal |
| 102 | push notification `url` | a sender links a tap to another host or a non-http scheme: the app root opens instead. Link to a page of the app. Only an app handing `generateServiceWorker` a `vapid` key emits the handler |
| 103 | a hand-built `ThemeEnv` | you build one — a test fake, a server env: add `current()` (the document's `data-theme`) and `appDefault()` (its `data-theme-default`), TS2741. A fake that answers `null` for both keeps the OS rule; a wrapper spreads `browserThemeEnv()` |
| 104 | `clearTheme()`, `watchOsTheme()`, `resolveTheme()`, `ThemeToggle` | `theme.defaultMode` is `'light'` or `'dark'` and a user or test expected "System" or an OS change to follow the OS: it returns to that mode and ignores the OS. Set `defaultMode: 'system'` for an OS-following app. A `ThemeEnv` that overrode `prefersDark` with the booted theme — the `bootedEnv()` an `x new` app carries in `apps/web/shared/theme-toggle.island.tsx` — must drop it: under `'system'` it freezes the OS answer at mount. Delete it and render `<ThemeToggle mode="toggle" />` with no `env` |
| 105 | `THEME_INLINE_SCRIPT`, `themeInlineScriptTag`, `themeInlineScriptHash`, `themeInlineScriptCspSource` | you import any (TS2305). Delete the import, the hand-inlined `<script>` and its `sha256-…` in `script-src`; the boot already inlines `themeScript` and admits its hash |
| 106 | `Popover`'s `trigger` | the callback annotates `'aria-controls': string`, or hands it to a prop typed `string` (TS2322). It is `string \| undefined`, absent while closed; spread the control object, or widen the type |
| 107 | `Dropzone`, `FileInput` | a server, an e2e test or a handler expects to receive a file the control refused by `accept`, `maxBytes` or `maxFiles`: the input holds only accepted files, and a pick that refused everything empties it — a `required` control then blocks the submit. Read the refusal from the `onSelect` selection's `rejected` |
| 108 | a hand-written `RateLimitStore` or `RateLimiter` | you ship one: add `peek` (TS2741). A store answers `peek(key, bucket, nowMs)` from the state it keeps — `rateLimitPeek(bucket, refilledTokens(bucket, stored, lastMs, nowMs))`, or `rateLimitPeek(bucket, bucket.capacity)` for a key it holds nothing for — and writes nothing. A limiter forwards `peek(key, bucketName)` to its store |
| 109 | `auth: 'required'` routes behind one address | a probe, a test or a client sends failing credentials from an address others share. Once `rateLimit.defaultBucket` under `unauthenticated\|ip:<address>` is spent, every request from that address to a required route is `429 X_RATE_LIMITED` until it refills — a valid credential included, signed-in users behind the same NAT included. Point the probe at `/healthz`, authenticate it, give it its own address, or raise the bucket |
| 110 | MCP error text from `defineAppMcp` (`errorAudience: 'caller'`) | an agent, prompt or test reads the `cause` of a 5xx code core's `hasPublicCause` does not list — `X_DB_STATEMENT_FAILED` above all. It reads a fixed sentence pointing at the logs, and `fix: x errors explain <CODE> --json` unless the error carries a `callerFix`; `resources/read` error data likewise. Read the cause in the log line or the error monitor. `createMcpServer` defaults to `'developer'` and is unchanged |
| 111 | `db.query` | an agent's query quotes an identifier as `U&"…"`, or calls `query_to_xml*`, `cursor_to_xml*`, `table_to_xml*`, `schema_to_xml*`, `database_to_xml*`, `ts_stat`, `ts_rewrite` or `pg_import_*`: `X_MCP_QUERY_REJECTED`. Spell the identifier plainly; run the inner statement as the query |
| 112 | `surface: 'meta'` and a hand-registered tool | the tool omits `destructive` and writes: it is listed as `query`, was `action`. Declare `destructive: true` |
| 113 | `manage_resource` list calls | a call passes an optional input key the query's `listParams` leaves out (`includeDeleted`, `status_in`): an `isError` result carrying `X_INPUT_INVALID`. Add it to `mcp.listParams`, or call the query's own tool. Required input keys are still admitted |
| 114 | the MCP endpoint, `mcpHttpRoute`, `x mcp serve --transport http` | a client sends missing or wrong bearer tokens from an address an agent also uses: past 20 failures a minute the address is `429 X_MCP_RATE_LIMITED` before `resolveToken` runs, a right token included. Set `rateLimits: { read, write, unauthenticated: <n> }` on `defineAppMcp` or `mcpHttpRoute`. A host of its own that calls `route.handle(request)` without `{ address }` is not metered |
| 115 | `send()` inside `withTransaction` | a handler relied on the mail going out though the transaction rolled back, or a test reads the queue before the commit: the `mail.send` job is staged and published after `COMMIT`, and a rollback sends nothing. A facade installed with `mode: 'required'` refuses a `send()` outside a transaction (`X_OUTBOX_NO_TX`) — wrap the call in a transaction, or pass `{ sync: true }` |
| 116 | mail recipients, `unsubscribeUrl`, the `mail.send` job | a `to`, `cc`, `bcc` or `replyTo` holds a control character, `<`/`>` in the mailbox, or a non-ASCII mailbox: `X_MAIL_ADDRESS_INVALID` at `send()` on every driver — Resend and memory delivered it. Write the domain as punycode; a non-ASCII local part needs another mailbox. An unparseable `unsubscribeUrl` is `X_VALIDATION_FAILED`. Always, where `x.manifest.json` is committed and the app sends mail: `contract-diff` reports `jobs.mail.send.input` until `x manifest` |
| 117 | `packages/db/schema/` | always, if the dump is committed: the boot creates `x_notify_digests` and its indexes. `x db gen`, commit |
| 118 | `x.manifest.json` | always, if the file is committed: every query gains `input`. `x manifest`, commit. The first diff against a file without it reports no change |
| 119 | manifest facts | a declaration publishes `NaN`, `Infinity` or `-0` — a budget, a rate limit, a retry count read from an unset variable: `X_MANIFEST_FACT_INVALID` at `x manifest`, naming `meta.path`. Replace `-0` with `0`, and `NaN` or `Infinity` with a finite number |
| 120 | an entity column's default | a release drops the default of a NOT NULL column: `contract-diff` reports `…hasDefault` as breaking, so the gate is `X_MANIFEST_BREAKING` without a major bump. Keep the default, or bump the major in `package.json` |
| 121 | a hand-written `BudgetStore` | you ship one: add `take(key, tokens, limit)` (TS2741) — add `tokens` only when the total stays at or under `limit`, in one atomic step on the store (a Redis `EVAL`, one conditional `update`), answering `{ taken, spent }` with `spent` read before the take. Never `spent` then `add`: that pair is the race. Another answer is `X_INVARIANT` at the reservation |
| 122 | a hand-written or wrapping `Gateway` | you ship one: implement `callLedger(keys: BudgetKeys)` (TS2741), or pass keys at a `callLedger()` call (TS2554). A wrapper forwards `keys` to the wrapped gateway's |
| 123 | `createGateway({ budget: { actor, org } })` | the ceiling is declared: every `llm()`, `agent()` and hive member with no `scope()` open counts against `actor:<kind>:<id>` and `org:<orgId>` of its caller, so a caller past it is `X_AI_BUDGET_EXCEEDED` where the call ran. Every anonymous caller is one counter. Raise the ceiling or drop it; key each `gateway.scope()` with `budgetKeysFor(actor)` so a scoped and an unscoped call of one actor share a counter. A hive's members also run under the gateway's `request` ceiling now |
| 124 | `agent()` tool failures | the model, a prompt or a test reads the cause of a tool's 5xx code that core's `hasPublicCause` does not list — an app code with no `registerErrorStatus` row counts as 500. It reads `CODE: ` and a fixed sentence, plus a declared `callerFix`. Give a refusal the model should act on a 4xx (`registerErrorStatus({ X_ORDER_LOCKED: 409 })`) or `registerProblemMeta({ X_ORDER_LOCKED: { publicCause: true } })` |
| 125 | `fnv1a` | you import it from `@ultimat3/ai` (TS2305). Use core's `fingerprint`; a 32-bit number is `Number.parseInt(fingerprint(text).slice(0, 8), 16)` |
| 126 | `HashEmbedder` | a vector store, a seeded database or a fixture holds vectors it wrote, or a test pins a ranking or a vector: every vector changes. Re-run `indexDocument` over each document; update the snapshot |
| 127 | an OpenAI-format `finish_reason` | a provider, fake or recorded fixture sends one this build does not know: it reads `max_tokens`, was `end_turn` (or no finish, streamed). An answer that also fails its schema is `X_LLM_TRUNCATED` with no repair turn; `.stream()` throws it. Send `stop` from a fake |
| 128 | vector reads in an org's request | a `search`, `searchText` or `hybrid` runs on a store with no tenant bound — no `scope`, or an `allow` list alone — while the ambient actor has an `orgId`: `X_VECTOR_UNSCOPED` (500). `store.scoped({ tenant: ctx.actor.orgId })`; a deliberate cross-tenant read opens the store with `scope: UNSCOPED` or calls `.scoped(UNSCOPED)`. A comparison against `UNSCOPED`'s old `{}` fails — it is `{ crossTenant: true }` |
| 129 | a hand-written `VectorStore` | you ship one: add `prune(filter, keep)` (TS2741) — delete every in-scope row `filter` matches except the ids in `keep` |
| 130 | `chunk()` metadata | a caller passes its own `metadata.source`: it is overwritten with the document id, the key `indexDocument` prunes by. Store the value under another key |
| 131 | `numericTolerance` | the bound is `NaN`, infinite or negative — often read from an unset variable: `X_INVARIANT` where it is called. Pass a finite bound of at least 0; `0` is exact match |
| 132 | `describeApp`'s `app()` | a test reads it while the `describe` block registers, before `beforeAll`, and asserts `toBeInstanceOf(ReferenceError)`: it is `X_TEST_APP_NOT_BOOTED`. Assert `toBeUltimateError('X_TEST_APP_NOT_BOOTED')`, or read `app()` inside a `test` body |
| 133 | `assertDeterministic` | a test relied on two results differing only in key order failing `X_TEST_NONDETERMINISTIC`: it passes. Results compare by core's `canonicalJson`; a BigInt, Date or Map result compares instead of throwing `TypeError`, a cyclic one by `Bun.deepEquals`. A top-level `undefined`, function or symbol compares by its type: `undefined` then `null` is `X_TEST_NONDETERMINISTIC`. Assert the order itself |
| 134 | `frozenClock(now, body)` | a test counts `onClockMoved` announcements: each call adds two, entering and restoring, so frozen-scheduler lease renewals fire inside and after the body. A listener that throws on entry rejects the call, the body does not run, and the earlier instant is restored. Update the count |
| 135 | `mountIsland` | a test relied on module state carrying from one mount to the next: each mount loads from its own directory, a fresh module instance. Set the state up in each mount |
| 136 | `localBrowser({ options: { args } })` | `args` holds `--proxy-server`, `--proxy-bypass-list`, `--proxy-pac-url`, `--proxy-auto-detect` or `--no-proxy-server` (`-` or `--`, any case), or is not a list of strings: `X_SCRAPE_LAUNCH_ARGS_INVALID` before anything launches, exit configured or not. Set the exit with `localBrowser({ proxy })` or `scrape({ egress })`; the caller's other args are kept and the exit appended after them |
| 137 | `CdpBrowserLike.target()` | you ship a launcher or a test double that hands back a browser without it (TS2741): add `target()` answering `{ createCDPSession() }`, whose session has `send` and `on` (`CdpBrowserSessionLike`). Puppeteer has it. A browser that refuses browser-level `Fetch.enable` fails `open()` with `X_SCRAPE_BROWSER_UNREACHABLE` |
| 138 | a CDP browser with no `cookies()` or `setCookie()` | `session()` on it, or `restore()` of a session holding cookies: `X_NOT_IMPLEMENTED`, was an empty jar or dropped cookies. Use a puppeteer-core that exposes both, or set `auth: { reuse: false }` on the `scrape()` definition |
| 139 | `burnSession(plan, seen)` | you call it with one argument (TS2554): pass `recordVersion(restored)`, the version of the record the run used. A record another run saved since is kept. A hand-written `ScrapeSessionStore` keeps the new optional `SessionState.version` it is handed. A refused login now also tombstones over a record the run found but did not reuse (`reuse: false`, past `maxAge`) |
| 140 | `expect.maxDrop` | the value is `1` or above (`50` for 50%) or negative: `X_INVARIANT` at `scrape()`. Write a fraction in `[0, 1)` — `0.5` |
| 141 | `urlSecretValues`, `redactSecrets` | a log, artifact or snapshot expected every query value and the whole path concealed: only credential-shaped ones are — a query key whose words (split on `_`, `-`, `.`, camelCase) include a credential word (`apiKey` does, `keyboard` does not), a 16+ character value mixing letters and digits, or the id after `/devtools/<browser\|page>/`. `redactSecrets` also redacts each secret's percent-encoded (hex in either case), form-encoded and HTML-escaped spellings. Update the snapshot |
| 142 | headers on the HTTP leg | a declared header shares a name with the session's in another case and a request relied on the two being joined (`BrowserUA, Mine`): the declared one replaces it. Declare the whole value |
| 143 | `allowHosts` wildcards on the HTTP leg and the robots read | a host admitted only by a wildcard resolves to an address that is not public: `X_SCRAPE_HOST_BLOCKED`, and the connection is pinned to the approved address. Add an exact rule for the internal host. Exact rules and proxied runs are unchanged; the browser leg is not pinned |
| 144 | the robots read, `createRobotsGate`, `robotsFetcher` | a site's `robots.txt` redirects more than 5 times, or to a host off `allowHosts` — every hop screened, the first included — or, on a gate built by hand with no `allowHosts`, to any hostname other than the starting one (a subdomain included; a scheme upgrade, its port change and a moved path are followed): the hop is never requested and the read is "no robots", so no rule applies. List the host it redirects to; pass `allowHosts` to a gate built by hand. A `scrape()` run always passes its own |
| 145 | `X_SCRAPE_FIXTURE_STALE` | a recorded fixture's `recordedAt` is not a date and `maxAgeMs` is set: the recording is stale, was fresh. Re-record it |
| 146 | `KeysetBound.value`, `AdminCursor.value` | you ship an `AdminRepo` whose `list` reads `keyset.value` as a string (TS2345 / TS18047): it is `string \| null`, `null` for a NULL sort value, was `''`. NULL sorts as the largest value — last ascending, first descending |
| 147 | the admin edit form, `_version` | a script, a test or a hand-built page posts an edit without the `_version` the form rendered, or after the row changed: `409`, nothing written, a `failed` entry with `admin.error.row-changed`. Post `rowVersion(row)` of the row the edit was made against. `adminUpdate` with no `version` — MCP, a script — is unchanged |
| 148 | `AdminFormProps.version` | you render `AdminForm` yourself (TS2741): pass `rowVersion(row)` for an edit, `null` for a create |
| 149 | `CrudResult` | a `switch` over `kind` is exhaustive: handle `'stale'` — `row` as it is now, `version`, `audit` — which `adminUpdate(…, { version })` answers when the version no longer matches |
| 150 | create and update policies | a rule reads the subject's `input`: an admin create or update is decided again after validation with the written values as `input` (an update beside `row`), so the rule now fires there. A write it refuses is denied and audited as one |
| 151 | `/admin/audit`, a row's history card | an actor with an `orgId` — a test, an operator — expected another org's entries: only its own org's are listed. An actor with no `orgId` still reads every tenant's |
| 152 | an admin action, a set-based `matching` call, a queued batch | a test expects the work to stay written when its audit entry cannot be: on `postgresAuditLog` the work rolls back with the entry, and the log holds one `failed` entry. A queued batch's id is derived from its content, so a retry dedupes onto chunks still live |
| 153 | `?scope=*`, `listHref({ scope: null })` | a list scope is declared as `*`: `X_ADMIN_FILTER_INVALID`, rename it. `listHref({ scope: null })` writes `?scope=*` and opens every row; it opened the default scope |
| 154 | admin list filters | a link or bookmark sends a number filter as a blank, hex (`0x10`), an exponent (`1e3`) or `Infinity`, or a date the calendar lacks (`2026-02-30`): `X_ADMIN_FILTER_INVALID`. Send a decimal or a real day |
| 155 | split sitemap parts | a CDN, an object store, a search console or a link holds `/sitemap-<n>.xml`: the parts are `/sitemaps/<n>.xml` (`SITEMAP_PARTS_DIR`), served by the web role, the index unchanged at `/sitemap.xml`. Rebuild, upload `sitemaps/`, delete or redirect the old files, re-submit the index |
| 156 | `restorePermissions(names, declaredAt)` | you call it with one argument (TS2554): capture `permissionDeclarationSites()` with `knownPermissions()` and pass both back. The one-argument call restored names with no declaration site, which the `policy` step never judges — `X_PERMISSION_BORROWED` was silently off for them. Pass `{}` only when you mean no provenance |
| 157 | `x build --target static --out <dir>` | the directory exists, is not empty and holds no `.x-export`: `X_BUILD_OUT_UNSAFE`, was deleted. An `--out` that is the app root or holds it is `X_BUILD_OUT_UNSAFE`, was `X_CLI_BAD_FLAG`. Empty it once or build to `.x/static` (exempt); every build writes the marker |
| 158 | a static build | a module of the app fails to import: `X_BUILD_FAILED`, the last export left as it was; the build succeeded without that page. `x verify --only manifest --json` lists each module |
| 159 | `x build` flags | `--tag` off the docker target, `--out` on it, or any of `--tag`, `--out`, `--no-preflight` on prebuilt: `X_CLI_BAD_FLAG`, was ignored. Drop the flag |
| 160 | `x g --dry-run` | a script reads `ok` or `data.files`: `ok: false` with the real run's conflicts, and `data.files` lists only what would be written |
| 161 | `x g` and `apps/web/api/index.ts` | the primitive's camelCased file name is already bound in the index — another feature's module, `api`, `defineApi`, `health`: `X_GENERATE_CONFLICT` before anything is written. Run the `fix:` — the same command under a feature-prefixed name |
| 162 | `x g` names | a plural `resource` or `entity` name, a non-ASCII letter, or a name whose type the generated code uses (`promise`, `omit`, `partial`, `row`): `X_CLI_BAD_FLAG`. Run the `fix:` — `x g resource post`, `x g entity uber`, `x g resource promise-resource` |
| 163 | `x affected`, `x test --affected` | a CI job relies on a change under `scripts/`, `guards/`, `bin/` or to `tsconfig.base.json` selecting nothing: any non-doc path no workspace owns is root-wide — every workspace, every test file |
| 164 | test discovery | an app has a directory named `build`, `examples` or `dummy` below its root: its tests run under `x test` and on the gate's steps, `live` and `e2e` included, and may fail. Fix them; only the root's are skipped |
| 165 | `filesize`, `errors`, `i18n` | a `guards/*.ts`, `apps/*/server.ts` or `apps/*/prerender.ts` is over 500 lines or has a `fix:` that is not one runnable command: the gate fails. Split it or make the fix a command. The `i18n` step no longer reads `guards/` |
| 166 | `/robots.txt`, `/sitemap.xml`, `/sitemaps/<n>.xml` on a running web role | a test or an operator expects a change to the app's routes or SEO settings on the next request: each origin's answer is kept an hour, 8 origins at most. Restart the process |
| 167 | `x new`'s `solid-js` | a fresh scaffold pins `1.9.15`, was `1.9.14`. An existing app moves its pin by hand |
| 168 | `x new`'s app `typecheck` scripts | a fresh scaffold's `apps/web` and `apps/admin` run `tsc --noEmit -p ../../tsconfig.json`, the root program: slower, and it reports a type error another workspace's declaration causes. An existing app keeps its scripts until it changes them |
| 169 | the `policy` step | an app action, query or route guard requires a permission only a package declared — `defineAdmin()`'s `<entity>:read\|write\|delete`: `X_PERMISSION_BORROWED`. Add the name to the app's own `definePermissions([...])`; the finding names the file |
| 170 | the `drift` step | a params channel's `records` table or a live query's `subscribes:` table needs `REPLICA IDENTITY FULL` and no migration records it: `X_DB_SCHEMA_UNMIGRATED`. `x db gen "record replica identity full"`, then `x db migrate`. A `subscribes:` name no entity declares is `X_QUERY_SUBSCRIBES_UNKNOWN` |
| 171 | `ProcessRegistrySnapshot` | you build one by hand (TS2741): add `permissionSites` — `permissionDeclarationSites()`, or `{}` |
| 172 | a handler's own `content-security-policy` | a handler sets one — to loosen the app's, or a test reads the header: it is kept and the app's is added beside it, both enforced. Loosen through `security.csp.extend`; read both policies in the test. The report-only header follows the same rule |
| 173 | the `fix:` of `X_ROUTE_NOT_FOUND`, the duplicate-route and mount-conflict errors | a monitor, script or test matches `x routes list --json`: it reads `x routes --json`. Codes unchanged |
| 174 | a serving role's boot, `ROLE=migrate` | a deploy starts `web`, `sync`, `worker`, `scheduler` or `replicator` on an external `DATABASE_URL` before `ROLE=migrate` ran this build, or never runs it: `X_FRAMEWORK_SCHEMA_UNAPPLIED`, the pod refuses to boot. Run `ROLE=migrate` (`x db migrate`) first — the shipped chart's hook and `docker-compose.prod.yml` already do. An embedded database applies its own |
| 175 | `TRUSTED_PROXY_HOPS` | a malformed value: `X_TRUSTED_PROXY_HOPS_INVALID`, was `X_PORT_INVALID`. Write decimal digits, 1 to 64; repoint an alert on the old code |
| 176 | `PORT`, `METRICS_PORT`, `ROLE` | a port written `0x1F90`, `8e3` or `+80`: `X_PORT_INVALID`, was read as a number. Write decimal digits. A blank `ROLE` now boots `web`, where it was refused |
| 177 | `/_storage`, `/media` | a link opens an uploaded file that is not a raster image, audio or video — PDF, SVG, HTML, XML — in a tab: it downloads, with `content-security-policy: sandbox`. Embed images, audio and video as before; link to a viewer page for the rest |
| 178 | `worker`, `scheduler`, `replicator` on SIGTERM | a process relied on `drain.readinessGraceMs` before it stopped claiming: it stops at once. `web` and `sync` keep the grace |
| 179 | the replicator's readiness, the chart | an alert reads a not-ready replicator as an outage, or a chart was written by `x new`: the replicator is ready only while its stream runs (`/readyz?deep=1` on the metrics port), and its metrics Services publish not-ready addresses. Copy the two edits from `docker/helm/templates/_helpers.tpl` and `service.yaml` into a scaffolded chart |
| 180 | `x help <name>` | a script asks for a name no command has: `X_CLI_UNKNOWN_COMMAND`, exit 1 — was the catalogue and 0. Use the name the fix names |
| 181 | `x i18n add`, `x i18n sync`, `x db seed`, `x db backfill` | a run reports a finding — an app module that will not import, included: exit 1, was 0. Fix the module the finding names |
| 182 | `x doctor`, `DoctorProbe` | `PORT` is set and `--port` is not: the probe reads `PORT`, was always 3000. A loopback `APP_URL` on another port is `X_APP_URL_PORT_MISMATCH`, a malformed one `X_CONFIG_INVALID`. A hand-built `DoctorProbe` adds `appUrl: string \| undefined` (TS2741) |
| 183 | the `/_x` dev dashboard | a script runs `GET /_x/db?sql=`, posts from another origin, or reaches `x dev` under a Host that is not loopback: `405 X_METHOD_NOT_ALLOWED`, `X_CSRF_BLOCKED`, `421 X_DEV_HOST_REFUSED`. `curl -sS -H 'accept: application/json' --data-urlencode 'sql=select 1' http://localhost:3000/_x/db` |
| 184 | `x jobs show\|retry\|cancel\|rm\|promote <id>` | the id is not a uuid: `X_JOB_UNKNOWN`, was `X_DB_STATEMENT_FAILED` on Postgres. Pass the job's id |
| 185 | `x shot --out <relative path>` | a script ran it outside the app root: the file lands relative to the cwd, was the app root. Pass the path from where you run it |
| 186 | `x dev`'s `X_PORT_IN_USE` | a script parses the fix: it suggests `--port N+2`, was `N+1` |
| 187 | `x verify merge` | a part's step has no numeric `durationMs` or malformed findings: `X_VERIFY_MERGE_INPUT`. Sharded `files` that repeat a file or do not hash to `corpusHash`: red. Shard every job by one rule — all with `--timings`, or none |
| 188 | MCP `tests.run` | an agent or test read `failed: 0` from a run with an error outside any test, or a non-zero exit: each counts as a failure |
| 189 | `x mcp serve --transport http` | the port is taken: `X_PORT_IN_USE`, with a neighbouring port as the fix, was `X_CLI_UNEXPECTED` |
| 190 | `x routes` | a script passes a word — `x routes list --json`: `X_CLI_UNKNOWN_COMMAND`, exit 1. `x routes --json`, `--surface <s>` to filter |
| 191 | `checkErrorCodesThrown` (`@ultimat3/cli`) | a repository of your own calls it and relied on a reference row saying "not thrown" or "thrown by nothing" to waive a code: the code is `X_ERROR_CODE_UNTHROWN`. Pass the retired codes as the third argument — `checkErrorCodesThrown(root, page, new Set(['X_MY_RETIRED']))`; it defaults to this repository's `UNTHROWN_CODES`. A listed code that is constructed again is `X_ERROR_CODE_UNTHROWN_STALE` |
| 192 | the chart's NetworkPolicy | the cluster's CNI enforces policies and something outside the cluster scrapes `/metrics`, or reaches a port other than `http`: refused. List the scraper in `networkPolicy.metricsFrom`, narrow `networkPolicy.httpFrom` to the ingress controller if you want, or set `networkPolicy.enabled: false` |
| 193 | `tmp.sizeLimit` | a role writes more than 512Mi to `/tmp`: the pod is evicted. A values file that drops `tmp.sizeLimit` does not render. Raise it per your measurement |
| 194 | `existingSecret`, `roles.<role>.existingSecret` | the release-wide `existingSecret` is empty and a role names none of its own: `helm template` fails naming the role. Set one or the other for every role; the migrate Job reads `migrate.existingSecret` |
| 195 | the sync listener at port 0 | a test or tool runs `x dev --port 0`, `startRoles({ port: 0 })` or a scratch server and dials the web port + 1: the sync node is on its own kernel-chosen port. Read `syncUrl` from the boot's answer; pages dial `/_x/sync` on their own origin and are unaffected |
| 196 | `budget.lcp` on `defineRoute` | a route declares `lcp`: a type error, and `X_ROUTE_MODE_INVALID` at `registerRoute`. Delete it from every `budget: { … }`. A reader of `lcp` in `x routes --json`, of `budget.lcp` in `x.manifest.json` or of `lcpMs` in `.x/build-stats.json` drops it |
| 197 | `x test --worker I` | a script passes it: `X_CLI_BAD_FLAG`, exit 1. `x verify --only unit --shard i/n` |
| 198 | `toWireSchema`, `toOutputSchema` (`@ultimat3/mcp`), `mcpSchemaOf` (`@ultimat3/action`), `toMcpInputSchema` (`@ultimat3/schema`) | you import one: not exported. `import { toWireSchema, toWireOutputSchema } from '@ultimat3/schema'`; for a full draft-07 document `toJsonSchema(s, { dialect: 'draft-07', includeDialect: false })` |
| 199 | a tool schema: `.tool().inputSchema`, `@ultimat3/ai`'s `JsonSchema` | you read `format` off it, or build a `ProjectableAction` with `additionalProperties: <schema>`: no `format` is published, and `additionalProperties` is a boolean — write `true`. The action's parse still enforces the format |
| 200 | `defineConfig`'s `name` | the config is JavaScript or untyped and has no string `name`: `X_CONFIG_INVALID` at load. `defineConfig({ name: 'my-app', … })` |
| 201 | `storageNotImplemented`, `dbNotImplemented`, `scrapeNotImplemented`, `JobsNotImplementedError`, `CliNotImplementedError`, `NotImplementedError` (`@ultimat3/pwa`, `@ultimat3/realtime`) | you import one, or catch `X_NOT_IMPLEMENTED` as `instanceof StorageError` or another package base: not exported, and no longer an instance. `import { NotImplementedError } from '@ultimat3/core'`, or match `err.code === 'X_NOT_IMPLEMENTED'` |
| 202 | `readCookie` (`@ultimat3/auth`), `escapeAttribute` (`@ultimat3/seo`) | you import one: not exported. `import { escapeHtml, readCookie } from '@ultimat3/core'` |

Entry 58, **the one step an operator must not skip.** A deployment with MFA-enrolled users:

| Order | Do | Until it is done |
|---|---|---|
| 1 | make the master key exist: `x secrets init`, or set `ULTIMATE_SECRETS_KEY` in the deploy | `X_SEAL_KEY_MISSING` at `login()` for an enrolled user |
| 2 | deploy this release | — |
| 3 | `x auth seal-mfa --json`, once | `X_MFA_SECRET_UNSEALED` (500) at the second factor for every enrolled user; `x doctor` reports the count |

Step 3 answers `{ sealed, alreadySealed, skipped }`. It is idempotent, and `skipped` counts rows
that changed while it ran — run it again and they are `alreadySealed`. A custom adapter calls
`sealMfaSecrets({ adapter })`. A deployment with no MFA users needs none of this.

Entry 39, the orphaned variants. These commands were **not run against a real disk or bucket** for
this page — list first, read the list, then delete. The pattern matches a variant of either shape,
so new-shape variants already written are deleted too and regenerate on the next request. A key
of your own that ends in such a suffix (`photos/team@w640.png`) matches as well.

```sh
# local disk — list, then repeat with -delete in place of -print
find <root> -type f -regextype posix-extended -regex '.*@(full|((w|h|q)[0-9]+|cover|contain)(-((w|h|q)[0-9]+|cover|contain))*)\.(avif|webp|jpg|png)' -print
# their sidecars live under <root>/.meta/ as <key>.json — the same pattern with \.json appended
find <root>/.meta -type f -regextype posix-extended -regex '.*@(full|((w|h|q)[0-9]+|cover|contain)(-((w|h|q)[0-9]+|cover|contain))*)\.(avif|webp|jpg|png)\.json' -print
# s3 — list, then `aws s3 rm s3://<bucket>/<key>` for each key
aws s3 ls s3://<bucket> --recursive | grep -E '@(full|[whq][0-9]+|cover|contain)[^/]*\.(avif|webp|jpg|png)$'
```

### Not breaking, but you will see it

| Surface | What changed |
|---|---|
| a union in HTTP coercion | every member is tried: `t.union(t.literal('auto'), t.number)` reads `'12'` as `12`. A string a member accepts as a string is never converted |
| `SchemaError#toJSON()` | carries `retry: 'terminal'`; a `bigint` or a cycle in `meta` no longer throws |
| image errors | a header declaring a zero, negative, fractional or `NaN` size is `X_IMAGE_DECODE_FAILED`, was `X_IMAGE_TOO_LARGE`. A HEIC (`mif1` only) is no longer sniffed as AVIF |
| OTLP export | an endpoint with a query string keeps it after the signal path; a `NaN` or infinite attribute is dropped |
| `X_VERIFY_STEP_TIMEOUT` | names the test file still running and its `fix:` runs it; `--json` findings gain `meta` |
| `fix:` lines | `X_REGISTRAR_MISSING` / `X_REGISTRAR_CONFLICT` name the owning package; `X_SECRETS_KEY_INVALID` names the key file when the file is what is wrong |
| `x db gen` and a changed `primaryKey` | the migration is written — drop `<table>_pkey`, add the new key, `drop not null` for a declared-nullable column leaving it. `X_MIGRATION_IRREVERSIBLE` for a key another table's foreign key references, and for a new key over a column the same migration adds with no default, or a `null` one: add and backfill the column in one migration, change the key in the next |
| `x tasks` | `next`, `last` and `upcoming` are unchanged in form; they come from `isoInZone` in `@ultimat3/time` |
| db error codes | a syscall error (`EPIPE`, `E2BIG`) is `X_DB_UNAVAILABLE`, was `X_DB_STATEMENT_FAILED`; a ragged array or Invalid Date parameter is `X_INVARIANT` on both drivers, was `X_DB_UNAVAILABLE` |
| `addBusinessDays`, `businessDaysBetween` | the wall time survives a DST day; a date the zone skipped is not counted |
| `Accept-Language` | a `q` that is not a plain decimal ranks 0, not 1 |
| `formatMoney({ trimZeroFraction: true })` | 1250 USD is `$12.50`, was `$12.5`; a whole amount still drops `.00` |
| `robots.txt` | `seo.robots.disallow` is in every group, and a `User-agent: *` group is emitted when none is declared |
| ISR documents | carry `Surrogate-Key` and `Cache-Tag` from `revalidate.tags`; a response rewritten to `private` or `no-store` drops both |
| feeds | Atom gains the channel `<author>`, `<rights>`, `<icon>`; RSS an item author and `<media:content>` for an item `image` |
| storage error codes | a refused write is `X_STORAGE_PUT_FAILED`, a refused read `X_STORAGE_READ_FAILED`, a local-disk key under another key `X_STORAGE_KEY_CONFLICT` — each was a bare error. An empty org is `X_STORAGE_ORG_MISMATCH` (404), was `X_STORAGE_PATH_UNSAFE` (400) |
| `GET /_storage/:disk/*key` | no `Last-Modified` when the disk reports no date |
| the Redis cache tier | one extra round trip before each `load()` and one after the `SET`; a fill whose load outlives 60 s is not written to Redis |
| `transition(column, id, move)` | an `undefined` or `null` id is `X_NOT_FOUND` and moves no row; on Postgres it moved every row in the `from` state |
| entity tests on `memoryDriver()` | a unique declared as `invariant(name, c.unique([...]))` is enforced (`X_DB_UNIQUE_VIOLATION`); `bigint()` refuses a value outside int8; `trimmed()` strips spaces only; `url()` refuses what the column's CHECK refused — each as Postgres already did |
| `update` / `updateWhere` under an app-only invariant | on Postgres a refused write is rolled back; it used to stay written |
| seed `dryRun` | runs every verb in a transaction and rolls back, so its metrics are a real run's and a seed that would fail fails |
| drift findings | each `fix:` is one runnable command, mostly `psql "$DATABASE_URL" -c '…'` then `x db migrate`; for a table outside `public` it sets `search_path` first, and unexpected tables and objects are schema-qualified |
| `X_CSRF_BLOCKED` | title is "an unsafe request that did not prove same-origin"; code and status unchanged |
| 5xx problem documents | a withheld cause carries `callerFix` or `x errors explain <CODE> --json`, never the developer `fix:` |
| `requestTimeoutMs`, `x-request-timeout-ms` | above 2,147,483,647 the config is `X_CONFIG_INVALID` and the header is ignored; both used to time every request out at once |
| redirects | a non-http(s) target is never handed to the client router; the locale-prefix redirect stays on this origin |
| `Set-Cookie` | two set in one request both reach the wire |
| `X_CDP_LAUNCH_FAILED` | Chrome gets a 60 s launch deadline and one retry; the error lists each attempt in `cause` and `meta.attempts` |
| `disableUser` | also revokes the user's live API keys; the result gains `apiKeysRevoked` |
| `updatePrivileges` with a `passwordHash` | ends the user's other sessions; the result gains `sessionsRevoked` |
| OAuth route failures | the body carries one fixed `cause` and `x errors explain <CODE> --json`; the detail is the `auth.oauth.refused` log line |
| OAuth discovery and JWKS | a document answering for another issuer is refused; a key set with no importable key keeps the cached keys |
| `x doctor` | two auth probes: unsealed second-factor secrets, and an orphaned framework table |
| `X_CDP_TIMEOUT` | `meta.reading` says `target-gone`, `lost-in-transport` or `no-answer`, with the frames seen since the call |
| `search()` refusals | `X_INPUT_INVALID` (400), were `X_INVARIANT` (500) |
| entity tests on `memoryDriver()`, again | decimal kinds compare by value: `'2.5'` matches a stored `'2.50'`, `10` matches a `bigint()` column — as Postgres does |
| the typed read client | a `Date` input goes as its ISO instant; an omitted required array reads `[]` |
| `transition()` | declared idempotent; its `id` input follows the entity's key instead of always `t.uuid`, so the published schema of a transition on a non-uuid key changes |
| `.contract()` | checks the registry-wide OpenAPI document; an unregistered `.named()` twin of a registered route is `X_CONTRACT_DRIFT` |
| `ERROR_STATUS` | unchanged for importers; the table now lives in per-tier files |
| `requeue` of an unknown id | `X_JOB_NOT_FOUND` (404) on both drivers; was `X_INVARIANT` on memory, `X_DRIVER_UNAVAILABLE` on Postgres |
| `BulkResult.remaining`, `stats()` | `remaining` counts only what a second call would move; queues are ordered by code unit on both drivers |
| worker logs | new lines `jobs.claim.exhausted`, `jobs.worker.slot-renewal-failed`, `jobs.step.failure-unrecorded`; the claim loop no longer spins during a database outage |
| `x_job_events` | swept by the hourly `x.purge`; no DDL changed in this slice |
| the replicator | a stream that ends is restarted on `retryDelayMs`; a web+replicator process answers `/readyz` 503 while its stream is down or a change is still being refused by the bus; `ReplicatorStats` gains `restarts` and `failure` |
| the page socket | beats every 10 s by default, was 15 s; the node names the real beat in `hello.heartbeatMs` |
| realtime `fix:` lines | nine Postgres-client fixes are `x doctor --json`; a bad `NATS_URL` is named without echoing it |
| records channels | a bus reconnect or a sequence gap sends `replay-gap` on every open records channel, not only to live queries |
| the outbox | a store that cannot be opened or wiped warns `X_LOCAL_STORE_UNAVAILABLE` and queues in memory instead of rejecting for the rest of the tab |
| a zone that is not a string | `X_TIMEZONE_INVALID` from every zoned function in `@ultimat3/time`, was a bare `TypeError` |
| a static route outside ASCII | matches its percent-encoded request (`/precios-espa%C3%B1a`), was a 404; a server declaring one starts, where `Bun.serve` threw |
| ISR regeneration | a render that never settles frees its path after `regenerateDeadlineMs` (default 30,000); a render slower than that overlaps the next one, and its late page is dropped when a newer one started |
| ISR route lookup | a stored path is filed under the most specific matching route, as the request router picks it, not the first in table order |
| the client router | a reload or full-load Back lands at the saved offset; the page can enter the back/forward cache; `<a href="#">` is the browser's; form line breaks go as CRLF; an aborted navigation's stylesheets are retired. Router script +774 B raw |
| render refusals | a non-text `prerender()` item or param is `X_PRERENDER_FAILED`, `asset()` of a non-string `X_ASSET_MISSING`, a non-string island resolver answer `X_ISLAND_INVALID` — each was a bare `TypeError` |
| `display_override` | follows `display`: `fullscreen` → `fullscreen, standalone, minimal-ui`; `minimal-ui` → `minimal-ui`; `browser` → none; `standalone` unchanged |
| the service worker | a non-JSON push body is the notification text; the install fill skips another build's stamped answer; route rules match encoded literals and a catch-all's bare prefix, in the request router's order — `sw.js` changes once |
| `personalPages: 'last-member'` | a personal page declaring `offline: 'precache'` is kept in the member's partition; it was never kept |
| the boot's theme script | stamps `data-theme-default` too: 52–54 B longer, a new `script-src` hash the boot admits itself. `BUILD_STATS_RULES` is 4, so an old `.x/build-stats.json` is stale until `x build --target static` |
| `<QrCode>` | every code changes its modules — it now decodes; each was unreadable. A snapshot of its markup updates |
| `DataTable` | leaves its error or empty state when the query recovers; those states now render inside the table's wrapper, which carries `class` |
| `defineTheme()` | a role overridden in light only is answered with the shipped dark channels in the dark media block; that brand's CSS and `brandStyleCspSource()` hash change |
| `createFormBinding` | a local `validate` that throws or rejects is a failed submit, not a `submit()` that rejects and stays `submitting` |
| `CommandPalette`, `Tooltip`, `Popover` | centred under `dir="rtl"`; `Popover`'s inline placements sit beside the anchor, and `align` applies to `block-*` placements only; the vertical `Tabs` indicator mirrors |
| `useId` in an island | `<prefix>-<scope>-<n>` with a per-bundle random scope; server ids unchanged |
| `Textarea` in an island | sets `.value`; the leading newline is written on the server only |
| `RelativeTime`, `BarChart`, `linkTarget`, `Meter` | "1 hour ago", was "60 minutes ago"; bars still drawn from 201 points; `//host`, `HTTPS://…` and a leading space are external; `aria-valuenow` clamped to the drawn bar |
| the icon generator | a non-JSON body or a malformed node is `X_UI_INVALID_VALUE`; `bun run --filter @ultimat3/ui icons --bump` moves the pin and regenerates |
| a `.pattern()` with flags | its JSON Schema carries `x-ultimate-pattern-flags` beside `pattern`, in OpenAPI and MCP `inputSchema`; the input's fact in `x.manifest.json` moves with it, so step 45 covers it. MCP argument validation applies the flags — `/^[a-z]+$/i` accepts `ABC` |
| `db.query` | a column named like a keyword plus digits (`set2`) is read, was refused as `SET` |
| outgoing mail headers | `Reply-To` encodes a non-ASCII display name; an ASCII one holding a special is quoted (`"Doe, Jane" <jane@x.test>`); `List-Unsubscribe` is punycode and percent-encoded. `X_MAIL_HEADER_INVALID` gains `meta.reason` |
| `SMTP_URL` | a `%` in the user or password that starts no escape is `X_CONFIG_INVALID`, was a bare `URIError` |
| `registeredMails()` | ordered by code unit, as `registeredMailIds()` is |
| notify fan-out | a recipient id named twice is delivered once; it failed `X_STEP_DUPLICATE` part-way through the audience |
| `x.purge` | sweeps `x_notify_digests` windows closed longer ago than `PgDigestStore.retentionMs` (7 days); `PurgeReport.swept` has seven entries — read them by name |
| `BudgetStore` traffic | an `actor` or `org` counter is written only where that ceiling is declared — an app with no `budget` writes nothing. Under a declared ceiling the default `MemoryBudgetStore` holds one counter per caller who spent, per process (no window; a counter that returns to zero is deleted; `size()` reports the count). A daily or monthly ceiling needs a shared store whose keys expire |
| `llm()` / `agent()` with a non-object `output` | `respond`'s schema is `{ value: <output> }`; the answer comes back unwrapped, and a prose answer that is not JSON is taken as the text |
| the gateway response cache | every key is a 16-hex `fingerprint` over the whole request, tools included, so every entry misses once; a failed `cache.set` is the log line `ai.cache.write_failed`, the answer still returned |
| the semantic cache | an entry is written under `<prompt hash>:<fingerprint>`; lookup is by embedding, so stored entries still answer — unless `HashEmbedder` wrote them (entry 126) |
| `estimateTokens`, `reserve` | the completion is capped at the model's `maxOutput`, so a `maxTokens` above it reserves less |
| provider failure details | read to 4 KiB, 300 characters shown, on every transport; `RemoteEmbedder` scrubs its key from them |
| eval regressions, `numericTolerance(0)` | both sides and the drop rounded to 3 decimals, so a drop of exactly `tolerance` passes; an exact match at `tolerance: 0` scores 1, was 0 |
| `chunk()` | no chunk exceeds `size`: the carried overlap yields to a unit it does not fit beside, so a re-index may cut differently |
| the install | `@ultimat3/ai` depends on `@ultimat3/http` |
| island mount cleanup | the `disposeLiveIslands` file-boundary hook ships with the island fixture, not `@ultimat3/testing/preload`: any preload that installs the leak guard runs it. Each mount's scratch directory goes on dispose, on a throw, or at the next file boundary — none left in the temp root |
| island template parsing | `<!>` and `<!-- … -->` are one empty node; `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;` and numeric references are decoded once in text and attributes — a reference to 0, a surrogate or past U+10FFFF is U+FFFD |
| a failed scrape session save | after a successful login it is the log line `scrape.session.write_failed` (`step: 'session.save'`) and the attempt goes on; it failed the run |
| admin list paging | rows sharing a sort value are neither skipped nor repeated at a page boundary, and a backward page answers rows; relation labels resolve every id on the page |
| an admin datetime edit | a field left untouched is left out of the patch, so its stored seconds and sub-seconds survive |
| admin search | a repo that throws lists its resource under `skipped` (`admin.search.skipped.failed`), not a failed search |
| the timeline and cache dev panels | only `DevSourceUnavailableError` is drawn as "unavailable"; any other error from a source is thrown |
| `BATCH_QUEUED_REASON` | declared in `batch-queue.ts`, still exported from `@ultimat3/admin` |

### Where the sites are

```sh
grep -rnE "\.default\(" apps packages --include=*.ts --include=*.tsx
grep -rnE "retry\(|retryDecision\(|createFlightGate\(|withChildContext\(|allowHosts" apps packages --include=*.ts --include=*.tsx
grep -rnE "LOG_LEVEL|ULTIMATE_CURSOR_SECRET|OTEL_(EXPORTER_OTLP_(TRACES|METRICS)_HEADERS|TRACES_SAMPLER)" docker .github apps packages
grep -rnE "(ssl|enabled|expose): *process\.env" apps packages --include=*.ts
grep -rnE "withTransaction\(" -A12 apps packages --include=*.ts | grep -E "catch|Promise\.all|isolation|readOnly|deferrable|client:"
grep -rnE "formatRelative\(|addDaysInZone\(|formatDuration(Iso)?\(|cron: |expiresAt|reportEveryMs|introspect\(|\.generated\b|DriftKind" apps packages --include=*.ts --include=*.tsx
grep -rnE "promoteAttachment\(|\.lastModified|implements StorageDriver|: StorageDriver = |canonicalRequest\(|signConstraints\(|variantKey\(|fitDimensions\(|\.get\(|allowedContentTypes|responsiveImage\(|usableWidths\(|declareTags\(|revalidate:" apps packages --include=*.ts --include=*.tsx
grep -rnE "assertAllowed\(|X_FORBIDDEN|definePolicy\(|status: 403|\.preload\(|dbDrift|ENTITY_ERROR_CODES|: Driver = |implements Driver" apps packages --include=*.ts --include=*.tsx
grep -rnE "ctx\.peer|trustProxy|cache-control|defineHttpConfig\(|healthz|readyz|\.close\(\)|\.closed\b|CdpLaunchFailedError" apps packages docker .github --include=*.ts --include=*.tsx --include=*.yml --include=*.yaml
grep -rnE "mfaSecret|redeemRecoveryCode|mfaRequired|authNotImplemented|verifyApiKey\(|apiKeyActor\(|actorFromApiKey\(|issueApiKey\(|apiKeyResolver\(|assertAllowed\(|recordFailure\(|implements AuthAdapter|: AuthAdapter = |: AuthLimiter = |X_DB_UNIQUE_VIOLATION|oauthLogin\(|meta\.userId" apps packages --include=*.ts --include=*.tsx
grep -rnE "compareValues|compareRows\(|matchesFilter\(|isAfterKey\(|adminPermissions|single: true|\.limit\(|_first=" apps packages --include=*.ts --include=*.tsx
grep -rnE "mutator\(|postgresIdempotencyStore\(|configureIdempotency\(|bustAfterCommit\(|invalidates:|X_MANIFEST_DRIFT" apps packages scripts .github --include=*.ts --include=*.tsx --include=*.yml
grep -rnE "attempts: 1\b|cancelJob\(|\.cancel\(|runId:|purgeExpired|EventLookup|SQL_CLAIM|SQL_SCHEDULER_FIRE|RetentionStores|\.swept|implements JobDriver|: JobDriver = " apps packages scripts --include=*.ts --include=*.tsx
grep -rnE "APP_URL|SYNC_URL|sslmode|allowedOrigins" docker .env.production .github 2>/dev/null
grep -rnE "NativeReason|\.specificity|compilePattern\(|ttl: *'0|/\*[A-Za-z]+|notificationclick|showNotification" apps packages --include=*.ts --include=*.tsx
find apps -type d -name '[[]...*[]]'
grep -rnF '\.' apps --include='*.module.css' --include='*.module.scss'
grep -rnE "channel\(|parseEnvelope\(|parseChange\(|implements Transport|: Transport = |AdvisoryLock|UpgradeTarget|hasOwnProperty\(|OfflineQueue" apps packages --include=*.ts --include=*.tsx
grep -rnE "ThemeEnv|prefersDark|clearTheme\(|watchOsTheme\(|THEME_INLINE_SCRIPT|themeInlineScript|aria-controls|<Dropzone|<FileInput|defaultMode" apps packages --include=*.ts --include=*.tsx
grep -rnE "RateLimitStore|RateLimiter|defaultBucket|rateLimits|errorAudience|mcpHttpRoute\(|\.handle\(|destructive|listParams|createJobsFacade\(" apps packages --include=*.ts --include=*.tsx
grep -rnE "send\(|replyTo|cc:|bcc:|unsubscribeUrl|SMTP_URL" apps packages docker --include=*.ts --include=*.tsx --include=*.yml --include=*.env*
grep -rnE "BudgetStore|callLedger|createGateway\(|\.scope\(|fnv1a|HashEmbedder|finish_reason|VectorStore|\.scoped\(|UNSCOPED|chunk\(|indexDocument\(|numericTolerance\(|agent\(" apps packages --include=*.ts --include=*.tsx
grep -rnE "describeApp\(|ReferenceError|assertDeterministic\(|frozenClock\(|onClockMoved|mountIsland\(" apps packages --include=*.ts --include=*.tsx
grep -rnE "localBrowser\(|args:|CdpBrowserLike|burnSession\(|maxDrop|urlSecretValues|redactSecrets|allowHosts|createRobotsGate\(|robotsFetcher\(|recordedAt" apps packages --include=*.ts --include=*.tsx
grep -rnE "existingSecret|sizeLimit|networkPolicy|metricsFrom|port: 0|--port 0|syncUrl" docker deploy helm charts apps packages --include=*.yaml --include=*.yml --include=*.ts --include=*.tsx
grep -rnE "ROLE=|migrate|TRUSTED_PROXY_HOPS|METRICS_PORT|PORT=|readinessGraceMs|readinessProbe|content-security-policy|/_storage|/media|/_x/db|x routes list|x help |DoctorProbe|tests\.run|x verify merge|x shot" docker .github apps packages scripts --include=*.ts --include=*.tsx --include=*.yml --include=*.yaml --include=*.tpl --include=*.sh
grep -rnE "sitemap-[0-9]|restorePermissions\(|ProcessRegistrySnapshot|--out|--tag|--no-preflight|--dry-run|--affected|solid-js|\"typecheck\"" apps packages scripts .github --include=*.ts --include=*.tsx --include=*.json --include=*.yml
grep -rnE "keyset\.value|AdminCursor|<AdminForm|CrudResult|adminUpdate\(|_version|listHref\(|scope=|scopes:|definePolicy\(" apps packages --include=*.ts --include=*.tsx
```

Tier 0: the `typecheck` step finds none of 1–16 — every entry is a value, not a type. A typed
`app.config.ts` already refused most of entry 6 at compile time; the ones it did not are
`'/'`-less paths, empty lists and a locale spelled twice. Entries 4 and 6 throw at the first import;
7 and 16 at boot; 8 and 9 where the call is made. Entries 1–3, 5, 10 and 11 need the unit,
contract and e2e suites; 12–15 need a read of the deploy environment and the monitor.

Tier 1: the `typecheck` step finds 20, and 18, 26 and 28 where a literal, a `switch` or a string
read exists. Entries 19 and 30 throw at the first import of the declaring file; 24 and 31 at the
call. It finds none of 17, 21–23, 25, 27 or 29 — run the unit, contract, job and live suites, and
read every `catch` and every `Promise.all` inside a `withTransaction` body.

Slice 03: the `typecheck` step finds 35, 36, 37 and the changed signatures of 41. Entry 43 throws
at registration and 33 where the response is built. It finds none of 32, 34, 38, 39, 40 or 42 —
run the unit, contract and e2e suites, and do step 13 by hand after the deploy.

Slice 04, entity and policy: the `typecheck` step finds 44, 45 and a `403`-typed status in 48. It
finds none of 46, 47 or 49, nor a test asserting on 48's status or title — run the unit, contract
and policy suites.

Slice 04, http and testing: the `typecheck` step finds a read of `closed` and a
`CdpLaunchFailedError` built with `detail` (57). It finds none of 50–56 and no unawaited
`close()` — run the unit, contract and e2e suites, and read the deploy's proxy, probe and monitor
configuration for 50, 52 and 53.

Slice 05, auth: the `typecheck` step finds 60, 64, 65 and the changed shapes of 61. `x doctor`
finds 58 (the count of unsealed rows) and 59. Nothing finds 62, 63, 66 or a missing `APP_URL` (67)
before a request does — run the unit, contract and e2e suites and sign in once with an MFA user
after step 20. The e2e suite finds 68.

Slice 06, query, mcp and admin: the `typecheck` step finds 69 and the removed `adminPermissions`
of 72. It finds neither 70, 71 nor a permission set that leaned on the import — run the unit,
contract and e2e suites.

Slice 06, action and cli: the `typecheck` step finds 73 and 77. The gate finds 74 and 79 (the
`manifest` step) and 75 (the `drift` step). It finds neither 76 nor 78 — run the unit, contract
and job suites.

Slice 07, jobs: the `typecheck` step finds the interface members of 81, 85 and 87. It finds none
of 80, 82, 83, 84 or 86, nor an unbound statement parameter in 81 — run the unit and job suites,
and do step 30 by reading.

Slice 08, realtime: the `typecheck` step finds 92. Nothing finds 88–90 before the deploy does —
they are steps 32–34, done by reading the deploy's environment. Entries 91 and 93–96 need the unit,
live and e2e suites; 91 also needs both roles deployed together.

Slice 09, http, render and pwa: the `typecheck` step finds 99. Entry 98 throws at registration. It
finds none of 97, 100, 101 or 102 — run the unit, contract and e2e suites after a fresh `x build`,
and read each push sender's `url` for 102.

Slice 09, ui: the `typecheck` step finds 103, 105 and an annotated or `string`-typed trigger in 106.
It finds neither 104 nor 107 — run the unit and e2e suites after `x build --target static`, and
read `theme.defaultMode` in `app.config.ts` for 104.

Slice 10, first half — http, mcp, mail, notify and manifest: the `typecheck` step finds 108. The
gate finds 116's job schema and 118 (the `manifest` and `contract-diff` steps), 117 (the `drift`
step), 119 at the first manifest build and 120 at `contract-diff` the day a default is dropped.
It finds none of 109–115 or 116's recipient rule — run the unit, contract, job and e2e suites,
and read the deploy's probes and agents for 109 and 114.

Slice 10, ai: the `typecheck` step finds 121, 122, 125 and 129. Entry 131 throws where
`numericTolerance` is called — an eval file's import — and 128 at the first unscoped read in an
org's request. It finds none of 123, 124, 126, 127 or 130 — run the unit, eval and e2e suites, read
the gateway's `budget` before the deploy for 123 (step 49), each agent tool's thrown codes for
124, and re-index what `HashEmbedder` wrote for 126.

Slice 11, testing and scraping: the `typecheck` step finds 137 and a one-argument `burnSession`
(139). Entry 140 throws at `scrape()` — the declaring file's import — and 136 when the browser
launches. It finds none of 132–135, 138 or 141–145 — run the unit, job and e2e suites, and read
each `allowHosts` wildcard and each site's `robots.txt` redirect for 143 and 144.

Slice 11, admin: the `typecheck` step finds 146, 148 and 149. Entry 153's `*` scope throws where
the resource is declared. It finds none of 147 or 150–152, nor 154's links — run the unit, contract
and e2e suites, read each policy rule over `input` for 150, and each script that posts an edit form
for 147.

Slice 12a, seo, policy, cli and testing: the `typecheck` step finds 156 and 171. The gate finds
169 (the `policy` step), 170 (the `drift` step) and 165 (`filesize`, `errors`); 164 is a test that
now runs. `x build` finds 157–159 and `x g` 161–162 at the call. Nothing finds 155, 160, 163 or
166 — read the sitemap's host, each script that reads `x g --dry-run` or `--affected`, and each
check that expects a fresh SEO answer. 167 and 168 change only a fresh scaffold.

Slice 12b, http and cli: the `typecheck` step finds 182's `DoctorProbe`. Entries 174–176 stop the
boot — 174 on every serving pod until `ROLE=migrate` ran, which is step 65, done before the deploy.
Each command in 180, 181, 183–187, 189 and 190 refuses at the call. Nothing finds 172, 173, 177,
178, 179 or 188 — run the unit, contract and e2e suites, and read each handler's CSP, each link to
an upload, the chart's replicator and each monitor that matches a fix string.

Slice 13a, cli: nothing finds 191 but the call — a repository of your own that runs
`checkErrorCodesThrown` reads its findings once after the upgrade.

Slice 13b, the chart: `helm template` finds 193's missing `tmp.sizeLimit` and 194's role with no
Secret — before the deploy, if it runs in CI. Nothing finds 192 but a scraper that stops reading,
nor 195 but a dial that is refused — read each values file and each port-0 test.

## 22.x → 23.0.0, entry by entry

**Sixty-six entries**, the `23.0.0` section of `CHANGELOG.md`, in its order — which is the order
an existing app meets them.

### What changed for an agent

Six things an agent-written app does differently from 23.0.0 on. Each is the idiom the
generators now emit, so copying generated code copies it.

| Do | Instead of | Read |
|---|---|---|
| read and write through the typed handle: `db.<table>.where({ id }).one()`, `repo.list(limit)` | `sql` template literals and an `orgId` argument in `repo.ts` — the handle scopes every read to the actor's org | [Entities and migrations → The repo](Entities-And-Migrations#the-repo) |
| call the server from an island through `browserClient` / `browserQueries` (`apps/web/shared/browser-client.ts`) | `fetch(` — the gate refuses it | [Client data](Client-Data) |
| store a credential in a `text().sealed()` column | a plaintext column, or a vault of your own | [Entities and migrations](Entities-And-Migrations) |
| record a run's ending in `onSettled` | a status column written from the body, or a second job that polls | [Jobs and workflows](Jobs-And-Workflows) |
| keep the tests `x g` emits, and raise the floor in `x.verify.json` when coverage rises | deleting an emitted test, or a floor nobody states | [Testing → Coverage](Testing#coverage) |
| operate the queue at `/admin/jobs`, and give an operator a screen by declaring `resources:` / `actions:` (`when`, `batch`) on `defineAdmin()` | a hand-written jobs page, or an admin page per operation | [Admin dashboard](Admin-Dashboard) |

### The upgrade, top to bottom

Run each step; the entries it closes are in the last column.

| # | Do | What you see until you do | Entries |
|---|---|---|---|
| 1 | pin every `@ultimat3/*` to the one new version, `bun install` | nothing yet — a mixed install is untested | — |
| 2 | add `RUN bun node_modules/@ultimat3/cli/src/bin.ts build --target prebuilt` to `docker/Dockerfile`, after the runtime stage's `COPY . .`, above `ENV NODE_ENV=production` | every web pod logs `X_IMAGE_NOT_PREBUILT` at boot and compiles every island and stylesheet | 1, 2 |
| 3 | `x db gen`, then commit `packages/db/schema/` and `packages/db/.gitattributes` | the `drift` step is `X_SCHEMA_DUMP_DRIFT` | 3–6 |
| 4 | `x verify --only unit --json`, then paste the `coverage` line its finding carries into `x.verify.json` | the `unit` step is `X_COVERAGE_FLOOR_UNSTATED` | 7–10 |
| 5 | rewrite each raw request the `boundaries` step names (table under entry 11) | `X_BROWSER_TRANSPORT_BYPASS` / `X_BROWSER_SERVER_BARREL`, one finding per site | 11, 12 |
| 6 | `git mv` a `defineAdmin()` under `apps/*/src/` to `apps/admin/app/admin/admin.ts`; then `x manifest` and commit `x.manifest.json` | the `manifest` step is `X_ADMIN_UNSCANNED`, then `X_MANIFEST_DRIFT` | 13, 14 |
| 7 | `x doctor --json`, then `x g guard <name>` for each name in `data.guards.missing` you adopt, and fix what `x verify --only boundaries` reports | nothing — upgrading installs no guard | — |
| 8 | drop `--feature <other>` from `x g resource` and `--live` from every `x g` but `query` in your scripts; read `x tasks --json` rows by key; `git mv apps/admin/src/pages apps/admin/app/admin/pages` | `X_CLI_BAD_FLAG` | 17–22 |
| 9 | `bun run typecheck` and fix each job, driver, export, scraping, admin and type-union site it names | TS2741 / TS2345 / TS2339 / TS2353 at each hand-built literal, driver, store or option | 23–43, 55–57, 63, 64 |
| 10 | delete the admin host: every `page.tsx` under an admin URL — `/admin/jobs` included — the `AdminRepo` adapter, the admin action routes, a hand-written jobs nav item; declare `defineAdmin({ entities, db })`. A `pages:` page that keeps your own shell or an island keeps its file: on 27.1.0 or later, [claim it](#mounted-admin-pages-that-keep-your-shell-271) instead | `X_ADMIN_REPO_UNBOUND` at load, `X_ROUTE_DUPLICATE` for each page file, `X_ADMIN_PAGE_PATH_INVALID` for a `pages:` entry under `/jobs` | 49–55 |
| 11 | `x verify --only policy,i18n`, then grant every permission it names in the role map and add every admin key it names to each non-`en` catalog | `X_PERMISSION_UNGRANTED`, one per permission a mounted admin route asks for; `X_CATALOG_MISSING_KEYS` per locale | 15, 16 |
| 12 | `x verify --only unit,job` and fix the tests it fails | a test that leaned on `runJobs` calling the body directly or on a lease that never renewed, an event published in `beforeAll`, a row action's old redirect, an admin write or action the row scope now refuses, a social tag on a `noindex` page | 44–46, 48, 58–61 |
| 13 | `x secrets init` where no master key exists; correct any credential a site had refused before the first scrape | `X_SEAL_KEY_MISSING` before the browser opens; every stored session is logged in again | 62, 65, 66 |
| 14 | `x verify` | green, or a finding whose `fix:` is the edit — `X_PACKAGE_SHAPE` for a published package's fixture | 47 |

### Entry by entry

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | the app image | your `docker/Dockerfile` predates 23.0.0. `x build --target docker` no longer writes `.x/islands/`; the store is built inside the image. Add the step-2 line. `app.config.ts` must import with no deployment environment while `NODE_ENV` is unset — the line runs above `ENV NODE_ENV=production` |
| 2 | `ROLE=worker`, `ROLE=scheduler` | a job reaches a `defineService`, `defineStorage` or `defineCatalogs` only through a module that also imports a component. Import that module from `apps/web/api/index.ts`. The image needs `x.manifest.json` and a stamped `BUILD_ID` for the smaller load; without either the role imports everything and logs the fix. A gap is `X_ROLE_LOAD_INCOMPLETE`, at boot and in the `manifest` step |
| 3 | `packages/db/schema/` | the app has a migration. Step 3. A release that changes a framework table changes `framework/`, and this one does: `x_jobs`, `x_outbox`, `x_scheduler_state`, and four new tables (`x_job_pauses`, `x_job_workers`, `x_job_counters`, `x_admin_audit`). `x db gen` needs `@electric-sql/pglite`: `bun add -d @electric-sql/pglite   # then: x db gen` |
| 4 | an extension the embedded database does not ship (`vector`, `postgis`) | a migration creates one. Set `TEST_DATABASE_URL` (or `DATABASE_URL`) to a server that has it, with a role that may create a database, in CI and wherever `x db gen` runs. Contrib extensions (`citext`, `pgcrypto`, …) need nothing |
| 5 | `x db gen`'s exit code | a script treats exit 1 as "nothing written". It now exits 1 after writing the migration when the dump fails; the cause names the migration — keep it |
| 6 | `x db migrate`, `DriftKind` | your dev database holds a trigger, function, view, type or sequence no migration creates (`unexpected-object`, `X_DB_DRIFT`) — add the migration or drop the object. An exhaustive `switch` over `DriftKind` adds `case 'unexpected-object':` |
| 7 | `x.verify.json` `coverage` | always. Step 4. Under 95 the line needs a `"why"`; an `exclude` entry is `{ "glob": "…", "why": "…" }`. Keep the floor at the measured number — it is `X_COVERAGE_FLOOR_STALE` once the tree passes it by 1.5 points, and `X_COVERAGE_BELOW_FLOOR` names the ten worst files when it drops |
| 8 | a slow gate step | a step runs past 8 minutes (`unit`, `contract`, `live`, `job`, `e2e`, `eval`) or 5 (every other): `X_VERIFY_STEP_TIMEOUT`. Raise one with `"stepTimeoutMs": { "unit": 900000 }` in `x.verify.json` |
| 9 | `x verify --json` in a pipeline | you parse `2>&1` as JSON. Read stdout only; stderr carries one `{"step","ok","ms"}` line per finished step, and `still running:` heartbeat lines — keep the lines that start with `{` |
| 10 | test-order dependence | a unit test relied on which files shared a `--parallel` worker. The step runs slices of at most 16 files, one process each |
| 11 | `fetch(`, `new WebSocket(`, `new XMLHttpRequest(`, `new EventSource(` in browser code | any `*.island.tsx`, anything that calls `clientTransport`/`pageClient`, or anything they import holds one. The finding names the line; rewrite with the table below |
| 12 | a value import of `@ultimat3/entity` / `@ultimat3/query` in browser code | import `@ultimat3/entity/record` or `@ultimat3/query/client`; `import type` is unaffected |
| 13 | `x.manifest.json` | always: step 6. It gains an `admin` section (each resource's filters, sorts, scopes, row scope, `sections`, `formGroups`, `related`, `actions`, and the audit store's `kind`), a `concurrency` member on a job that declares one, `onSettled: true` on one that declares that |
| 14 | `defineAdmin()` under `apps/*/src/` | your admin is declared there — the reference app's was. No boot imports that directory, so `/admin` was never mounted; the `manifest` step now says so: `X_ADMIN_UNSCANNED`. `git mv apps/admin/src/index.ts apps/admin/app/admin/admin.ts`, repoint its relative imports, `x verify --only manifest` |
| 15 | the `policy` step and a mounted admin | a role should open the admin but the role map does not grant every permission its routes ask for. Each one is `X_PERMISSION_UNGRANTED`, one finding per permission per mount: grant `admin:read` and `<table>:read\|write\|delete` — and `job:read` / `job:manage` for the jobs dashboard, `audit:read` for the audit screen — in the role map |
| 16 | the `i18n` step and a mounted admin | a locale lacks a key a mounted admin renders — resource titles, field labels, sections, scopes, columns, the nav, action labels (`admin.action.<name>` with no `labelKey`) and their input labels, the branding key: `AdminApp.catalogKeys()`. The step was green while the page drew `⟦admin.<table>.title⟧`; it is now `X_CATALOG_MISSING_KEYS` naming each. `en` is answered by the framework's catalog; a non-`en` app adds the framework admin keys to its own |
| 17 | `x g entity`, `x g resource` | you generate after upgrading. New repos read through `db.<table>`, export `list(limit)` (was `listByOrg(orgId, limit)`), and refuse a read under an actor with no org (`X_TENANCY_ACTOR_ORG_REQUIRED`). Existing repos keep working. The first `x g entity` in an older app writes `packages/db/src/client.ts` and exits with `X_DB_HANDLE_UNREGISTERED` naming the line for `packages/db/src/index.ts` |
| 18 | `x g resource <name> --feature <other>` | a script passes it. Drop the flag (`X_CLI_BAD_FLAG`) |
| 19 | `x g <kind> --live` for any kind but `query` | a script passes it. It was ignored on a resource (whose list query is already live); it is `X_CLI_BAD_FLAG`, fix `x g query <name>-feed --feature <name> --live` |
| 20 | a query `x g query` / `x g resource` generates | you generate after upgrading. The read takes `{ limit }` — no `orgId` input, no `.where({ orgId })`: the org is the actor's, scoped by the typed handle. The generated `can<X>Read` checks only that the actor has an org. Already-generated slices keep working; a caller of a newly generated one passes `{ limit }` |
| 21 | `x g admin:page` | a script or doc expects `apps/admin/src/pages/`, which the app scan never imported. It writes `apps/admin/app/admin/pages/` by default: `git mv apps/admin/src/pages apps/admin/app/admin/pages`, then update the import in `apps/admin/app/admin/admin.ts` |
| 22 | `x tasks` | a script runs it with no queue reachable, or reads `--json` rows by position. It opens the queue when a task is declared; rows gain `lastMs`, `last`, `lastFiredAtMs` |
| 23 | `<job>.run({ … })` by hand | a test calls it. Add `finalAttempt: isFinalAttempt(<job>.retry, attempt)` and `progress: () => undefined` |
| 24 | a hand-built job literal or exhaustive `switch` | over `JobOutcome` (`'refused'`, `'dropped'`), `QueueStats` (`failed`), `WorkerStats` (`refused`, `dropped`, `pollDelayMs`), `JobHandle`, `JobDescriptor`, `JobRecord`, `JobTrace`. Add the member the compiler names |
| 25 | a hand-written `JobDriver` | you ship one. `ack`/`nack` take `{ workerId, claim }` and answer `Promise<boolean>`: `driver.ack(id, claimOf(claimed))`. Increment a claim ordinal in `claim()`, fence both settles on it, file a row `failed` when `nackState(options)` says so, and answer an existing `EnqueueRequest.id` with that job and `deduped: true` |
| 26 | a hand-written `JobIntrospection`, or a caller of `list()` | you implement one: add every member TS2741 names — `promoteMany` among them, which the admin's jobs dashboard calls. A caller that asked `list()` for more than 200 rows walks pages with `list({ after: jobCursor(lastRow) })`; over 200 or a foreign cursor is `X_JOB_PAGE_INVALID` |
| 27 | a hand-written `LeaseStore`, `SchedulerState`, `LeaderElection`, or `createFleetSlots` caller | add `holders(key)`; `fire(driver, { task, occurrenceMs, jobs })`; `renewEveryMs`; read `acquire`'s `SlotGrant` |
| 28 | a custom `EventBus`, `createPgEventBus({ clock })` | add `stored` and `now()`; delete the `clock` option. `eventPrompt()` on a bus with `stored: false` is `X_DRIVER_UNAVAILABLE` outside development and test |
| 29 | a staged `enqueue()` | you read its `id` or `runId`: they are now the job's own. A custom `OutboxStore` persists `runId` |
| 30 | `retry: { deadLetter: false }` | a job declares it. An exhausted run is now `failed` (outcome `dropped`) instead of re-run forever — check what relied on the loop |
| 31 | `concurrency: 0`, a negative, a fraction | caught as `X_INVARIANT`. It is `X_JOB_DECLARATION_INVALID` |
| 32 | `lastError` | you compare it to a rendered message. It ends with ` — fix: …` now; compare a prefix |
| 33 | the memory job driver | a test relied on a `Date`, an `undefined` member or a non-enumerable property surviving the queue. The payload is its JSON form, as on Postgres |
| 34 | `exportRows({ sink })` | always: `sink` is a thunk, `sink: () => disk('exports')`, resolved per write. A value is a type error — at runtime `definition.sink is not a function` on the first part — and evaluated `disk()` at module load, before boot |
| 35 | `rpc({ pathStyle })` in island code, a match on `X_ROUTE_NOT_FOUND` | delete the `pathStyle` — the document carries it. A wrong style is `X_CONTRACT_DRIFT` (still 404) |
| 36 | a live query's source | it names an org by hand. Drop the argument: the source is read as the subscriber's tenant. `LiveQueryDefinition.snapshot` receives `{ input, tenant }` |
| 37 | `EntityCore<Row>['$schema']`, a hand-built `RecordProjection` | read the type off the `entity()` result (`typeof posts.$schema`); add `sealed: []` to the projection |
| 38 | `x secrets rotate` | something asserts on `secrets.enc.json`'s exact contents. It now keeps `ULTIMATE_SECRETS_RETIRED_KEYS`; drop a key with `x secrets rotate --drop <keyId>` once nothing is sealed under it |
| 39 | `interface X extends LinkProps` / `PaginationProps` / `DataTableProps<Row>` | extend one member: `TextLinkProps`/`ButtonLinkProps`, `PaginationCallbackProps`/`PaginationLinkProps`, `DataTableCallbackProps<Row>`/`DataTableLinkProps<Row>` |
| 40 | `guard.check(root)` in a test | pass `guardSources(root)` from `@ultimat3/cli` as the second argument |
| 41 | `checkAppBoundaries`, a `switch` over `BuildTarget` | delete the import; add `case 'prebuilt':` |
| 42 | a hand-written e2e driver | read the third argument, `{ timeoutMs }` |
| 43 | a hand-written `E2eApp` double | you build one. `E2eApp` has a required `log(): string` — the spawned app's bounded output, which a failed e2e test now prints (its last 40 lines). Add `log: () => ''` |
| 44 | `runJobs` in a test | a test relied on it calling the body directly. Each pass is a real worker's `tick()`: keyed `concurrency` waits, `whenBusy: 'fail'` refuses with `X_JOB_KEY_BUSY`, and runs claimed in one pass run concurrently. A test that expected two runs of one key to both complete sees a refusal or a wait |
| 45 | `clock.advance()` past the visibility timeout in a `runJobs` test | a run is in flight while the test advances. `runJobs` renews its lease on the test clock as a real worker does, so the lapse is `X_JOB_LEASE_LOST`, as it would be in production. A test that cancels a running job then awaits `runJobs.drain()` adds `clock.advance(1)` after the cancel |
| 46 | the jobs event bus in a test | a test published an event in `beforeAll` and read it in a test. The app's test preload resets the bus before every test: publish inside the test |
| 47 | a non-private workspace package with a `src/**/*-fixture.ts` | you publish one. Its `files` must carry `!src/**/*-fixture.ts`, and a fixture reachable from an entry point is `X_PACKAGE_SHAPE` naming the file to rename. Private packages — every generated app's — are exempt |
| 48 | `og:*` / `article:*` / `twitter:*` on a `robots: { index: false }` page | a test or a crawler expected them. A document that may not be indexed carries none |
| 49 | `defineAdmin` | always: `defineAdmin({ entities, db })` (`adminEntitiesOf(db)` lists every entity on the handle). Delete each `page.tsx` under an admin URL, the `AdminRepo` adapter and the admin action routes. Without `db`: `X_ADMIN_REPO_UNBOUND`; a leftover page: `X_ROUTE_DUPLICATE` |
| 50 | `guardedPage`, `AdminRouteConfig.component`, `RegisteredRepo`, `adminRouteConfig(route)` | `guardedScreen(app, route, body)` or `route.respond(…)`; `adminRouteConfig(app, route)`. The admin view components take no handlers and no `loading` |
| 51 | `AdminList`, `pageRequestOf`, `adminList` | you render the list yourself: `hrefFor={(location) => listHref(basePath, resource, location)}` plus `request`, `scope`, `counts`. An unknown URL parameter is `X_ADMIN_FILTER_INVALID`, not ignored |
| 52 | the tenant column in the admin | a form posted it. It is stamped from the actor; the posted value is ignored |
| 53 | `describeRoutes()`, `Stylesheet` | you list routes or build a `Stylesheet` by hand: mounted routes carry `mount`, a stylesheet carries `claimed` |
| 54 | `/admin/jobs/*`, a hand-written jobs page or nav item | always: every `defineAdmin()` now serves the jobs dashboard — resources `x_jobs`, `x_job_queues`, `x_job_tasks`, `x_job_workers` and the overview at `/admin/jobs`. Delete the page and the nav item; a `pages:` entry at those paths is `X_ADMIN_PAGE_PATH_INVALID`. A test that renders `/admin/jobs` installs a queue first: `setJobDriver(createMemoryDriver())` |
| 55 | `defineAdmin({ jobs })`, `AdminApp.jobs` | delete both: the dashboard reads the queue itself. TS2353 names the site |
| 56 | a hand-written `AuditLog`, or a caller of `entries()` | `entries(query)` is async and takes `AuditQuery` (`entity`, `entityId`, `actorId`, `orgId`, `limit`, `before`, `changes`): write `await log.entries(…)`. A custom log adds `atomic(run)` and `kind` |
| 57 | `InvokeResult` | you read `decision` off a failure. Failures carry `kind: 'denied' \| 'not-applicable' \| 'invalid'`; narrow on `kind === 'denied'` first |
| 58 | a posted row action's redirect | a test asserts its `Location`. It is the row (303), not the list |
| 59 | a row-scoped resource's create and update | a write put a row outside the actor's `rows(actor)`. It is refused before the repo is called and audited as `admin.error.row-out-of-scope`. A text `gt`/`lt` row scope cannot be decided here and refuses every write |
| 60 | an action on a row the actor cannot see | it ran. A row that is gone or outside `rows` is refused, `when` or none: `X_ADMIN_ACTION_NOT_APPLICABLE`, 409, the same over MCP |
| 61 | `permissionsForOperation('admin', op)` | you read a second element. It answers one permission (`['admin:read']`), not the same one twice |
| 62 | stored scraping sessions | always. Step 13. **Sessions and refusal markers stored before 23.0.0 are deleted on first load**, so every run logs in again, and a credential the site had already refused is presented once more. Correct it first on a site that locks an account after repeated failures |
| 63 | `storageSessionStore(disk)`, `artifacts: { storage }` | pass a thunk: `storageSessionStore(() => disk('sessions'))` |
| 64 | a hand-built `PromptRequest`, `AuthContext`, `ScrapeSecrets`, `ScrapeReport`, `SessionInit`, a `createPrompt` call | add the members TS2741 names; `createPrompt({ scrape, handler, page, runId, clock, … })` |
| 65 | `meta.cdpUrl` of `X_SCRAPE_CDP_ATTACH_FAILED` | you read the full URL from it. It is `wss://host:port` |
| 66 | `localBrowser({ proxy })` with credentials | your launcher's page has no `authenticate()` (`X_SCRAPE_EGRESS_UNSUPPORTED`). Upgrade the launcher or drop the credentials from the URL |

Entry 11, the rewrite for each raw request:

| It was | Write |
|---|---|
| `fetch('/api/…', { method: 'POST' })` — an action | `await browserClient.<action>(input)` |
| `fetch('/_x/query/…')` — a read | `useQuery(<QUERY_REF>, input)`; outside a component, `await browserQueries.<query>(input)` |
| `new WebSocket(…)` / `new EventSource(…)` | `useQuery(<QUERY_REF>, input)` for rows, `useChannel(<CHANNEL_REF>, params, { onEvent })` for events |
| an upload, `fetch` or XHR to a signed URL | `await uploadFile({ file, grant, onProgress })` from `@ultimat3/storage` |
| anything else | `await clientTransport({ method: 'GET', url })` from `@ultimat3/core/page` |

An app scaffolded before 23.0.0 has no `apps/web/shared/browser-client.ts`; write it as
[Client data](Client-Data) shows, and add `export type Api = typeof api` to `apps/web/api/index.ts`.

### Where the sites are

```sh
grep -rnE "fetch\(|new (WebSocket|XMLHttpRequest|EventSource)\(" apps packages --include=*.tsx --include=*.ts | grep -v -E "route\.ts|\.test\.ts"
grep -rnE "\.run\(\{|ack\(|nack\(|E2eApp|createPgEventBus|storageSessionStore\(|createPrompt\(|guardedPage|adminRouteConfig\(|checkAppBoundaries|pathStyle|exportRows\(|\.entries\(|InvokeResult|permissionsForOperation\('admin'" apps packages --include=*.ts --include=*.tsx
grep -rlE "page\.tsx" apps/admin
grep -rlE "defineAdmin\(" apps/*/src
ls apps/admin/src/pages 2>/dev/null
grep -rnE "x g [a-z:]+ .*--(live|feature)" scripts package.json .github 2>/dev/null
```

The `typecheck` step finds entries 23–29, 34, 37, 39–43, 50, 51, 55–57, 63 and 64. The gate finds
3, 4, 7, 11–16, 47 and 54; `x db migrate` finds 6; `x g` finds 18 and 19. It does not find entry 2
(a worker that misses a side-effect registration logs it at boot), 20, 21, 32, 33, 36, 44–46, 48,
58–61 or 62 — run the unit, job, live and scraping suites, and read the first boot's log.

### Mounted admin pages that keep your shell (27.1+)

A 22.x console that mounted each `pages:` entry in its own `<path>/page.tsx` — the app's frame
around `adminRouteFor(…).component`, islands declared in the mount — does not have to fold into the
admin's layout. Upgrade to 27.1.0 or later (an earlier 23–27 has no seam: the island is
`X_ISLAND_NOT_HYDRATED`, the file `X_ROUTE_DUPLICATE`), keep every file, and make one edit per
mount plus one in the shared helper:

| In | 22.x | 27.1+ |
|---|---|---|
| each `<path>/page.tsx` | `const mounted = adminRouteFor(admin, path)` (or your `mountedPage(page)`) FIRST, the `island()` calls after it | the `island()` calls first, then `export const config = claimAdminRoute(admin, path, { hydrate, budget, navigation, load })` LAST — its `defineRoute` drains them |
| each `<path>/page.tsx` | `defineRoute({ render, offline, policy: mounted.policy, meta, cache, load: () => …mounted.component({ ctx, params, url })… })` | nothing: `render`, `offline`, `policy`, `meta`, private `no-store` and the guarded body are the claim's. Drop `cache: 'no-store'` (the default for a gated page) and `meta` |
| the page component | `props.data` = your `load`'s object, `body` from `route.component` | `props.data: AdminClaimData<YourShellData>` — `body`, `status`, `denied` (the body is the refusal, with its own `<h1>`), `titleKey`, `nav` (`admin.navFor(ctx)`), and `app` = what your `load` returned |
| the shared mount helper | a `load` that resolved the actor, called the guarded component, computed `denied` with `decideAll`, read `navFor`, and `withStatus(403 \| 404, …)` | only the shell's own data: `load: ({ ctx, url, denied }) => ({ staffRole, mfaEnrolled, locale, path })`. Return `withStatus(404, data)` when the body asked for a 404; the 403 is the admin's |
| `/admin/page.tsx` (your own home) | a route at the base path | `claimAdminRoute(admin, admin.basePath, { load: () => loadHome() })` — the dashboard is claimable; `data.app` is your home's data |

`pages:` stays the source of the path, title, nav item and permission pair; only a `pages:` entry
or the dashboard can be claimed, and only by the config `claimAdminRoute` returned for that exact
path ([Admin dashboard → An admin page in your own shell](Admin-Dashboard#an-admin-page-in-your-own-shell)).

## 21.x → 22.0.0, entry by entry

**Twenty-three entries**, the `22.0.0` section of `CHANGELOG.md`. Entries 4, 7, 9, 10, 11, 12, 13, 14, 18, 20 and 21 are compile
errors, and so are parts of 3 (`planDeploy`'s fourth argument), 6 (a declaration with no `policy`)
and 19 (`selectTransport`'s second argument, `'redis'`). Entry 15 throws when a `sync` pod boots,
entry 19 when any realtime role boots with a transport and `NATS_URL` that disagree, and entry 6
when a channel module loads. Entries 1, 2 and 5 compile unchanged and refuse a string they used to
accept; entry 17 changes a `meta.code`, and entry 23 throws where a query silently answered `[]`.
Entry 3 also installs a **new** helm release beside the old one unless you name it. Entry 16 is a
dependency you can drop, entry 22 is one `x db gen` if `drift` asks for it, and entry 8 needs no
edit. 22.0.0 is plan 101's deep sweep: every framework package, both tracked apps and the deploy
path.

**TypeScript 7 from here on — move it before this hop.** 22.0.0 added
`packages/cli/src/cdp-shot-keys.ts`, and `@ultimat3/cli` ships its `.ts` source: under TypeScript 6
with `exactOptionalPropertyTypes` it fails TS2769 at 26:43, in your typecheck, on every release from
22.0.0 through 31. `bun add -d typescript@^7.0.2` in every workspace that declares it — what `x new`
has scaffolded since 20.0.0 (`TYPESCRIPT_VERSION`). Not a `CHANGELOG.md` entry, so not counted above.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `t.date` | you send a date that is not ISO-8601 in shape (`'March 14, 2026'`, `'3/14/2026'`, `'12'`). It is refused at validation now (`coerceQuery` no longer rewrites it). `new Date` read it at the host's local midnight, so the stored day depended on `TZ`. Send `'2026-03-14'`. Epoch-ms numbers and `Date` objects are unchanged |
| 2 | `timestamp()` columns | you write a string with no `Z` and no offset (`'2026-03-14T09:00'`) or a non-ISO one. Refused now; it used to be parsed in the host's zone. Write `'2026-03-14T09:00:00Z'` or a `Date` |
| 3 | `x deploy --method helm`, `planDeploy` | you deployed with helm before. The release is now named after `app.config.ts`'s `name`, not the literal `app`, so the next deploy installs a **second** release beside the old one. Keep the old one with `x deploy --method helm --release app`, or `helm uninstall app` after the new one is up. The deploy now waits for the rollout (default `--timeout 15m`) and reports `data.rollout`. `planDeploy(image, 'helm', root)` needs a fourth argument, `{ release, namespace, timeout }`. `--release`, `--namespace` and `--timeout` are refused on `--method compose` |
| 4 | `invokeAdminAction({ … expectedConfirmation })` | you pass `expectedConfirmation`. Delete it; the gate derives the token from the action's entity and `subject.id`, and the browser still echoes `confirmationToken(entity, id)` in `confirmation`. With both fields omitted a destructive action used to run unconfirmed; it is refused now |
| 5 | `@ultimat3/ui` `DateTime`, `toDate` | you pass a non-ISO string (`'August 14, 2026 09:00'`, `'8/14/2026'`). Pass an ISO date, a date-time with `Z` or an offset, or a `Date` |
| 6 | `channel(name, { … })` with no `policy` | a declaration omits it. It is a type error and throws `X_CHANNEL_DECLARATION_INVALID` at load. A public channel says so: `policy: allow('public')`. `ChannelDescription.policy` is `string`, no longer `string \| null` — delete a `null` branch |
| 7 | a custom `QueueStore` or `LocalStore` | you implement one. `QueueStore.save(state)` → `write(change: QueueChange)`, and `LocalStore.saveQueue(scope, state)` → `writeQueue(scope, change)`: one change per mutation, by key. Whole-queue records a 21.x page wrote are converted on first read, so queued writes survive the upgrade. The shipped stores need nothing |
| 8 | the page's SharedWorker | nothing to edit. The worker is named per build now (`workerName(scope, buildId)`, internal), so tabs of two deploys never share a socket host |
| 9 | `ChangeOp` | you `switch` over it exhaustively. Add `case 'truncate':` — a rowless change: a `TRUNCATE` empties the affected live windows and starts a new epoch on every open channel topic |
| 10 | `Result`, `Ok`, `Err`, `ok`, `err`, `map`, `mapErr`, `isOk`, `isErr`, `tryCatch`, `unwrap`, `unwrapOr` from `@ultimat3/core` | you import any of them. Gone: `throw` an `UltimateError` and `try`/`catch` it |
| 11 | `X_USERS_TABLE`, `X_SESSIONS_TABLE`, `X_ACCOUNTS_TABLE`, `X_VERIFICATIONS_TABLE`, `X_API_KEYS_TABLE`, `X_USERS_MIGRATION_1_3` from `@ultimat3/auth` | you import them, or pasted them into a migration. Delete both: every boot applies `AUTH_TABLES` (the 1.3 upgrade included, as `add column if not exists`) |
| 12 | internals removed from package barrels | you import a runtime value that no other package used — `CHANGELOG.md`'s `22.0.0` section lists them per package (auth, ui, core, http, entity, query, mcp, ai, mail, notify, pwa, render, scraping, manifest). None is an error class, a code table or a documented API. Copy the constant into your app, or use the documented API it served |
| 13 | the e2e driver: `installE2eDriver`, `e2eFixtures`, `startE2eApp`, `e2eApp`, `e2eBaseUrl`, `e2eBrowser`, `openE2eBrowser`, `cdpConnect`, `cdpE2eTab`, `findChrome`, `launchChrome`, the `Cdp*Error` / `E2e*Error` classes and their types, from `@ultimat3/cli` | you import any of them. Import them from `@ultimat3/testing`; the test preload is `@ultimat3/testing/e2e-preload`. `FRAMEWORK_SCRIPTS` and `FRAMEWORK_INLINE_SCRIPTS` stay on `@ultimat3/cli`. The `X_E2E_*` / `X_CDP_*` codes are unchanged |
| 14 | `entityRow`, `camel` from `@ultimat3/realtime/server` | you decode WAL tuples yourself. `entityRow(physical)` → `entityRow(relation, physical, 'before' \| 'after')`; it decodes through the registered entity (`decodeRow`, `.column()` renames and money included) and refuses a table with no registered entity (`X_REPLICATION_PROTOCOL`). `camel` is gone |
| 15 | a `sync` role on a real database | it has no reachable change feed. It refuses to boot with `X_REALTIME_TOPOLOGY`; it used to come up healthy and deliver nothing. Set `NATS_URL` on `web`, `sync` and one `replicator`, or leave `sync` off. (`x dev --role sync,replicator` runs both in one process, for development.) The scaffolded chart (`roles.sync.enabled: false`) and Compose file (`replicas: 0`) ship `sync` off, with the enable recipe beside the switch; a chart or compose file you copied earlier keeps whatever it had |
| 16 | `x shot`, `x shot --island`, the `ui.*` MCP tools | you installed `puppeteer-core` for them. They drive Chrome over raw CDP on the e2e step's launcher now: `bun remove puppeteer-core` if nothing else imports it. `X_SHOT_BROWSER_MISSING` now means "no Chrome to launch" — `export CHROME_PATH=<binary>` where Chrome is not at `/usr/bin/google-chrome` or the other probed paths, or pass `--cdp-url`. A request to a host off the allow list is refused inside the browser and recorded as `refused: "host"` in the verdict |
| 17 | `ui.interact` step failures | you match `meta.code` against `X_SCRAPE_*`. A failed step carries `X_SHOT_ELEMENT_MISSING`, `X_SHOT_ELEMENT_UNREADY` or `X_SHOT_KEY_INVALID` now |
| 18 | `backoffDelay` from `@ultimat3/realtime` | you import it. Import core's: `import { backoffDelay } from '@ultimat3/core'`, and pass `attempt: n + 1` — realtime's copy counted from 0, core's counts from 1. A failed channel catch-up now retries after the base wait, not twice it |
| 19 | `realtime.transport`, `NATS_URL`, `selectTransport` | your deploy relied on `NATS_URL` alone to pick the bus. `realtime.transport` decides now: `'nats'` dials the variable `realtime.urlEnv` names and refuses the boot (`X_CONFIG_INVALID`) when it is unset — it used to fall back to in-process in silence — and `'memory'` with `NATS_URL` set refuses too. Set `transport: 'nats'` where the fleet shares a bus, or unset `NATS_URL`. `realtime.enabled: false` now starts no `sync` node and no replicator. `transport: 'redis'` (never built) no longer typechecks. `selectTransport(env)` → `selectTransport(env, { transport, urlEnv })` |
| 20 | `startLiveReplicator`, `LiveReplicator`, `LiveReplicatorOptions` from `@ultimat3/testing` | you import them — a live-query test or a hand-rolled dev boot. Import them from `@ultimat3/realtime/server`; `@ultimat3/testing`'s `subscribe` fixture needs nothing |
| 21 | `@ultimat3/cli`'s barrel | you import anything from it but `newCommand`, `dbCommand`, `verifyCommand` and the documented API — 236 internals are gone (command objects, scan internals, report helpers, option types). `maskLiterals` / `stripComments` → `import { maskLiterals, stripComments } from '@ultimat3/core'`. The CLI no longer depends on `@ultimat3/scraping`, so a workspace that reached scraping through it declares it itself |
| 22 | `x db gen`'s schema hash | `x verify --only drift` reports drift right after the upgrade with no entity edited: the hash now uses core's `canonicalJson`. Run `x db gen` once. Neither tracked app needed it |
| 23 | a query's `sql: () => from(…)` over rows its loader `select`ed | the query filters (`where`) or sorts (`orderBy`) on a column the loader's `select({ … })` leaves out. That read used to answer `[]` in silence; it throws `X_QUERY_COLUMN_UNSELECTED` (`QueryColumnUnselectedError`) now. Add the column to the loader's `select`, or drop the filter if the loader already applies it. The reference app's `publicPostSlugs` was one — the blog prerendered no article until `publishedSlugs` selected `status` and `publishedAt` |

### Where the sites are

```sh
grep -rnE "from<|from '@ultimat3/cli'|LiveReplicator|puppeteer|X_SCRAPE_|backoffDelay|selectTransport|transport: 'redis'|expectedConfirmation|planDeploy\(|\bResult<|\b(tryCatch|unwrapOr|mapErr)\(|X_(USERS|SESSIONS|ACCOUNTS|VERIFICATIONS|API_KEYS)_TABLE|X_USERS_MIGRATION_1_3|saveQueue|entityRow\(|\bcamel\b|case 'delete':" apps packages --include=*.ts --include=*.tsx
grep -rnE "from '@ultimat3/cli'" apps packages scripts --include=*.ts | grep -E "e2e|cdp|Chrome|E2e|Cdp"
grep -rnE "channel\(" apps packages --include=*.ts | grep -v policy
```

The `typecheck` step finds every removed name, `planDeploy`'s arity and a missing `policy`. It does
not find a non-ISO date string in a fixture, a seed or a client — those fail at validation, so run
your contract and e2e suites — nor a helm release still named `app`.

## 20.x → 21.0.0, entry by entry

**Twenty-seven entries.** Entries 1–3, 5, 8, 9, 11–17, 20–23 and 27 are compile errors. Entry 24
is a stale file one rebuild replaces, entry 25 is a `budgets` finding, and entry 26 is capacity
planning, not code. Entry 10
throws when the module loads, and entry 18 when `docker compose up` starts. Entry 19 is a
number that means something else. Entries 4, 6 and 7 compile
unchanged and answer differently: a wider `isSuperseded`, a coded error where a bare `TypeError`
or `SyntaxError` used to arrive, and a new response body for non-framework HTTP clients. Entry 2
also changes what `'last-write-wins'` keeps, and entry 8 leaves two error codes that nothing
throws. 21.0.0 is the client data layer: one record store per tab, one HTTP seam and one socket
per origin. The entries are `CHANGELOG.md`'s `21.0.0` section.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `AsyncState` | you import it from `@ultimat3/ui`. It moved to `@ultimat3/core` unchanged, and ui does not re-export it. `import type { AsyncState } from '@ultimat3/ui'` → `import type { AsyncState } from '@ultimat3/core'`, plus `@ultimat3/core` in that workspace's `dependencies` if it is missing. `AsyncRegion`, `asyncBranch`, `AsyncBranch` and `AsyncFlags` stay in ui |
| 2 | a mutator's `conflict: custom(merge)` | you wrote a `merge`. It now receives the local and server **rows** of the record, not the mutator's parsed outputs: `custom<PostRow>((local, server) => ({ ...server, title: local.title }))`. The output-shaped merge never ran. Realtime's rebase holds rows, so it dropped the policy without a word and used its default. Also: `resolveConflict` moved to `@ultimat3/core` (its answer is `Row`, so narrow it); `Conflict`, `CustomConflict` and `strategyOf` are gone from `@ultimat3/action`, and `strategyOf(c)` is `typeof c === 'string' ? c : c.kind`. **No compile error warns you** that `'last-write-wins'` now keeps the local row only when its `updatedAt` is newer than the server's. A row with no numeric clock resolves to the server's |
| 3 | `ConflictLike`, `custom`, `CustomMerge`, `MergeArgs` or `ConflictStrategy` from `@ultimat3/realtime` | you import any of them. Types: `import type { ConflictPolicy } from '@ultimat3/core'`. Realtime's own `custom(({ local, base, server }) => …)` becomes action's `custom((local, server) => …)`: no `base`, and the merge must return a row with a string `id`, or the rebase throws `X_REBASE_CONFLICT`. **Delete any branch that returned `null` to accept a delete.** The merge is no longer called when the server deleted the row or the client never held one; the server's answer lands as it is |
| 4 | `isSuperseded(error)` | you took `true` to mean `X_SUPERSEDED`. It is also `true` for `X_CLIENT_SCOPE_CHANGED`, a read in flight when the page changed principal. Code that branches on `isSuperseded` needs nothing; code that needs the specific code reads `error.code` |
| 5 | `QueryRequestFailedError`, `QueryProblem` from `@ultimat3/query` | you import either. A query's failure is a plain `UltimateError` now: `if (e instanceof QueryRequestFailedError)` → `if (isUltimateError(e))`, then switch on `e.code`. A query's non-2xx with no framework code is `X_CLIENT_TRANSPORT_FAILED`, not `X_RPC_FAILED`, so update a match on the old code |
| 6 | a typed client's network fault, non-JSON 2xx, or non-2xx with no framework code | you catch `TypeError`, `SyntaxError` or `RpcFailedError`, or match `'X_RPC_FAILED'`, around `rpc()`, `.client()`, `queryClient()` or `@ultimat3/storage`'s `uploadFile()` on its no-XHR fallback (`fetchSignedPut`). All of them are `X_CLIENT_TRANSPORT_FAILED` now: `if (isUltimateError(e) && e.code === 'X_CLIENT_TRANSPORT_FAILED')`. `RpcFailedError` still exports and nothing throws it, so an `instanceof` check against it compiles and never matches. `RemoteActionError` (the server's own code) and `X_CONTRACT_DRIFT` are unchanged |
| 7 | the body and OpenAPI `200` of an action whose output references an entity row | something other than an `@ultimat3/*` client reads it: a generated SDK, `curl`, a test posting with `fetch`. Under `x-ultimate-records: 1` the output is `body.data`, beside `records`. Regenerate an SDK from the new `openapi.json`. `rpc()` and `.client()` strip the envelope, so typed callers need nothing |
| 8 | `@ultimat3/pwa`'s background sync | you pass `backgroundSync: { flushEndpoint }` to `generateServiceWorker`, import `DEFAULT_FLUSH_ENDPOINT` or `BackgroundSyncOptions`, call `backgroundSyncSource(opts)`, or mounted `/_x/outbox/flush` yourself. Delete the option and the imports, call `backgroundSyncSource()` with no arguments, and delete the route. The worker now posts `OUTBOX_DRAIN_MESSAGE` to open tabs, and the page's outbox replays. `pwa.backgroundSync: true` in `app.config.ts` is unchanged. **Also delete any branch matching `X_PWA_SYNC_FLUSH_FAILED` or `X_PWA_SYNC_INCOMPLETE`:** both stay registered, nothing throws them, and such a branch compiles and never runs |
| 9 | `ClientScope.principal` | you narrow it with `!== null` and use it as a `string`. It is `string \| null \| undefined` now. `undefined` is an unscoped page, rendered for nobody, for which nothing is persisted. Test `typeof principal === 'string'`, and give a `switch` an `undefined` arm |
| 10 | a mutator declaring `conflict: 'last-write-wins'` | its entity has no **number** `updatedAt` the server writes (a `timestamp()` string does not count), or its output carries no entity row. It now throws `X_MUTATOR_CLOCK_MISSING` when the module loads. Add `updatedAt` as a number column (epoch ms) that the server writes on every update, or declare `conflict: 'server-wins'`. Without a clock the server row already won every time, so `'server-wins'` changes no behaviour |
| 11 | `setLiveClient`, `clearLiveClient`, `hasLiveClient`, `LiveClient`, `ClientSocket` | your island builds a `LiveClient`. Delete the socket adapter, the sync-URL module, `new LiveClient(…)`, `client.connect()` and `setLiveClient(client)`. Add `installRealtime({ signal: createSignal })` in `mount` before the first render. `hasLiveClient()` → `hasPageSocket()`. `client.subscribe(topic, fn)` → `useChannel(decl, params, { onEvent, onPresence })` or `usePresence(decl, params)` |
| 12 | `useLive`, `LiveRows`, `LiveInput`, `liveHookFor` | you read a live query. `useLive<Row>({ name }, input)` → `useQuery<Row>({ name, live: true }, input)`. `feed.state() === 'live'` → `feed().status === 'ready'`, the rows are `feed().data`, and `unsubscribe()` → `release()`. Delete `liveHookFor` bindings |
| 13 | `IdentityMap`, `privateScope`, `rowKey`, `RowScope`, `RowKey` | you import them. `RecordStore`, `recordKey(type, key)`, `RecordKey`; read one record with `useRecord(type, key)` |
| 14 | `createOpfsLocalStore`, `RebaseLog`, `reconcile`, `rebaseFrame`, `strategyName`, `serverRenderLiveClient`; the journalling `MemoryLocalStore` / `LocalStore` | you pass a store, queue or log to the client, or use them in a test. Delete them: the optimistic apply needs nothing now. `MemoryLocalStore` and `LocalStore` still export, but name the **persistence** store now (`rows`, `write`, `queue`, `wipe`), not 20.x's journal (`apply`, `rollback`, `commit`), so code written against the old shape stops compiling. Durable offline writes ship: an entity declared `persist: true` is restored from IndexedDB by the page boot (`openLocalStore`, `pageLocalStore`), and its queued mutations replay through `pageOutbox()` |
| 15 | `useMutation`, `useMutationQueue`, `MutatorLike` | you call `drain()`, set `entity:` on a `MutatorLike`, or re-query after a write. Delete `drain()` and `entity:`. The call resolves with the action's output, so read it directly. Writes go over HTTP, so a mutation now persists where it used to answer `X_NOT_IMPLEMENTED`. With no response at all (`meta.failure: 'network'`) the call resolves `undefined` and the write is queued; code that needs the output checks for it. A `'status'` or `'body'` failure still rejects |
| 16 | sync protocol 3; `createSyncNode({ onMutate })`, `MutationHandler` | you run a `sync` node. Delete `onMutate`, and redeploy clients and nodes together: a v2 client and a v3 node refuse each other with `X_PROTOCOL_VERSION` |
| 17 | `topic` / `Topic` from `@ultimat3/realtime/server` | you import it there. Import it from `@ultimat3/realtime` |
| 18 | Compose deploys: `docker-compose.prod.yml`, the scaffold, both tracked apps | you deploy with Compose. `web` now refuses to start without `SYNC_URL`. Set `SYNC_URL=ws://<host>:3001/_x/sync` in `.env.production` and run Compose with `--env-file .env.production` (`x deploy` does), or proxy `/_x/sync` to `sync` and set `SYNC_URL=wss://<host>/_x/sync`. A copied compose file adds the same line to `web` |
| 19 | `x verify --json` → `data.durationMs` | you sum step times or read the total as a sum. It is wall time now; the static steps overlap the serial suites |
| 20 | the `presence` frame, `PresenceFrame` | you read rosters. Declare the room `channel(name, { …, events: true })` and read `readPresence(frame.event)` in its events handler; a roster is an `events` frame `{ presence: op, members, total? }` now |
| 21 | `ChannelHub#guard`, `subscribe(socket, topic)`, `publish(topic)`, `publishFrame`, `channelFrame`, `TopicGuard*`, `nodeId`, `{ kind: 'topic' }` | you run a hub. Declare each channel with `channel(name, { params, policy, row?, catchUp, records?, events? })`. Build the hub as `new ChannelHub({ transport, sockets })`. `guard` → the declaration's `policy`; `publish(topic, event)` → `hub.publishEvent(decl, params, event)`. Delete `nodeId`. An undeclared name is `X_TOPIC_FORBIDDEN` |
| 22 | `LocalTable`, `LocalRow`, `tx.<type>.insert(row)` / `upsert(row)` / `update(id, …)` | you write rows in a `local` twin, or type one. Tables are addressed by record key: `tx.posts.insert(post.id, post)`, `upsert(key, row)`, `update(key, patch)`, `delete(key)`, and `get(key)` / `all()` to read. `LocalRow` is gone: `LocalTable<Post>` |
| 23 | `cdpE2ePage`, `CdpE2ePageOptions` from `@ultimat3/cli` | your e2e suite opens a page itself. Use `openE2eBrowser()` and its page tab, `session.newTab()` for a second tab, or `cdpE2eTab({ … })` on an existing connection |
| 24 | `.x/build-stats.json` | you ran `x build` before upgrading. Every budgeted route reads `X_BUDGET_UNMEASURED` until `x build --target static` runs again, because the stats file carries the measurement rules that wrote it and v1 files are not read |
| 25 | `hasPageSocket()` as a guard in page code | a module no island imports calls it (an offline banner, an update prompt in a layout). The `budgets` step now reports it as `X_LIVE_ROUTE_NO_ISLAND`. Move the module into an island: `x g island <route-dir> --at <route-dir>`, import it from the island's `mount()`, declare `island({ src })` |
| 26 | a browser's reconnect backoff | you sized a sync node on the 30 s spread of reconnects. Browsers now redial within 4 s (`equal` jitter from 500 ms). Check the node's `AcceptBudget` sheds a SIGKILL herd arriving in 2–4 s. Nothing to change in app code |
| 27 | `LaunchedBrowser.endpoint` from `@ultimat3/cli` | you launch Chrome yourself for tests. `cdpConnect(browser.endpoint)` → `browser.connection`, which is already answering over the debugging pipe. `cdpConnect(url)` remains for a remote browser |

### Where the sites are

```sh
grep -rnE "import type \{[^}]*AsyncState[^}]*\} from '@ultimat3/ui'" apps packages --include=*.ts --include=*.tsx
grep -rnE "ConflictLike|ConflictStrategy|CustomMerge|MergeArgs|CustomConflict|strategyOf|resolveConflict|custom\(|QueryRequestFailedError|QueryProblem|X_RPC_FAILED|instanceof (TypeError|SyntaxError|RpcFailedError)|isSuperseded|flushEndpoint|DEFAULT_FLUSH_ENDPOINT|BackgroundSyncOptions|outbox/flush|X_PWA_SYNC_|\.principal|last-write-wins|LiveClient|useLive|liveHookFor|IdentityMap|rowKey|privateScope|LocalStore|RebaseLog|reconcile|serverRenderLiveClient|drain\(|onMutate|realtime/server|PresenceFrame|\.guard\(|publishFrame|channelFrame|TopicGuard|nodeId" apps packages --include=*.ts --include=*.tsx
```

The `typecheck` step finds every removed name for you. It does not find a `custom(` merge whose
type argument is still the output type: `custom<TRow>` takes any object type, so that merge
compiles and reads `undefined` for every output field that is not a column of the row. The second
grep lists every `custom(`. Read each one.

## 19.x → 20.0.0, entry by entry

**Both entries are `@ultimat3/ui` component behaviour, and neither changes a type** — so nothing
fails to compile and nothing throws. They change what a screen DOES, which is why they are a major:
a silent rendering change is worse than a build error, and you would have found these by looking.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `DataTable` while reloading | you relied on skeletons appearing on every load. A FIRST load (`rows: []`) still renders skeletons; a RELOAD now keeps the existing rows, dimmed, under `aria-busy`. Replacing rendered content with placeholders on every refresh is a second layout change for no news, and it is what makes a fast list feel slow — the reader has already read those rows, and taking them away to say "loading" tells them nothing they can act on. No edit if you pass fresh `rows` on each load, which is the ordinary case. If you genuinely want the placeholder back on a refresh, pass `rows: []` while the fetch is in flight |
| 2 | `Button` with `loading` | you style `button[disabled]`, or you assert on the `disabled` attribute in a test. `loading` no longer sets the native attribute — it sets `aria-disabled` + `aria-busy` and refuses the click in `onClick` with `preventDefault()`. The click is still refused; the mechanism moved. A `disabled` control loses focus the moment it becomes disabled — mid-flow, with no announcement — is exempt from the WCAG contrast minimum precisely because nobody is meant to read it, which is wrong for a control you are asking someone to WAIT on, and it does not actually prevent a double submit, because that race is server-side and always was. The edit is one selector: style `button[aria-disabled='true']` beside `button[disabled]`, and assert on `aria-disabled` |

**`defineTheme()` can now refuse your brand** — `X_UI_CONTRAST_INSUFFICIENT`. Listed here rather
than as a third entry because it throws at declaration with the measured ratio, the required one and
the role to move, so it cannot ship silently and needs no search. An override whose RESOLVED
channels put a pairing below WCAG 2.2 AA (4.5:1 text, 3:1 focus ring, 1.4:1 border) fails at boot.
Only pairings your brand can have CHANGED are measured — blaming an app for the framework's own
colours is how a rule gets switched off. The usual defect is half a pairing: a new `accent` against
the shipped white `accent-fg`. `@ultimat3/ui` exports `contrastRatio` and `roleContrast` so you can
measure a candidate before shipping it. AA and never APCA: APCA is not a standard, and AA is the
operative legal benchmark.

**Nothing else in this release costs an edit.** The five new app guards ship in `x new` only; an
existing app gains one with `x g guard <name>` (since 23.0.0; `x doctor --json` lists the shipped
ones it lacks in `data.guards.missing`), one file per rule, and deleting one drops that rule. `x shot --all-islands` is additive, and
`x g island` / `x g resource` now write a `.island.states.ts` beside what they generate.

## 18.x → 19.0.0, entry by entry

**Both entries cost an edit only if you had `pwa.enabled: true`** — the same block 18.0.0 grew, for
the same reason one release later: 18.0.0 wired the web manifest and left the service worker with
zero callers, so `pwa.offline` steered nothing and `/offline` was a path no build precached.
`x dev`, the container and `x build --target static` all emit `sw.js` and `x-sw-register.js` now,
and the config had to be able to say what they emit.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `AppConfig.pwa.offline` | you set `pwa.enabled: true`. It was `'precache' \| 'runtime' \| 'network-only'` — an app-wide **default** for a field `defineRoute` makes **required** on every route, so it defaulted nothing and was read by nobody. It is now `{ fallback, image, font, neverCache }`, and **`fallback` is required** once `enabled` is true: an absolute route path, screened at `defineConfig` rather than at `x build`. The edit is one line — `offline: 'runtime'` → `offline: { fallback: '/offline' }` — plus a route at that path. A relative value is refused because it resolves against whatever document registered the worker, so `offline` served under `/posts/1` is `/posts/offline`: a 404 cached as the answer to every offline navigation. **Or set `pwa.enabled: false`.** Per-route `offline:` is unchanged, and is still where the strategy is declared |
| 2 | `x new`'s scaffold | you regenerate an app, or you copied the old scaffold. The offline fallback is `apps/web/site/offline/page.tsx`, not `apps/web/app/offline.tsx`: the directory is the URL and `<name>.tsx` is not a route file, so the old path shipped a component nothing imported and left `/offline` a URL that did not exist. `site/` and `render: 'static'` deliberately — the document that answers a lost network must render with no network, no session and no database, which `app/` (`ssr \| stream`) cannot promise. An existing app moves the file and adds `offline: 'precache'`, `hydrate: 'never'` and `robots: { index: false }` to its `defineRoute` |

**`x build --json` renames one field**: `precacheWarnings` → `serviceWorkerWarnings`, and the
terminal row is labelled `service-worker`. It is listed here rather than as a third entry because
no released build ever wrote the old key — `PrecacheManifest.warnings` had no reader at all until
this release. The list carries the precache byte ceiling **and** `pwa.push: true` with no VAPID key
to sign a subscription with, which is the one PWA capability still unwired.

## 17.x → 18.0.0, entry by entry

**Two of the five cost an edit only if you had `pwa.enabled: true`**, which until this release did
nothing at all — no Ultimate app had ever served a web manifest, so the block was a switch with no
reader. **One is `bun upgrade`.** The other two are types.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | the Bun floor, `>=1.4.0` in `engines.bun` and in `x`'s own check | you run Bun below 1.4.0. **The edit is `bun upgrade`.** The floor said `>=1.3.0` while `x test` emitted `bun test --isolate`, a flag Bun introduced in **1.3.13** — so on 1.3.0..1.3.12 the gate's dominant step died on an unknown flag and `x doctor` called the runtime fine. `1.4.0` rather than `1.3.13` because a floor is a claim about a runtime somebody tested: CI pins `1.4.x` and both images build on `oven/bun:1.4-*` |
| 2 | `AppConfig.pwa` | you set `pwa.enabled: true`. It now also requires `pwa.name` and `pwa.colors.light` / `pwa.colors.dark`, each with `themeColor` and `backgroundColor`. `defineConfig` refuses an incomplete block **at boot**, not at `x build`, and the `fix:` carries the whole block. There is nothing to derive them from: `app.name` is a slug, so an install prompt offering `ledger-demo` is wrong rather than rough, and a browser paints the install splash before a stylesheet loads. Raw hex is legal here — one of two places in an app it is, beside `theme.tokens` (itself removed in 25.0.0). **Or set `pwa.enabled: false`**, which is what it effectively was |
| 3 | `@ultimat3/pwa`'s exports | you import `PwaConfig`, `ThemeTokens` or `SchemeColors` from it. `PwaConfig` is now `WebManifestInput` — two exported types of one name with no map between them is axiom 1, and this was the one that lied: its doc said "the `pwa` block of `app.config.ts`" and it was the generator's input. `ThemeTokens`/`SchemeColors` are `PwaColors`/`PwaSchemeColors` from `@ultimat3/core`, which is where the config lives |
| 4 | `x test --json`, and four `@ultimat3/cli` exports | you read `data.shards[]` or `data.failed`, or import `planShards`, `shardArgs`, `SHARD_COMMAND_PREFIX` or `Shard`. `x test` runs one `bun test --parallel=N` now, so there are no shards to report: read `data.ok` instead of scanning for a failure and `data.reproduce` instead of rebuilding the rerun. `testArgs(…)` builds the argv, `filesIn(command)` reads the file list back out. `X_TEST_SHARD_FAILED` still exists and is `x test --worker I`'s alone |
| 5 | `ScrapeTarget` / `ScrapePage` | you implement either interface yourself. `ScrapeTarget` gains `setColorScheme` and `ScrapePage` gains `colorScheme`; a driver of your own stops compiling until it has both. Calling `@ultimat3/scraping` rather than implementing it costs nothing |

**`x test live --workers 8` now runs one worker, and that is a fix rather than a regression.** The
gate always ran `live` and `e2e` serially and the command did not, so the same files ran eight
processes under one entry point and one under the other. A logical replication slot is named at the
Postgres **cluster** level, so a per-worker database never isolated it. `--workers` is still
accepted and clamps to 1.

## 16.x → 17.0.0, entry by entry

**Three breaking entries, and all three are the same sweep**: a numeric option that used to accept
`NaN`, `±Infinity`, a fraction or a negative now refuses it. The refusal is at **boot or at the call
boundary**, never mid-request, so one `bun test` or one `x verify` surfaces every one of them at
once and each `fix:` line carries the edit.

**An app passing real numbers is unaffected.** An app that was passing `NaN` was not working: the
bound it declared was not being enforced, and nothing said so. `??` guards *nullish*, and `NaN` is
not nullish — so `Number(process.env.X)` on an unset variable walked past the default and landed on
the bound intact. `Math.max`, `Math.min` and `Math.floor` all propagate `NaN`, and this repo was
relying on all three as guards.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | Every numeric option in the table under 17.0.0's **Changed** heading — across `http`, `query`, `jobs`, `realtime`, `auth`, `ai`, `render`, `pwa`, `mail`, `manifest`, `mcp`, `notify`, `ui`, `scraping`, `testing`, `cli`, `admin`, `core`, `time` | you pass one a value that is not finite, or is fractional or negative where the option counts things. Read the row for the floor: **`0` stays legal wherever it means something** — `port: 0` asks the OS for a free port, `timeout: 0` is one look, `seed: 0` is a seed, `maxAgeSeconds: 0` is "revalidate every time", `concurrency: 0` is one worker |
| 2 | `http.trustedProxyHops` | you declare `0`. That was the **failure state, not a setting**: `forwarded.ts` returns `undefined` for `hops < 1`, so a declared `0` silently trusted nothing while reading as configured. The domain is `1…64`. It is a boot-owned key, so no app can write it — the blast radius is embedders calling `defineHttpConfig` directly |
| 3 | `search().page(input, { first })` | your page would **cut rows**. A window narrower than the read is now served when nothing is dropped, and refused — naming both edits — when rows would be lost. This is a *widening* against 16.x for the common case: `limit` defaults to 20 and `first` has no default, so `search({…}) + .page(input, { first: 10 })` used to mint a cursor that page two then threw on |

**`TRUSTED_PROXY_HOPS` widened from 1–16 to 1–64** and is listed here only so the change is not a
surprise: it accepts strictly more than 16.x did, so no configuration that worked stops working.

## 15.x → 16.0.0, entry by entry

**One breaking entry**, and it fires at `entity()` — before a migration exists, before anything
reaches a database. Nothing migrates, and an app whose patterns are already portable emits exactly
what it emitted at 15.x.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `c.<col>.matches(/re/)` refuses an unportable construct | your pattern uses `\b`, `.`, `\w`, `\s`, a backreference, a named group, an inline flag, a POSIX class, `\A`/`\Z`, `\x`, a leading `]` in a class, or a non-ASCII range endpoint |

### 1. `matches(/re/)` refuses what the two engines read differently

At 15.x this accepted **any** `RegExp` and emitted a maybe-equivalent POSIX pattern. That is the
defect, not the refusal: `matches(/\bfoo/)` shipped a CHECK that compiled cleanly, errored nowhere,
and enforced a **BACKSPACE** — measured on 18.4, `'foo' ~ '\bfoo'` is FALSE while `/\bfoo/.test('foo')`
is true. Two rules under one name, with nothing anywhere to report it.

Nothing is translated now either, and that is the mechanism: `pattern.source` is the string
`.test()` runs **and** the string spliced into the constraint. That is only safe because every
construct where the engines disagree is refused at declaration.

**How to find them:** run your entities — `bun test`, or `x db gen`. The refusal is at `entity()`
time, so one run surfaces every one, and each names the construct, its index, both readings, and
the repair.

| Construct | Measured on 18.4 | Write instead |
|---|---|---|
| `\b` | `'foo' ~ '\bfoo'` **false** — ARE reads BACKSPACE | a predicate: `matches((v) => /\bfoo/.test(v))`, app-only, `sql: null` |
| `.` | `'a\nb' ~ 'a.b'` **true**, JS false | `[^\n\r]` |
| `\w` `\W` | `'é' ~ '^\w$'` **true** — locale alnum class | `[A-Za-z0-9_]` |
| `\s` `\S` | `'\u00a0' ~ '^\s$'` **false**, JS true | `[ \t\n\r\f\v]` |
| `\A` `\Z` | anchor in ARE, a letter in JS | `^` / `$` |
| `\x` | `'Д' ~ '^\x414$'` **true** — ARE takes 3 hex, JS 2 | a predicate |
| leading `]` in a class | `[]a]` differs | `\]` |
| `\1`–`\9`, `(?<name>…)`, `(?i)`, `[[:alpha:]]`, non-ASCII range endpoint | backreference, named group, inline flag, POSIX class, collation-ordered range | a predicate |

Kept, and each measured to AGREE: literals, `^ $ | ( ) * + ?`, lazy quantifiers, `{n}`/`{n,}`/`{n,m}`,
`(?:` `(?=` `(?!` `(?<=` `(?<!`, `\d \D \n \r \t \f \v`, punctuation escapes, bracket expressions
with ASCII ranges, non-ASCII *members*, and `\uwxyz` at exactly four hex digits.

Two of those earn a note. **`\d` is in by measurement, not by reading** — POSIX pins `[[:digit:]]`
at the ten ASCII digits, and `'٣'`/`'５'` are false on both sides. **`\uwxyz` is in because Bun
escapes a regex literal's non-ASCII characters** (`/^é$/.source` is `^\u00E9$`), so refusing it
would have refused every i18n pattern written the ordinary way.

**The subset is falsifiable, not asserted.** One live test runs every refused construct against a
real server and asserts the two engines still disagree; another runs the kept subset and asserts
they agree. A future Postgres that grows JavaScript's `\b` turns those red rather than leaving a
stale exclusion in place.

### Not breaking, but you will see it

`x db gen` now emits `drop index` / `drop constraint` for a recorded index no entity declares.
At 15.x it emitted nothing, so those objects stayed on the database while the next sidecar stopped
recording them — and `drift` was green over it. Your first generation after upgrading may carry
drops you did not expect; read them, they are objects your entities genuinely no longer declare.
A recorded unique CONSTRAINT gets a `drop constraint … if exists` **before** the `drop index`,
because `drop index` on a constraint-backed index is `2BP01` and `if exists` does not suppress it.

## 14.x → 15.0.0, entry by entry

**One breaking entry**, and it is a compile error only for code that exhaustively switches over a
type it does not own. Nothing changes at runtime and no data migrates.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `DriftKind` gains `missing-check` | you `switch` over `DriftKind` with **no `default`** |

### 1. `DriftKind` gains `missing-check`

The same shape 4.0.0 recorded when it gained `changed-foreign-key`. Add a `default`, or handle the
new member:

```ts
case 'missing-check':
  // the snapshot names a CHECK constraint the catalog does not hold
  break;
```

**It compares `conname` and never the definition**, and that is not an optimisation — it is the
only comparison that can work. `pg_get_constraintdef` answers Postgres' *own rewriting*:
`status in ('draft','published')` comes back as
`CHECK ((status = ANY (ARRAY['draft'::text, 'published'::text])))`. Comparing that text against a
generated predicate would report a correct database as drifted, forever.

Only the **declared** side is judged, so a `NOT NULL` (`contype='n'` on PG17+), an `enumerated()`
column's old anonymous constraint and an extension's own constraints are all silent.

## 13.x → 14.0.0, entry by entry

**Eight breaking entries.** **Four** are compile errors the moment you upgrade (3, 4, 5, 8). **Two**
are security fixes that change behaviour with nothing failing to compile (1, 2). **One** changes the
text of a validation issue path (6), and **one** is a driver interface (7).

**No `app.config.ts` key moves.** No codemod: each entry names its own manual edit.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | a frame verb acts on the frame, not the parent document | never — a **fix**. `frame(…).fill()` used to clear the parent's same-id field and append to the frame's |
| 2 | a session key hashes each segment | never an edit — but **every stored session logs in once more**, see below |
| 3 | `$migration()`, `toSql`, `invariantsToSql`, `constraintName` removed | you called one — nothing in this repo did, and `$migration()` rendered `ALTER TABLE "<entity name>"`, a relation that does not exist |
| 4 | `t.number.int()` demands a **safe** integer | you relied on `2^53` passing a boundary that the row write then refused |
| 5 | `and()` / `or()` refuse an empty clause list | you build a policy from a list that can filter to empty — `and()` used to answer **allowed** |
| 6 | a `t.record` issue path names the entry by **position** | you parse issue paths and expect the caller's key. The key *is* caller data and reached the log line |
| 7 | `ScrapeTarget.setOfflineMode` required; `CdpTargetInit.ringCapacity` deleted | you implement `ScrapeTarget` yourself |
| 8 | `Repo.insert`/`insertAll`/`upsertAll` take `RowWrite<T>` | you implement `Repo` — otherwise this **accepts more** than before |

### 2. Every stored session key changes spelling

Segments used to be sanitised by collapsing every run of non-`[a-zA-Z0-9._-]` to a single `-`, so
`alice@corp.com` and `alice-corp.com` produced **one key**. The browser then loaded account A's
cookies, `auth.validate()` answered `true` — the session *is* valid, for the wrong account — and
A's rows were stored under B's tenant.

**Nothing to run.** A stored record is not found under the new spelling, a miss reads as "no
session", so the run logs in again and writes the new key: one extra login per stored session, no
error, and the old objects are orphaned until your bucket's lifecycle rule collects them.

### 5. `and()` with no clauses used to admit anonymous callers

```ts
// before — answered ALLOWED, and admitsAnonymous() agreed, so http did not 401 first
policy: and(...requiredCaps.map(can))   // requiredCaps filtered to empty

// after — refused where it is written
policy: requiredCaps.length === 0 ? allow('public') : and(...requiredCaps.map(can))
```

`allow('public')` is the explicit spelling for "no clauses required"; `deny('<reason>')` is the one
that carries a reason. Both are refused because a combinator with no clauses states nothing, and
`and()` stated the opposite of what its author meant.

### 8. `Repo`'s whole-row writes take `RowWrite<T>`

They took the **row** type where money's **write** type belongs, so `Repo.insert` demanded a
`MoneyValue` while `narrowMoney` exists precisely to narrow a `bigint` handed to a driver — a
compile error on public API for a value the framework documents, implements and stores correctly.
`RowWrite<T>` accepts both spellings. If you implement `Repo`, widen those three signatures; if you
only call them, this accepts strictly more than before and costs you nothing.

## 12.x → 13.0.0, entry by entry

**Two breaking entries**, and both are compile errors the moment you upgrade. Nothing changes at
runtime, no data migrates, no cursor or protocol moves. This major is wide in what it ADDS —
notifications, full-text search, webhooks, exports, state machines, form binding — and narrow in
what it breaks.

**No `app.config.ts` key moves.** No codemod: each entry names its own manual edit.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `ServiceFactory` receives `CtxFacts`, not `Ctx` | your `defineService` factory annotates its parameter `(ctx: Ctx)`, or reads a **sibling service** off it |
| 2 | `PageLike.content()` is deleted | you called it in an e2e test, or implement `PageLike` yourself |

### 1. `ServiceFactory` receives `CtxFacts`

`defineService`'s factory is handed the framework's own facts — `actor`, `now()`, `clock`, `tz`,
`locale`, `requestId` — and **not** the app's augmented services. It always worked this way; the
type said otherwise.

```ts
// before — compiles, and is circular: the factory that BUILDS ctx.posts
// declares that ctx.posts must already exist
export const posts = defineService('posts', (ctx: Ctx) => ({ … }));

// after — the documented form, which cannot drift from the signature
export const posts = defineService('posts', (ctx) => ({ … }));
```

Drop the annotation. If you genuinely need to name the type, `CtxFacts` is now exported from
`@ultimat3/core` — it was the parameter type all along and the barrel never re-exported it, so no
app could name what its own factory was handed.

**Reading a sibling service inside a factory no longer typechecks.** That was already documented as
unsupported — factories run in registration order and a sibling may not exist yet — but the type
permitted it. Move the read into the method that needs it, where `useService()` resolves at call
time.

### 2. `PageLike.content()` is deleted

`PageLike`'s comment claimed *"every member is one the reference app's e2e suite already calls"*.
An audit found that false for three of eleven: `content()` had **zero call sites anywhere in the
repository**, and `title()` / `reload()` are named only by `x g route`'s generated template, which
nothing executes.

`content()` is gone. `title()` and `reload()` stay, with the caveat recorded on each. If you drive
a browser yourself, delete `content` from your `PageLike` implementation; if you called it, read the
DOM through `evaluate()` instead.

## 11.x → 12.0.0, entry by entry

**Sixteen breaking entries**, in three groups. **Eight** are compile errors the moment you upgrade
(4, 5, 6, 8, 9, 13, 14, 16). **Four** need an action before or at the deploy and nothing fails to
compile (1, 2, 3, 11) — every persisted pagination cursor stops working, rows sharing a sort value
change order, one index migration, and **`sync` nodes and browser clients must ship together**. The
last **four** are visible only to a caller at runtime (7, 10, 12, 15).

**No `app.config.ts` key moves**, because the surface this major opens never had one: `AppConfig` has
never carried an `http` member, so `configureHttp()` is an addition and not a migration — see the
last table. No codemod: every entry names its own manual edit.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | every cursor minted before 12.0.0 is `X_CURSOR_INVALID` | you persisted a cursor — in a URL, a job payload, a client store. Nothing fails to compile |
| 2 | the primary-key tiebreak takes the **last declared** key's direction | you depended on the order of rows sharing a sort value. Nothing fails to compile |
| 3 | an index declaring `where` or `order` is renamed `<table>_<cols>_<hash8>_idx` | you declared one — **a migration, before the deploy** |
| 4 | a physical column or table name must be `[a-z_][a-z0-9_$]*`, at most 63 bytes | you wrote `.column('createdAt')` or an `entity(name)` / `table` that is not lower-snake |
| 5 | `Repo` gains `aggregate` and `approximateCount`; `ReadBuilder` gains five terminals | you implement `Repo` or `Driver` yourself |
| 6 | `Operator` gains `contains`, `contained-by`, `overlaps`, `has-key` | you `switch` exhaustively over `Operator` |
| 7 | `introspect()` returns app tables only | you read its output, or assert how many catalog queries it issues |
| 8 | `rateLimitKey` is deleted; `RateLimitConfig.tenantBucket` is required | you called `rateLimitKey`, or built a full `RateLimitConfig` |
| 9 | `Ctx` gains a required `deadlineAt` | you hand-build a `Ctx` — a test fixture, a custom host |
| 10 | `traceHeaders()` sends the remaining request budget | never for the caller; a downstream service now receives `x-request-timeout-ms` |
| 11 | `PROTOCOL_VERSION` 1 → 2, and five realtime exports are deleted | you imported one — and **every** deployment redeploys clients and `sync` nodes together |
| 12 | MCP rate limits are enforced, 120 read / 20 write per minute per actor | an agent exceeded them; it was previously unmetered |
| 13 | `memoryAuditSink()` is bounded at 1,000 and discards oldest-first | you used it as a system of record, or implement `MemoryAuditSink` |
| 14 | `RouteBudget.css`, `.cls` and `.tbt` are deleted | you declared one — it was ignored, and now it does not compile |
| 15 | `claim({ queues: [] })` is refused; the memory driver's `claim` is `async` | you call a `JobDriver` directly |
| 16 | `DoctorProbe` gains a required `database()` | you implement `DoctorProbe` |

### Entries 4, 5, 6, 8, 9, 13, 14 and 16 — a compile error the moment you upgrade

**4. Spell every physical name lower-snake.** `X_INVARIANT_VIOLATED` at `entity()`, before any
statement runs.

```diff
- createdAt: timestamp().column('createdAt'),
+ createdAt: timestamp().column('created_at'),
```

A **derived** name is unaffected: `columnName` is `meta.name ?? snake(property)` and `snake()`
lower-cases, so `createdAt: timestamp()` still writes `created_at`. What changed is that the derived
branch is now checked too — for three majors only `meta.name` was, so a property named
`n" , "x" text); drop table t; --` put a real `drop table` inside a generated `create table`.
Quoting is not a defence against a value that can close the quote. `entity(name)` and `table` go
through the same assertion.

**5. Implement the two new `Repo` members, or stop hand-rolling one.** `TS2739`.

```diff
  const repo: Repo<Post> = {
    findById, findMany, insert, update, delete: remove, count, countBy,
+   aggregate: (fn, column, args) => driverAggregate(fn, column, args),
+   approximateCount: async () => null,        // `null` is "never analysed", and always legal
  };
```

`approximateCount` may answer `null` unconditionally — that is the documented value for a table
nobody has `ANALYZE`d, and every caller already handles it. `aggregate` cannot be stubbed the same
way: a wrong number is worse than no number, so raise `X_AGGREGATE_UNSUPPORTED` if you will not
implement it.

**6. Widen the `switch`.** `TS2366`, or a silent fallthrough if it had a `default`.

```diff
    case 'is-not-null': return sql`${col} is not null`;
+   case 'contains':      return sql`${col} @> ${bind}`;
+   case 'contained-by':  return sql`${col} <@ ${bind}`;
+   case 'overlaps':      return sql`${col} && ${bind}`;
+   case 'has-key':       return sql`${col} ? ${bind}`;
```

The four exist so a declared `json()` or `arrayOf()` column is no longer write-only from the query
language.

**8. `rateLimitSpends` answers a LIST, not a key.** `TS2305`.

```diff
- const key = rateLimitKey(route, ctx);
- await limiter.assert(key, bucket);
+ for (const spend of rateLimitSpends(route, ctx, config)) {
+   await limiter.assert(spend.key, spend.bucket);
+ }
```

One request spends the caller's bucket and then the tenant's, stopping at the first refusal. The old
builder answered `actor` **else** `org` **else** `ip`, exclusively — and the anonymous actor answers
`null` for both of the first two — so no HTTP request ever spent an org bucket. `RateLimitConfig`
gains a required `tenantBucket: string | null`; `null` is "this app has no per-tenant allowance",
which is the default and the previous behaviour.

**9. Add `deadlineAt` to a hand-built `Ctx`.** `TS2741`.

```diff
  const ctx: Ctx = {
    requestId, traceId, locale, tz, buildId, role, actor, now,
+   deadlineAt: null,        // null is "no deadline", which is what a job or a test has
  };
```

`createContext({ … })` already defaults it, so only a literal pays. It is what
`remainingBudgetMs(ctx)` reads and therefore what entry 10 propagates.

**13. `memoryAuditSink()` is not a system of record.** The interface break is `TS2739` on
`size`/`dropped`; the behaviour break is silent.

```diff
- setAuditSink(memoryAuditSink());
+ setAuditSink(postgresAuditSink({
+   executor: { query: (text, values) => db().query({ text, values }) },
+ }));
```

Past 1,000 records the memory sink drops the **oldest** on every write, so an audited action can run,
succeed, be recorded and leave nothing behind. `{ maxRecords }` raises the bound and does not remove
it. `dropped` is non-zero exactly when the sink is telling you it is the wrong one. `x_audit` is
applied at boot beside the jobs, idempotency and rate-limit tables, so there is no migration to write.

**14. Delete the budget key.** `TS2353`.

```diff
  budget: {
    js: '40kb',
-   css: '12kb',
-   cls: 0.1,
  },
```

There is nothing to replace them with. All three were declared on the route contract, flattened away
by `registerRoute` — which projects a budget to `budgetJs` + `budgetLcp` and nothing else — and read
by no consumer anywhere, so a declared CSS budget was ignored while the `budgets` step reported
green. A new budget key is now a build error until the descriptor projects it
(`_EveryBudgetKeyIsProjected`, `packages/render/src/type-pins.tsx`). `budget.lcp` survives and is
**published, not enforced**: nothing in the build observes a paint.

**16. Implement `DoctorProbe.database()`.** `TS2741`. Only a hand-written probe pays — `x doctor`'s
own is unchanged.

```diff
  const probe: DoctorProbe = {
    bunVersion, root, port, production, devCursorSecret, devStorageSecret,
+   database: () => probeDatabase(process.env['DATABASE_URL']),
  };
```

`x doctor` answered "shippable" while probing the web port alone: a wrong password or a database that
does not exist accepts the socket and refuses the session, which a port check cannot see. It now
probes both ports and the database.

### Entries 1, 2, 3 and 11 — do this before the deploy

**1. Drop every persisted cursor.** Nothing fails to compile; a stored cursor is refused at decode
with `X_CURSOR_INVALID`.

| Where a cursor lives | Do this |
|---|---|
| a URL a client holds | nothing — request the first page (`after: null`) and re-mint |
| a job payload, a resumable `inBatches()` position | re-enqueue from the start, or from a business key of your own |
| a client store, a saved view | clear it on the version bump |

Two changes make an old cursor unreadable, and both were forced by one defect. A `timestamp()` sort
key is now carried as a **microsecond epoch** rather than an ISO string, because `ORDER BY` evaluates
`timestamptz` at microsecond precision while the seek treated a whole millisecond as one equality
class — two different equality classes over one page boundary. Reproduced against Postgres 16: three
rows inside one millisecond, uuid-v7 ids, `orderBy('createdAt','desc').limit(1)` returned **1 of 3
rows and stopped**, every time. And every entry is **tagged** — `~` for an absent value, `!` before a
present one — so an absence can be told from the text that spells it, which is what nullable sort
keys need.

The seek is now a plain `<` / `>` / `=` against `$n::timestamptz`; `nextMillisecond` and the
`>= v and < v + 1ms` window are gone. A read ordered by a `timestamp()` column carries one extra
output column on the wire, `"<col>$US"` — a name no entity can declare, stripped by `decodeRow`, so
it reaches no caller's row. **Only a test that asserts SQL text sees it**, which is exactly the suite
that hid this defect for three majors.

**2. The default total order is uniform-direction.**

```diff
- ORDER BY created_at DESC, id ASC
+ ORDER BY created_at DESC, id DESC
```

`totalOrder` appends the primary key in the **last declared** key's direction rather than always
ascending, so `orderBy('createdAt','desc')` runs `created_at desc, id desc`. **Rows sharing a sort
value come back in the opposite order to before**, and no page is lost either way — the seek matches
the order it is built from.

Two things follow. A mixed-direction order was un-indexable by this framework's own index DSL, so the
default one could never be served by a declared index. And a uniform order is now emitted as a row
comparison `(a, b) < ($1, $2)`, measured on PG16 as an `Index Only Scan` against `BitmapOr` + `Sort`
for the or-chain. The or-chain remains for an order you wrote as mixed yourself, and for one whose
keys are not all `NOT NULL`: a row comparison has no null ordering, so a NULL on either side makes
the whole comparison unknown.

**3. Rename the indexes that declare `where` or `order`.** A declared index is matched by name, so
the old one is not dropped and the new one is not created until you say so.

```sh
x db gen "rename partial and ordered indexes"   # then read the emitted up/down before applying
```

```sql
-- what the generated migration looks like, one pair per affected index
alter index posts_author_id_idx rename to posts_author_id_9f2c1ab4_idx;
```

The discriminator is `sha256("<order>|<where>")`, first 8 hex. **Plain and `unique()` names are
unchanged**, deliberately: Postgres names a column-level `unique()` index `<table>_<column>_key`
itself, so a discriminator there would make the generator emit a second `create unique index` for an
index that already exists (`42P07`), and a foreign key's own index is deduped against a hand-declared
one by the plain name.

Without it, two **different** partial indexes on one column were one name — `posts_author_id_idx` for
both `where status = 'published'` and `where status = 'draft'` — and the second was dropped with no
error, no warning and no drift finding. So this migration may create an index you declared years ago
and never had. A name over 63 bytes is now refused at declaration rather than truncated by the server
in silence.

**11. Redeploy clients and `sync` nodes together.** `PROTOCOL_VERSION` moves 1 → 2 and a skewed peer
is refused with `X_PROTOCOL_VERSION`, in **both** directions — a cursor rides the client's `subscribe`
and the node's `snapshot`, and the deleted fields were decoded through `str()` / `num()`, which throw
on absence. There is no rolling window in which the two versions interoperate.

```diff
- import { digestOf, DIGEST_UNVERIFIED, fnv1a } from '@ultimat3/realtime';
+ // nothing replaces them
```

`LiveCursor.digest` and `LiveCursor.count` are gone with them. Every snapshot ran `canonicalJson`
over every row and hashed it for a value no code path read — a full serialize-and-hash of every
result set, per live query, per reconnecting socket, in the restart storm this package is benchmarked
on. `count` would have been wrong had it ever gained a reader: `advance` seeds its set from the
already-truncated `ids`, so a delete past `CURSOR_ID_LIMIT` never decremented it. `@ultimat3/flags`
and `@ultimat3/ai` keep their own `fnv1a` and are untouched.

### Entries 7, 10, 12 and 15 — a caller can see the difference

**7. `introspect()` returns app tables only.**

| Relation | Before | Now |
|---|---|---|
| an ordinary or partitioned table | returned | returned |
| a view, a materialised view, a foreign table | returned | **excluded** |
| anything Postgres records as extension-owned (`pg_depend`, `deptype = 'e'`) | returned | **excluded** |
| a table someone created by hand | returned | returned, and still `unexpected-table` |

`IntrospectOptions.exclude` no longer decides the set on its own — it narrows what survives the rule
above, and cannot bring an excluded relation back. **This is what makes a stock managed Postgres
deployable**: `create extension pg_stat_statements` in `public` is the CNPG, RDS, Supabase and Neon
default, and its view read as `unexpected-table` with `x db gen "add pg_stat_statements"` as the
printed fix — so every deploy failed terminally and following the fix would have written an
extension's internal view into the app's migration set. Ownership rather than a name prefix, because
that rule covers the view and misses PostGIS's `spatial_ref_sys`.

**Edit only if a test asserts the statement count**: it issues four catalog queries where it issued
three.

**10. A downstream service now receives `x-request-timeout-ms`.** No edit on the calling side —
`traceHeaders()` is spread by both typed clients before your own headers, so an explicit value still
wins.

| Situation | Header sent |
|---|---|
| in a request with 12s left of its budget | `x-request-timeout-ms: 12000` |
| in a request whose budget is spent | none — **never `0`**, which the far side reads as "the caller asked for nothing" |
| in a job, a test, a browser | none; there is no ambient deadline |

The receiving end may only be **shortened** by it: `resolveTimeoutMs` takes the minimum of its own
configured budget and the header. Before this, a 30s gateway budget already spent to t=29 handed the
next service a fresh 30s, so work ran for another half minute holding a pool slot and a vendor
connection after the caller's socket had already been answered `X_TIMEOUT`.

**12. MCP callers are metered.** 120 read and 20 write per minute, per actor, per class —
`X_MCP_RATE_LIMITED`, 429, with `Retry-After`.

```ts
import { type DefineAppMcpInput, type McpServer, mcpHttpRoute } from '@ultimat3/mcp';

declare const server: McpServer;
declare const resolveToken: NonNullable<DefineAppMcpInput['resolveToken']>;

mcpHttpRoute({ server, resolveToken, rateLimits: { read: 600, write: 60 } });
// or defineAppMcp({ …, rateLimits: { read: 600, write: 60 } })
```

A `tools/call` naming a `destructive: true` tool spends `write`; **so does any call this server
cannot resolve**, fail-closed, so a probing client never gets the cheap bucket. Everything else,
`initialize` included, spends `read` — a coarse per-route rule would have thrown an agent off on its
handshake. The key names the actor and never reaches the caller.

**Behind more than one replica, pass the store too** — the default counts per process, which is
honest for `x mcp serve` and a lie for N replicas behind one URL, each enforcing the full allowance
on its own:

```ts
import type { PgExecutor } from '@ultimat3/action';
import { postgresRateLimitStore } from '@ultimat3/http';
import { type DefineAppMcpInput, type McpServer, mcpHttpRoute } from '@ultimat3/mcp';

declare const server: McpServer;
declare const resolveToken: NonNullable<DefineAppMcpInput['resolveToken']>;
declare const executor: PgExecutor;

mcpHttpRoute({ server, resolveToken, rateLimitStore: postgresRateLimitStore({ executor }) });
```

`X_MCP_RATE_LIMITED` is its own code and not `X_RATE_LIMITED` because the knob differs: that one's
`fix:` names the HTTP pipeline's buckets, which do not govern this route, so raising them would run
and change nothing.

**15. Name the queue.** `X_JOB_CLAIM_QUEUES_EMPTY` from both drivers.

```diff
- await driver.claim({ queues: [], limit, visibilityTimeoutMs, workerId });
+ await driver.claim({ queues: ['default'], limit, visibilityTimeoutMs, workerId });
```

An empty list named no queue and meant two different things: **every** queue on the memory driver,
**the `default` queue** on Postgres, with `ClaimOptions.queues` documenting neither. Each meaning is
silently wrong in the other's deployment — one takes work this worker was never configured for, the
other drains nothing and reads as an idle queue. There is no third meaning to pick.

`createWorker` passes exactly one queue per pass, so only an embedder calling a driver directly is
affected. The memory driver's `claim` is now `async` to raise the refusal, so a caller that read its
return synchronously gets a `Promise`.

### Added and fixed in the same release, and none of it costs an edit

Read these if you built a workaround for one.

| Change | What it means |
|---|---|
| **read replicas** | `DATABASE_REPLICA_URL` plus a `withReplicaReads(fn)` scope. Opt in **twice** and byte-identical when unconfigured. Read-your-writes is the rule, not an option: one write at any depth pins the rest of the scope to the primary, and a transaction is always the primary's. Three consecutive replica failures park it for ten seconds. **The URL must name a read-only standby** |
| **`configureHttp()`** | the entire HTTP tuning surface — CORS origins, body limit, request timeout, max in-flight, rate-limit buckets — was reachable from **no app config key that existed**. `AppConfig` has never had an `http` member, so every `fix:` line naming `http.<key>` in `app.config.ts` resolved against nothing. Call it at module scope in a file under `apps/*/`. `rateLimit.scope` stays boot-owned |
| **a durable audit sink** | `postgresAuditSink({ executor })`, append-only, no purge — retention is a legal question with a different answer per app. The row is a fixed allow-list and never a walk of the `Ctx`, which on an HTTP surface carries the caller's `Authorization` and `Cookie` |
| **aggregates and containment** | `sum` / `avg` / `min` / `max` / `approximateCount`, and four containment operators. `min`/`max` on text is refused (Postgres orders by collation, JS by code unit); `avg` over money is refused, naming `sum()` + `count()` |
| **nullable sort keys order** | `asc nulls last` / `desc nulls first`, with the null position carried in the cursor. Only a nullable **primary-key** column is still refused — `null = null` is unknown, so the tiebreak cannot break a tie. The refusal also moved to plan time: it used to fire only when a next page existed, so it was green on 15 seeded rows and `X_INVARIANT_VIOLATED` on the first real read |
| **a `policy` gate step**, twentieth | every permission an app grants or requires must be one it declares. the scaffold shipped an app that answered `X_PERMISSION_UNKNOWN` on two of its three routes — status 500 — under a green gate. It skips in the framework monorepo, which declares no roles |
| **`X_MANIFEST_MISSING`** | an app root with no `x.manifest.json` fails the `manifest` step. Nothing ever ran `x manifest`, so the file did not exist in any app `x new` produced while the step reported green. Run `x manifest` once and commit it |
| **`scripts/declaration-readers.ts`** | every leaf key of every primitive declaration needs a reader in shipped source. 173 leaves across 18 roots, ratchet at zero |
| MCP `minLength` / `maxLength` count code points | the validator counted UTF-16 code units while the schema that publishes those numbers counts code points, so an astral-character argument was passed and then refused by the action's own parse, or refused outright on a bound the agent had obeyed |
| `x i18n add <locale>`, `x dev --port N` | a locale file that turned the gate red printing a fix that repaired nothing; and a dev server dying on port N+1 with a caught `Error` rendered into the cause and `X_CLI_UNEXPECTED` rather than a stable code |

## 10.x → 11.0.0, entry by entry

**Seven breaking entries, from a shutdown, cache and disclosure sweep.** Four are compile errors the
moment you upgrade. Three are not — and one of those changes what a CDN is allowed to store for a
signed-in visitor, so read entries 3, 4 and 5 even if nothing here fails to compile. **No
`app.config.ts` key moves in this major**, so there is no config edit to start with. No codemod.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `isrKey(url, locale)` takes the negotiated locale, and it is part of the store key | you call `isrKey` — the document a multi-locale `isr` route serves changes either way |
| 2 | `IsrStore` gains a required `markStale(path)` | you implement `IsrStore` yourself |
| 3 | `HttpConfig.drainTimeoutMs` is `number \| null`, default `null` | you read the resolved field — and the drain budget moves 15s → 25s for an app that declared neither |
| 4 | an unclassified 5xx problem document carries no exception text | a client reads `title` / `detail` / `cause` off a 500 |
| 5 | a request carrying an identity gets `private, max-age=0`; every shared response varies on `cookie` and `x-timezone` | never — a CDN leak, closed. Personalised pages stop being shared-cacheable, which is the fix |
| 6 | `initialsOf(name, locale)` takes a required locale | you call `initialsOf` directly; `<Avatar>` is unchanged |
| 7 | `@ultimat3/pwa` deletes `RetryPolicy`, `DEFAULT_RETRY`, `retryDelayMs`, `shouldRetry` and `BackgroundSyncOptions.retry` | you imported one **from `@ultimat3/pwa`**. `@ultimat3/jobs` exports two of those names and is untouched |

### Entries 1, 2, 6 and 7 — a compile error the moment you upgrade

**1. Pass the negotiated locale to `isrKey`.** `TS2554`, one argument short.

```diff
- const served = await isr.serve(isrKey(url), () => renderPage(url));
+ const served = await isr.serve(isrKey(url, ctx.locale), () => renderPage(url));
```

`isrKey` is on `@ultimat3/render/server`, where 9.0.0 put it. The locale rides in a reserved query
parameter — `__x_locale`, exported as `ISR_LOCALE_PARAM` — and not as a prefix, because `routePathOf`
splits a key at its `?`: an `es:/blog` key matches no route, so `descriptorFor` answers `undefined`
and a declared `revalidate: { ttl }` silently becomes tag-only.

One entry per path served visitor 2 the document negotiated for visitor 1 — `<html lang>`, every
`t()` — for the whole TTL, and `s-maxage` told the CDN to do the same. `toResult` emits
`vary: accept-language` now for the CDN half; the rest of the shared key comes from `@ultimat3/http`'s
`cache-headers` stage, which sees the actor this function cannot.

The **time zone is deliberately not a dimension**: a locale set is declared and bounded, a zone list
is not. A date on an `isr` page belongs in a zone the page itself names, or the page belongs in `ssr`.

**2. Implement `markStale` in place.** Only a custom `IsrStore` pays this — `memoryIsrStore()` has it.

```diff
  const store: IsrStore = {
    get: (path) => map.get(path),
    set: (entry) => { map.delete(entry.path); map.set(entry.path, entry); },
+   markStale: (path) => {
+     const entry = map.get(path);
+     if (entry === undefined) return false;
+     map.set(path, { ...entry, stale: true });   // in place: the position IS the eviction order
+     return true;
+   },
    delete: (path) => { map.delete(path); },
    paths: () => [...map.keys()].sort(),
  };
```

**Never `set({ ...entry, stale: true })`** — that read-modify-write is the defect the member exists to
end. `set` means "this page was just generated" and a store is entitled to order eviction by exactly
that, so marking through it made the **stalest** page the newest: a tag bust protected the pages that
most needed regenerating.

Second half, and it costs nothing: `regenerate` samples a cache fence **before** the render and does
not store an entry the fence invalidated. A bust landing mid-render was previously erased by
`store.set({ stale: false })`, and for a tag-only route `isFresh` is true forever — so the process
served pre-write HTML for the rest of its life.

**6. Pass the locale to `initialsOf`.** `TS2554`.

```diff
- initialsOf(member.displayName)
+ initialsOf(member.displayName, useUi().locale)
```

`<Avatar>` reads `useUi().locale` itself, so a component tree pays nothing. A bare
`toLocaleUpperCase()` reads the **runtime's** default locale — a server's `LANG`, a browser's UI
language, never the request's — so one Turkish name uppercased to `İ` on the server and `I` in the
browser, out of identical props. `@ultimat3/ui` has no ambient locale to fall back on, by rule.

**7. Delete the import; there is nothing to replace it with.** `TS2305`.

```diff
- import { backgroundSyncSource, DEFAULT_RETRY, type RetryPolicy } from '@ultimat3/pwa';
+ import { backgroundSyncSource } from '@ultimat3/pwa';

- backgroundSyncSource({ flushEndpoint, retry: { ...DEFAULT_RETRY, maxAttempts: 5 } });
+ backgroundSyncSource({ flushEndpoint });
```

`BackgroundSyncOptions` is `{ flushEndpoint?: string }` and nothing else — in this release. 21.0.0
removes it as well, together with the flush route; see entry 8 of `20.x → 21.0.0`. This package schedules no
retry and never did: the one-shot `sync` handler rejects and the **platform** decides when to wake it
again. Of the policy only `maxAttempts` reached the emitted worker, as a `SYNC_MAX_ATTEMPTS` constant
nothing read, and `X_PWA_SYNC_INCOMPLETE`'s `fix:` told the reader to raise
`pwa.backgroundSync.retry.maxAttempts` — a key `PwaConfig` has never carried, because
`backgroundSync` is a boolean. [Error codes](Error-Codes) already says so.

**`@ultimat3/jobs` is a different package carrying two of those names.** `RetryPolicy` and
`DEFAULT_RETRY` are still exported from it, still read by the worker, unchanged. Only pwa's copies are
gone, and a `RetryPolicy` on a `job()` is not one of them.

### Entries 3, 4 and 5 — nothing fails to compile, and a caller can see the difference

**3. `drainTimeoutMs` is `number | null`, and `null` means "this app did not say".**

| What the app declared | Drain deadline before | Now |
|---|---|---|
| nothing | 15,000ms | **25,000ms** — core's own `DEFAULT_DEADLINE_MS` |
| `configureLifecycle({ deadlineMs: 600_000 })` | **15,000ms** — reverted by the next line of boot | 600,000ms |
| `defineHttpConfig({ drainTimeoutMs: 5_000 })` | 5,000ms | 5,000ms |

`createServer` calls `configureLifecycle({ deadlineMs })` only when the app declared one
([`packages/http/src/server.ts:101`](https://github.com/developerz-ai/ultimate/blob/main/packages/http/src/server.ts#L101)).
Unconditional, with `defineHttpConfig` defaulting the number, that line reverted the exact edit
`X_SHUTDOWN_TIMEOUT`'s own `fix:` prints — silently, in every process that serves web.

**Edit only if you relied on the 15s default** — write it down:

```diff
- defineHttpConfig({ rateLimit: { scope: 'process' } })
+ defineHttpConfig({ rateLimit: { scope: 'process' }, drainTimeoutMs: 15_000 })
```

The INPUT field is still `number | undefined`, so a declaration compiles unchanged. The RESOLVED
field is `number | null`, so `const ms: number = config.drainTimeoutMs` is `TS2322` — that is the
compile half, and it reaches only a caller that reads the merged config back.

**4. An unclassified 5xx says nothing about the exception that caused it.**

| Member | On a 5xx nobody classified | On a coded refusal |
|---|---|---|
| `type`, `status`, `code`, `fix`, `docs`, `requestId` | unchanged | unchanged |
| `title` | `unhandled server error` | the code's own title |
| `detail`, `cause` | one fixed sentence pointing at this process's logs, under the request id | the authored cause |

"Unclassified" is `X_INTERNAL`, or a code with no row in `@ultimat3/http`'s table **and** no
`registerErrorStatus` row — deliberately not `status >= 500`, which would have blanked `X_DRAINING`'s
one instruction. `dev: true` is unchanged, and the text is not lost: the `error-map` stage logs it as
a redactable field and reports every 5xx to the error monitor, both keyed by `requestId`.

A `pg` message quoting the rejected row, a driver message quoting the DSN, went to any non-HTML client
in production. `error-page.ts` had locked the browser out of exactly this, so the two audiences
disagreed about one condition.

**Edit only if a client parsed those members.** Match on `code`, correlate on `requestId`. A 5xx of
your own that should keep its authored cause needs a status of its own — that is what makes it
classified:

```ts
import { registerErrorStatus } from '@ultimat3/http';

registerErrorStatus({ X_PAYMENTS_UNREACHABLE: 502 });   // from @ultimat3/http, once at boot
```

**5. A request carrying an identity is `private, max-age=0`, whatever the handler declared.**

```diff
- cache-control: public, max-age=0, s-maxage=30, stale-while-revalidate=300
+ cache-control: private, max-age=0
```

The `cache-headers` stage **reviews** a `cache-control` the handler wrote instead of standing down: a
declaration offering the response to a shared cache (`public`, or an `s-maxage`) plus a non-anonymous
actor is replaced. `immutable` is the one exception — it asserts the body is a function of the URL
alone, which a content-addressed island chunk or image is, and demoting those re-downloads every
chunk on every navigation for every signed-in user.

An **anonymous** shared response is unchanged except that it now carries
`vary: accept-language, cookie, x-timezone`. Both halves are needed: `private` for the identified
request, `vary: cookie` for the shared one.

What was happening: `ssrHeaders` offers any route without a `policy` to a CDN for 30 seconds, and
`meta.auth` is `'public' | 'required'` — so the commonest page in any app, public but greeting you by
name when you are signed in, is a `'public'` route whose own header said `s-maxage`. That is the shape
`x g route --surface app` scaffolds.

**No edit, and expect the shared-cache hit rate on personalised pages to go to zero** — that is the
fix, not a regression. A route that really is a function of the URL alone says so:
`cache-control: public, max-age=31536000, immutable`.

### Fixed in the same release, and none of it costs an edit

Read these if you built a workaround for one.

| Fix | What stops happening |
|---|---|
| the framework's CSP admits its own hydration runtime in production | **no island booted after deploy, anywhere the policy is enforced.** `script-src` was `'self' 'wasm-unsafe-eval'` with no hash while the runtime is an inline module — report-only under `x dev`, enforced in a container. `startWeb` now hashes the seven `HYDRATE_RUNTIME_BODIES` into `script-src`, as it already did for styles |
| a browser gets an error page, not `problem+json` | a 404 or a 500 rendering the internal `cause` and the author-facing `fix:` into a visitor's window. Copy is the catalog's `errors.*` keys; override per status with `apps/web/site/errors/<status>.html`, and `x dev` keeps the overlay |
| `worker`, `scheduler` and `sync` drain in two phases, and `holdUntilShutdown` reaches the exit | one `accept` hook spending the whole budget before "stop listening" and "stop upgrading" had been invoked at all — 4 hooks started, none finished — and an overrun wedging the process until the kubelet's SIGKILL, where the job lease lapsed and another worker re-ran it. **Behaviour change**: a job outrunning `configureLifecycle({ deadlineMs })` is abandoned (`jobs.worker.drain-abandoned`) and the queue redelivers it, where the teardown used to hang forever with the driver open. Raise the budget past your slowest job |
| a worker's fleet slot is released before the driver closes, and a renewal interval is `unref`ed | a `concurrency: 1` job unclaimable by the replacement pod for a full visibility window after every deploy, and a refed interval holding a drained process open until SIGKILL |
| the scheduler re-asserts leadership before **every** task, not once per round | the tail of a round dispatching under a lease another node already took. The occurrence key does not absorb it: `SQL_ENQUEUE`'s conflict target is partial over the live states, so a duplicate landing after that job finished inserts a new row and the handler runs twice |
| a replayed backfill batch writes no ledger row | 4,800 `x_backfills` UPDATEs before a resumed 5M-row sweep read a single new row, on every attempt, inside the visibility lease |
| a server render gets a live client instead of a 500 | a page whose body reads a live query failing on the server; it renders its loading branch and the browser takes over on hydrate. `mutate()` / `drain()` there are `X_LIVE_SERVER_RENDER` |
| `createLogger({ level: 'verbose' })` is refused at construction | an unknown level failing **open** — every level emitted |
| one documented first run, and it is `bin/setup` | `cd myapp && x dev` failing on `X_BUILD_FAILED` because `x new` installs nothing — which eight doc pages, and `x new`'s own closing line, told the reader to do. `wiki/Installation.md` also listed six `x new` flags that do not exist |

## 9.x → 10.0.0, entry by entry

**Nineteen breaking entries, from a twelve-audit correctness sweep.** Every one deletes or corrects
a declaration that promised something the code did not do. **One `app.config.ts` edit.** Six compile
errors. Five that no compiler will find — read those even if nothing else here applies. Four refuse
a declaration that was *already* broken, and three are corrected underneath you at no cost. No
codemod.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `ERROR_DOCS_BASE` and `errorDocsUrl(code)` are deleted | you construct an `UltimateError` with an explicit `docs:` |
| 2 | a problem document's `type` is `urn:ultimate:error:<CODE>` | a client matches on that string |
| 3 | `@ultimat3/time` refuses a malformed locale with `X_LOCALE_INVALID` | you catch `RangeError` around a formatter |
| 4 | `realtime.tier` and `RealtimeTier` are deleted | your `app.config.ts` sets `realtime.tier` — **the one config edit in this major** |
| 5 | the WAL decoder returns parsed values, not Postgres' own text | you name `PgOutputMessage`, `entityRow` or `PhysicalRow` |
| 6 | a delta resume no longer seats a pre-policy cursor | never — a cross-tenant leak, closed |
| 7 | `verifyDigest()` is deleted from `@ultimat3/realtime` | you called it, which nothing could have |
| 8 | `defineAuth({ providers })` defaults to `[]` | you serve an OAuth route and name no provider |
| 9 | `@ultimat3/auth` writes `x_accounts.access_token` / `refresh_token` as `null` | your own SQL reads either column |
| 10 | a multi-audience id token needs a matching `azp`; a future `nbf` is refused | your OAuth provider issues multi-audience id tokens, or a host clock is ahead |
| 11 | `MemoryAdapter.createUser` enforces `x_users`' two UNIQUE constraints | a test registers one address twice |
| 12 | two admin resources may not claim one `path:` | your `defineAdmin` already had four screens unreachable |
| 13 | `registerLayout(name, layout)` refuses a name already taken | two modules register one layout name |
| 14 | `assertReadOnly` returns a `ReadOnlyVerdict` | you call it from `@ultimat3/admin/dev` |
| 15 | `generate()` no longer collects a LOCAL refusal | you catch `X_AI_PROVIDER_UNAVAILABLE` to mean "the model call failed" |
| 16 | `@ultimat3/render`'s graph-based island budget API is removed | you imported `routeJsBytes`, `graphFor`, `checkBudget`, `checkBudgets` or `assertBudget` |
| 17 | `@ultimat3/pwa`'s `routeRules` orders by specificity, wildcards last | you ship a generated `sw.js` |
| 18 | `subscriptionState` takes a `Clock` | you passed epoch milliseconds |
| 19 | `StaticReport` gained a required `unmeasured` | you construct one by hand |

### Start here — the one config edit

```diff
  realtime: {
    enabled: true,
-   tier: 'live-queries',
    transport: 'nats',
    urlEnv: 'NATS_URL',
  },
```

`TS2353`, and nothing else. `RealtimeConfig` is `{ enabled, transport, urlEnv }` —
[`packages/core/src/config.ts:132`](https://github.com/developerz-ai/ultimate/blob/main/packages/core/src/config.ts#L132).

`tier` accepted `'channels' | 'live-queries' | 'local-first'`, defaulted, was documented with
per-value semantics, and was set by both tracked apps and every scaffolded app — and **nothing read
it**. No comparison, no branch, no dereference. `tier: 'local-first'` bought exactly what
`'channels'` bought, and the durable local store it advertised does not exist. Which tier an app is
on is decided by what it **declares**: a `channel()` topic, a `live: true` query, a local store.

**Leaving the line in also works, and that is the hazard.** `section()` copies an unknown key
through, so a stale `tier:` still boots and still does nothing; an app that builds its config into a
variable before passing it to `defineConfig` loses excess-property checking and sees no error at
all. Same shape as `jobs.driver` in 5.0.0 and `realtime.heartbeatMs` in 4.0.0 — the thirteenth
instance of that class. `bun run scripts/config-readers.ts` is what keeps the fourteenth out.

### Entries 1, 7, 14, 16, 18 and 19 — a compile error the moment you upgrade

**1. Omit `docs:`; do not substitute the new constant.**

```diff
- import { errorDocsUrl, UltimateError } from '@ultimat3/core';
+ import { UltimateError } from '@ultimat3/core';

  export class BillingDeclinedError extends UltimateError {
    constructor(cause: string) {
-     super({ code: 'X_BILLING_DECLINED', cause, fix: 'retry with another card', docs: errorDocsUrl('X_BILLING_DECLINED') });
+     super({ code: 'X_BILLING_DECLINED', cause, fix: 'retry with another card' });
    }
  }
```

The constructor already resolves `docs` from the registry, so passing it by hand is a second
declaration of one fact. `errorDocsUrl` is exported from `@ultimat3/core` for a caller rendering
the link *outside* an error — not as a drop-in for the deleted function.

Why: `https://ultimate.dev/errors/<code>` answered **HTTP 404**, host included, on every error this
framework has ever thrown, including the first line a new agent reads. One URL rather than one per
code, because codes live on [Error codes](Error-Codes) in **table rows** and a row has no anchor —
a `#X_DB_DRIFT` fragment would be a second dead declaration, not a fix for the first.

**7. Delete the `verifyDigest()` call.** That is the whole migration, and nobody had one to delete:
a delta-resumed cursor carries `DIGEST_UNVERIFIED`, so the check answered `false` for every cursor
drift can occur in, and `identity-map.ts` merges columns across queries by design — any app with two
reads over one entity would have reported permanent drift. Drift is the server's `desynced` mark.

**14. `assertReadOnly` returns a verdict, and the verdict carries the string to run.**

```diff
- const refusal = assertReadOnly(sql);
- if (refusal !== null) return { refused: refusal };
- const rows = await client.query(sql);
+ const verdict = assertReadOnly(sql);
+ if (verdict.kind === 'refused') return { refused: verdict.refused };
+ const rows = await client.query(verdict.sql);
```

`ReadOnlyVerdict` is `{ kind: 'runnable'; sql } | { kind: 'refused'; refused }`. **Execute
`verdict.sql`, never the string you passed in**: every check ran on a stripped form and the verdict
is the reconciled one. The `/_x` panel discarded it and ran the textarea's own bytes, so two callers
of one guard disagreed about which string runs.

**16. Delete the import.** Removed from `@ultimat3/render`: `routeJsBytes`, `graphFor`,
`checkBudget`, `checkBudgets`, `assertBudget` and their types. Every one was exported from the
barrel and called by nothing; the budget gate that actually runs is `@ultimat3/cli`'s and it
measures the emitted document. `parseByteBudget`, `defaultIslandBudget` and `islandModuleIds` are
unchanged.

**18. `subscriptionState` takes a `Clock` where it took epoch milliseconds** — `TS2345` on a
`number`. The parameter is optional and defaults to `systemClock`, so most callers delete an
argument:

```diff
- subscriptionState(record, lastStatus, Date.now())
+ subscriptionState(record, lastStatus)
+ subscriptionState(record, lastStatus, frozenClock(NOW))   // a test, from @ultimat3/core
```

**19. `StaticReport` gained a required `unmeasured`** — every budgeted route a build could not
weigh, with the reason, which is the list `X_BUDGET_UNMEASURED`'s `fix:` cites by name and which
until now reached no `x` command's output at all.

```diff
  const report: StaticReport = {
    target: 'static', out, buildId, emitted, skipped,
+   unmeasured: [],
  };
```

**Reading one costs nothing**: `parseStaticReport` takes the field as optional and answers `[]` when
it is absent, so a `.x/static-report.json` written by an older build still parses. Only
hand-construction moves.

### Entries 2, 3, 8, 15 and 17 — nothing fails to compile, and a caller can see the difference

**2. A problem document's `type` is a URN, per code.**

```diff
- if (problem.type === 'https://ultimate.dev/errors/X_RATE_LIMITED') …
+ if (problem.type === problemTypeFor('X_RATE_LIMITED')) …
```

`problemTypeFor(code)` is `urn:ultimate:error:${code}`, exported from `@ultimat3/http`. **`code` is
unchanged and is the simpler match** — `problem.code === 'X_RATE_LIMITED'` needs no import. `type`
and `docs` used to carry the same dead link on every 4xx and 5xx; they are two values now because
they answer two questions — `type` is RFC 9457's identifier for the problem *kind*, a URN so it has
no host left to rot, and `docs` is the one wiki page.

**3. A malformed locale is refused with a code instead of dying as a bare `RangeError`.**

| Tag | Before | Now |
|---|---|---|
| `en`, `en-GB`, `de-DE` | formats | formats |
| `zz` — well-formed, unknown | `Intl` falls back | `Intl` falls back, **still not refused** |
| `en_US`, `''`, a raw `Accept-Language` value | bare `RangeError` out of `Intl`, several frames from the header it came from | `X_LOCALE_INVALID`, with a runnable `fix:` |

Every `@ultimat3/time` entry point taking a `locale` passed the caller's raw tag to an `Intl`
constructor. `assertLocale` is the single gate now, and the list is one command:

```sh
grep -rn 'assertLocale(' packages/time/src
```

**Edit only if you catch `RangeError`** around a formatter; screen header input with
`Intl.DateTimeFormat.supportedLocalesOf([tag])`. The code's row is on [Error codes](Error-Codes).

**8. `defineAuth({ providers })` defaults to `[]`, not the live OAuth registry.**

```diff
  export const auth = defineAuth({
    adapter,
+   providers: ['github', 'google'],
  });
```

An app already passing `providers:` needs nothing. An app that passed none now serves **no**
`/auth/oauth/<id>` route — name the ones you mean. The default was every provider any dependency had
registered, so the uniform 404 the option exists for could never fire, and an import decided the
app's login surface. With the credentials fix in the same release, that closed an enumeration
oracle: 500 meant registered, 404 meant not, and the 500 published the app's own `*_CLIENT_ID` and
`*_CLIENT_SECRET` names.

**15. `X_AI_PROVIDER_UNAVAILABLE` now means one thing: the transport failed, on every provider
tried.** A *local* refusal reaches the caller with its own code and its own runnable `fix:`.

| Code | Raised when | Its `fix:` |
|---|---|---|
| `X_AI_KEY_MISSING` | no key configured and none passed | `export ANTHROPIC_API_KEY=<key>`, or pass `{ apiKey }` to the provider |
| `X_AI_REQUEST_INVALID` | a reasoning control the chosen model does not have | set `model:` on the `llm()` request |
| `X_AI_PROVIDER_UNAVAILABLE` | a non-2xx, an in-band `error` event, or a stream cut before `message_stop` | retry, or configure a second provider |

A `catch` treating `X_AI_PROVIDER_UNAVAILABLE` as "the model call failed" stops seeing the two
misconfigurations, which is the point: collecting one discarded its instruction and made
`generate()` and `stream()` answer one misconfiguration two ways.

**17. Regenerate `sw.js` — with the call, because no command writes it.** `x build` emits no service
worker and nothing in the framework calls `generateServiceWorker`; the generated file's own
`regenerate:` header names the call for that reason.

```ts
import { generateServiceWorker, type PwaRoute, type ServiceWorkerConfig } from '@ultimat3/pwa';

declare const routes: readonly PwaRoute[];
declare const config: ServiceWorkerConfig;
declare const buildId: string;

generateServiceWorker(routes, config, buildId);   // from @ultimat3/pwa
```

The emitted file changes for any app with a dynamic route above a static sibling. `ruleFor` returns
the **first** pattern that matches and the order was alphabetical: `:` (0x3A) and `*` (0x2A) sort
before every letter, so `/posts/:id` shadowed `/posts/new`, and a single `/*` shadowed the whole
table — every `PRECACHE_MANIFEST` entry downloaded at install and then never looked up. Path is
still the tie-break, so identical input still emits an identical file.

### Entries 10, 11, 12 and 13 — a refusal of something that was already broken

**If one of these fires, your app was half-broken before the upgrade** — each produced a declaration
that was silently unreachable, not a rule the framework tightened for its own sake. The refusal
names the finding.

| # | Refuses | Code | What had been happening |
|---|---|---|---|
| 10 | an id token naming several audiences whose `azp` is not this client, and an `nbf` in the future | `X_OAUTH_TOKEN_INVALID` | both only narrow, on the `ID_TOKEN_CLOCK_SKEW_MS` `id-token.ts` already exported to `workload.ts` and did not itself enforce — an `nbf` ten years out verified, and a token an OP minted for another client that also lists yours verified with it (OIDC Core 3.1.3.7) |
| 11 | a second `x_users` row with one `email`, or with one `external_id` | `X_AUTH_WRITE_FAILED` | `MemoryAdapter` is what `x new` scaffolds and what every test runs against, so the duplicate path was exercised only against the permissive half of the seam: two `register()` calls at one address made two rows, and the second was unreachable forever |
| 12 | two `defineAdmin` resources claiming one `path:` | `X_ADMIN_PAGE_PATH_INVALID` | eight routes over four paths, with the second resource's four screens silently unreachable. The `fix:` hands you a `path:` for one of them |
| 13 | `registerLayout(name, …)` on a name already registered | `X_MAIL_DUPLICATE` | `layouts.set` answered whichever module ran last, `base` included, so a dependency could re-shell every framework mail in silence |

### Entries 5, 6 and 9 — corrected underneath you

| # | What changed | What you do |
|---|---|---|
| 5 | the WAL decoder returns the values a repository row holds. `PgOutputDecoder` decoded a `timestamptz` as `'2026-08-09 12:00:00+00'`, a `text[]` as `'{a,b}'` and a `bytea` as `'\x0102'`, while the shared live window holds rows `@ultimat3/entity` parsed — and `compareValues` normalises a `Date` to its epoch, so **an edit to any column of any row jumped that row to the top of every `orderBy('createdAt', 'desc')` feed for every subscriber**, carrying the raw string into the window. `post.tags.map(…)` threw on the first patch | nothing, unless you name `PgOutputMessage`, `entityRow` or `PhysicalRow` from `@ultimat3/realtime/server` — `after`/`before` and `entityRow`'s return widen to `PhysicalRow`. It is a wire **convergence**: only a real walsender diverged, because `setRowObserver` emits already-parsed rows and the parity test handed the same object to both sides |
| 6 | a delta resume no longer seats a pre-policy cursor. `resumeFrom` advanced across the retained patch list, which is pre-policy by design, so a subscriber reconnecting inside the retain window gained the id of every row inserted for every **other** actor while it was away — and then received a `delete` frame carrying another tenant's row id | nothing. The leak `subscriber-gate` exists to close, re-opened one layer up and closed again |
| 9 | `@ultimat3/auth` no longer persists provider access or refresh tokens. `x_accounts.access_token` and `refresh_token` held live third-party credentials in the clear under a `tables.ts` header promising "no column holds a plaintext secret", and nothing ever read either one back | nothing, unless **your own** SQL selected either column — both are written `null` now. The type and the DDL are unchanged; keep a token you actually call out with in your own table, encrypted |

### Fixed in the same release, and none of it costs an edit

Read these if you built a workaround for one.

| Fix | What stops happening |
|---|---|
| `Gateway.stream()` resolved the provider between `reserve()` and the `try/finally` that releases it | a registered model no configured provider serves debited the estimate and never credited it back — on `MemoryBudgetStore`, which is per process and never expires, **five refused streams spent an org's whole ceiling with nothing ever sent**, and every later call was `X_AI_BUDGET_EXCEEDED` for the life of the process ([#319](https://github.com/developerz-ai/ultimate/issues/319)) |
| a successful login cleared the per-IP failure bucket | one credential the attacker owns bought unlimited stuffing — 4 guesses, 1 login, repeat: 160 guesses from one address against a 5-attempt limit, never locked ([#317](https://github.com/developerz-ai/ultimate/issues/317)) |
| the OAuth callback published uncoded internal exception text to an unauthenticated caller | connection strings and bind passwords reaching the browser, on two independent paths. The token-endpoint body is no longer reflected either — that request carries `client_secret` ([#318](https://github.com/developerz-ai/ultimate/issues/318)) |
| `readonly-sql` ended a `--` comment at `\n` only | a CR terminated the comment for Postgres and not for the scanner, hiding the payload from all four layer-3 checks — including `select pg_advisory_lock(42)`, whose **session** lock survives `ROLLBACK` and outlives the read on a pooled connection ([#316](https://github.com/developerz-ai/ultimate/issues/316)) |
| `diffRows` threw on a `money()` column | every `adminUpdate` on a money-bearing entity failed with an uncoded `TypeError` **after** `repo.update()` committed, landing zero audit entries ([#321](https://github.com/developerz-ai/ultimate/issues/321)) |
| `x db gen --allow-destructive` emitted a migration Postgres refuses | `drop table` with no preceding FK drop, tables ordered alphabetically rather than by dependency — `SQLSTATE 2BP01` during `ROLE=migrate`, with a `down` that cannot restore |

## 8.x → 9.0.0, entry by entry

**Five breaking entries, from closing the ten findings the 8.0.0 sweep filed rather than absorbed.**
Four are compile errors the moment you upgrade. The fifth changes what your cache ladder *is*, at
runtime, and it is the one to read even if nothing else here applies. No codemod.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `@ultimat3/render` splits into `.` and `./server` | you import a build-time name, or relied on importing the barrel to install the `.tsx` loader |
| 2 | `cache.tiers` names the ladder's own rungs, and is now read | your `app.config.ts` sets `cache.tiers` — **runtime behaviour changes even if it compiles** |
| 3 | `@ultimat3/storage` renames `IMAGE_FORMATS` / `ImageFormat` | you imported either |
| 4 | `@ultimat3/pwa` drops the forced-reload half of `version-skew` | you called `updateSignal` or `updatePolicy` |
| 5 | `@ultimat3/core` replaces `CacheTier` with `CacheTierName` | you named the type |

### 1. `@ultimat3/render` splits into `.` and `./server`

```diff
- import { defineRoute, renderToHtml } from '@ultimat3/render';
+ import { defineRoute } from '@ultimat3/render';
+ import { renderToHtml } from '@ultimat3/render/server';
```

55 names moved: the render pipeline (`renderToHtml`, `renderSsr`, `renderStatic`, `renderStreamHtml`,
the ISR controller) and the loaders (`installRenderLoader`, `compileStylesheet`, `stylesFor`,
`transformTsx`). `.` keeps the authoring vocabulary — `defineRoute`, `h`, `Fragment`, `island`,
`hydrate*`, the registry, the mode tables.

**Second, easily-missed half: importing `@ultimat3/render` no longer installs the `.tsx`/`.scss`
loader.** `@ultimat3/render/server` does. A test that did `await import('@ultimat3/render')` before
loading a page module must now import `/server`.

Why: `bun build --target=browser` on the barrel failed outright — *"Browser polyfill for module
`node:url` doesn't have a matching export named `fileURLToPath`"*, out of `css-modules.ts`. The
island this framework tells you to write could not be bundled.

### 2. `cache.tiers` names the ladder's rungs, and the ladder is now that declaration

```diff
- cache: { tiers: ['memo', 'lru', 'shared', 'isr'] }
+ cache: { tiers: ['request-memo', 'lru', 'redis'] }
```

`memo` → `request-memo`, `shared` → `redis`, and **delete `isr`** — it is a `RenderMode`, and the
routes that want it declare `render: 'isr'`. It named a cache rung that never existed.

**Read this even if your config already compiles.** The key was previously read by *nothing*:
`startCacheTiers` registered memo + lru unconditionally, redis on `REDIS_URL`, cdn on a purge
credential. An app declaring `tiers: ['request-memo']` measurably got
`['request-memo', 'lru', 'redis', 'cdn']`. Now the ladder is the declaration, which means:

- naming a rung the environment cannot supply **refuses the boot** — `redis` without `REDIS_URL`,
  `cdn` without a purge credential — rather than quietly building a shorter ladder
- an environment offering a rung the config does not name logs `cache.tier.unnamed` and builds nothing

If you relied on the old always-on `lru`, or on `REDIS_URL` adding a tier your config never
mentioned, **name it**.

### 3. `@ultimat3/storage` renames its image vocabulary

```diff
- import { IMAGE_FORMATS, type ImageFormat } from '@ultimat3/storage';
+ import { VARIANT_FORMATS, type VariantFormat } from '@ultimat3/storage';
```

Both packages exported those two names over **different sets**, so a storage caller narrowing on
storage's type had a type saying `gif` cannot occur and a value from core's probe that was one. If
you were probing rather than minting variants, the six-format set is `IMAGE_FORMATS` from
`@ultimat3/core` — which is what you actually had.

`variantKey()` also now refuses a format outside `VARIANT_FORMATS` instead of returning a key ending
`.undefined`.

### 4. `@ultimat3/pwa` drops the forced-reload half of `version-skew`

Removed: `updateSignal`, `updatePolicy`, `DEFAULT_GRACE_MS`, and the types `ForceReason`,
`UpdatePolicy`, `UpdatePolicyInput`, `UpdateSignalInput`. `AppUpdateAvailable` narrows to
`{ type, to }`, losing `from`, `forced` and `deadlineAt`.

Nothing performed the reload they described, and no runtime could have called them: `@ultimat3/http`
(tier 2) and `@ultimat3/realtime` (tier 3) both sit *below* `pwa` (tier 4). **Forcing a reload is not
a capability this framework has.** Notification is, and is complete — read
`useConnection().updateAvailable`, or compare the worker's posted `to` with `detectSkew`, and render
your own affordance.

### 5. `CacheTier` → `CacheTierName` in `@ultimat3/core`

The type behind entry 2. `@ultimat3/cache` still exports a `CacheTier` — it is the tier *interface*,
a different thing, and it is unchanged. The two sharing one name is what made a type error about
`CacheTier` unreadable.

## 7.x → 8.0.0, entry by entry

**Six breaking entries, from one whole-repo bug sweep.** Five are compile errors the moment you
upgrade. The sixth is a **silent** behaviour change, and it is the one to read even if nothing else
here applies to you. No codemod.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `@ultimat3/realtime` has two entries | you import a **server** name — NATS, pg replication, the sync node, the channel hub |
| 2 | `IdempotencyStore.settle` / `fail` take a reservation id | you call either, **or implement the interface** |
| 3 | `pwa.installPrompt`, `auth.afterSignInPath`, `ai.modelEnv` deleted | your `app.config.ts` sets one |
| 4 | `@ultimat3/manifest` drops `canonical` | you imported it |
| 5 | `@ultimat3/render` drops `matchRoute` / `RouteMatch` | you imported either |
| 6 | `SQL_CANCEL` projects its columns | you asserted on that constant's text |

### 1. `@ultimat3/realtime` splits into `.` and `./server`

```diff
- import { ChannelHub, createSyncNode, LiveQueryRegistry } from '@ultimat3/realtime';
+ import { ChannelHub, createSyncNode, LiveQueryRegistry } from '@ultimat3/realtime/server';
```

Client names — `useLive`, `liveHookFor`, `LiveClient`, the offline queue, rebase, the wire protocol,
cursors — are **unchanged on `.`**. A file importing both halves now writes both imports.

Why: the single barrel carried `useLive` beside `openNatsClient`, so `bun build --target=browser` on
an entry importing *only* the hook failed with *"Browser build cannot require() Node.js builtin:
`stream/web`"*, out of `nats`. **The island this framework tells you to write could not be bundled.**

The two barrels are **disjoint** — `./server` re-exports no client name — so which half a symbol
lives in is checkable rather than conventional. If an import stops resolving, the name moved to
`./server`; nothing was deleted.

### 2. `IdempotencyStore.settle` and `fail` take the reservation id

```diff
- await store.settle(key, value);
+ await store.settle(key, value, reservation.record.id);
```

`reservation` is what `store.reserve(key, hash)` answered. Same shape for `fail`.

**Read this if you implement the interface — it is the one silent entry in this major.** A store with
the old two-parameter method **still compiles**, because a shorter function is assignable to a longer
signature, and it **silently loses the fence**. Both statements now match on **id and state**, so a
straggler from a slow first attempt can no longer overwrite a replacement reservation still in
flight. The `fail` half was the worse one: a straggler's failure marked a *live* replacement
`failed`, and the replacement's own settle was then fenced out.

### 3. Three config fields are deleted

```diff
- pwa: { enabled: true, offline: 'runtime', installPrompt: true },
+ pwa: { enabled: true, offline: 'runtime' },
- auth: { signInPath: '/signin', afterSignInPath: '/dashboard' },
+ auth: { signInPath: '/signin' },
- ai: { mcp: { expose: true, path: '/mcp' }, modelEnv: 'ANTHROPIC_MODEL' },
+ ai: { mcp: { expose: true, path: '/mcp' } },
```

**There is no replacement key, because there was never a behaviour.** Each was declared, defaulted,
merged, and read by nothing. Use `createInstallController` from `@ultimat3/pwa`, send the visitor
from your own sign-in route, and pass `model` on the `llm()` request.

`ai.modelEnv`'s own doc comment argued for its deletion: *"an intention, not a behaviour… nothing
consumes the merged value… So the exact thing this key exists to prevent — a model string baked into
the image — is what actually happens."*

Same precedent as `JobsConfig.driver` in 5.0.0 and `realtime.heartbeatMs` in 4.0.0. All three fail at
**typecheck only** — and an app that builds its config into a variable before passing it loses
excess-property checking and sees no error at all. `scripts/config-readers.ts` now keeps the class out.

### 4. `@ultimat3/manifest` no longer exports `canonical`

Use `canonicalJson` from `@ultimat3/core`. It was the third of five copies of one serialiser;
`manifest`'s fed `buildId` **and the contract-diff equality**, so a `-0`/`NaN`/`Date` fold could make
a breaking API change diff as *"no change"* and ship silently.

### 5. `@ultimat3/render` no longer exports `matchRoute` or `RouteMatch`

Two exported route matchers existed with different precedence. `@ultimat3/http`'s trie is the live
one; render's had zero consumers repo-wide.

### 6. `SQL_CANCEL` projects its columns instead of `returning *`

It fed `toJobRecord`, which does `Number(row.run_at)` — so against a text-decoding `PgExecutor` every
timestamp came back `NaN`. Only an edit if you asserted on the constant's SQL text.

## 6.x → 7.0.0, entry by entry

**Four breaking entries, and only one of them can reach you at runtime.** Three are compile errors
the moment you upgrade; the fourth is a type you may never have named. None ships a codemod.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `ScrapeTarget.pageErrors` | you implement `ScrapeDriver`/`ScrapeTarget` yourself |
| 2 | `PwaRenderMode` | you import that type name |
| 3 | `PwaOfflineStrategy` | you import that type name |
| 4 | `PrerenderReport.skipped` | you read `x build --target static --json`, or the report in code |

### 1. `ScrapeTarget` gains a required `pageErrors: PageErrorRing`

**Only a third-party driver author pays this**, and nothing in an ordinary app implements
`ScrapeTarget`. If you build one — the shape `packages/scraping/README.md`'s driver-author example
builds — construct the ring and, if your transport can observe uncaught page exceptions, push to it.

```diff
+ import { createRing, type PageErrorRing } from '@ultimat3/scraping';

  const target: ScrapeTarget = {
    // …
+   pageErrors: createRing(200),
  };
```

A driver that **cannot** observe them builds the ring and never pushes — which is exactly what the
offline targets do. That is the whole migration.

**Required rather than optional, deliberately.** An optional ring lets a driver stay *silent* about
errors it can see, which is the gap this closed: nothing in `@ultimat3/scraping` subscribed to
`pageerror` at all, so an island that **threw** was invisible. A throw calls no console method, so
`console()` answered `[]` and a page whose script had died read as clean.

New on `ScrapePage`, and additive — no edit needed to consume them: `pageErrors()` and
`pageErrorsDropped()`. The dropped count makes the list a **floor**, not a total.

### 2 and 3. `PwaRenderMode` and `PwaOfflineStrategy` are deleted from `@ultimat3/pwa`

Two type-only renames. No member changed — only the name the type is declared under.

| Was | Is | Members, unchanged |
|---|---|---|
| `PwaRenderMode` | `RenderMode` | `'static' \| 'isr' \| 'ssr' \| 'stream'` |
| `PwaOfflineStrategy` | `OfflineStrategy` | `'precache' \| 'runtime' \| 'network-only'` |

```diff
- import type { PwaRenderMode, PwaOfflineStrategy } from '@ultimat3/pwa';
+ import type { RenderMode, OfflineStrategy } from '@ultimat3/pwa';
```

`@ultimat3/pwa` re-exports both under the canonical name, so the import path does not have to move —
`@ultimat3/core` is where they are declared and is equally correct.

**Why the alias existed and why it could not stay.** Tier 4 may not import tier 4, so `@ultimat3/pwa`
wrote its own copy of a set `@ultimat3/render` already had. That copy is what kept `spa` mapped to
`cache-first` after `spa` was deleted in 6.0.0 — the one strategy that gives an `app/` route a
**shared** cache entry, i.e. one signed-in member's HTML served to the next. The vocabulary is now
declared once at tier 0, and `bun run scripts/render-modes.ts --json` refuses a second declaration
anywhere in `packages/*/src`.

### 4. `PrerenderReport.skipped` carries the reason, not just the path

`readonly string[]` → `readonly SkippedRoute[]`, where a `SkippedRoute` is
`{ route, surface, render, reason, why }`. `PrerenderedPage` also gains `route`, the declared path a
concrete URL came from.

```diff
- for (const path of report.skipped) console.log(`skipped ${path}`);
+ for (const skipped of report.skipped) console.log(`skipped ${skipped.route}: ${skipped.why}`);
```

`x build --target static --json` now returns `emitted` and `skipped`, and the human path prints the
same rows.

**Why it changed.** `.x/static/` held a partial site and said nothing about the difference: `app/`
routes exist only through the server, so a tool pointed at the directory filed *"the island did not
mount"* against a route that was never emitted. A list of paths cannot distinguish "not emitted
because it needs a server" from "not emitted because it is broken", and those are opposite facts.

## 5.x → 6.0.0, entry by entry

**Installable `As of 2026-08-21`** — `npm view @ultimat3/core version` answers `7.0.0`, so 6.0.0 is behind `latest` and every entry below is a step you take on the way to it. Run that command anyway rather than trusting this line; a version written into a page goes stale on the next tag.

Seven breaking entries, and the first is a **runtime** refusal with no compile error in front of it.

### Start here — the one edit

Every single-label timezone name except `UTC` is refused. `isValidTimeZone` answers `false`, `canonicalTimeZone` answers `undefined`, `assertTimeZone` throws `X_TIMEZONE_INVALID` — and every `@ultimat3/time` formatter is downstream of that one call. **43 names change answer**, tabulated once under the `6.0.0` section of `git show v6.0.0:CHANGELOG.md`; that table is the source and is deliberately not copied here.

```diff
- formatDate(at, { locale, zone: 'CET' })
+ formatDate(at, { locale, zone: 'Europe/Paris' })
```

### Which class the name is in decides whether the swap is mechanical

| Class | Names | Replacement |
|---|---|---|
| geographic link — 24 of the 43 | `Japan`, `GB`, `Hongkong`, `NZ`, … | the `Area/Location` spelling: `Asia/Tokyo`, `Europe/London`, `Asia/Hong_Kong`, `Pacific/Auckland`. Textual — identical wall clock, identical offset |
| UTC alias | `UCT`, `Universal`, `Zulu` | `UTC` |
| the `GMT` family | `GMT`, `GMT0`, `GMT+0`, `GMT-0`, `Greenwich` | `Etc/GMT`, which still renders the label `GMT`. **Not `UTC`**, which renders `UTC` — same instant, different text on any surface that prints the zone name |
| abbreviation | `CET`, `EET`, `MET`, `WET`, `EST`, `MST`, `HST`, `EST5EDT`, `CST6CDT`, `MST7MDT`, `PST8PDT` | **none, and that is the defect.** An abbreviation names no jurisdiction and carries no DST rule, so only the author knows which city's clock was meant: `Europe/Paris` for `CET`, `America/New_York` for `EST5EDT`, `America/Phoenix` for `MST` |

`Etc/GMT+2` is unaffected — only a **leading** sign is a bare offset, and that `+` sits inside a real zone name. `US/Eastern` and `Asia/Calcutta` are unaffected too: a deprecated two-label alias is still `Area/Location`.

### Where the names hide, and why no build error finds them

`TimeZone` is `string` in `@ultimat3/time`, so `'CET'` compiles. Nothing fails until the call runs.

| Site | Spelling | At 6.0.0 |
|---|---|---|
| a formatter, or zone arithmetic | `zone:` on `formatDate`, `formatDateTime`, `formatRange`, `zonePartsAt`, … | throws `X_TIMEZONE_INVALID` on the first call |
| a scheduled task | `tz:` on `task()` | refused where the task is declared — `task()` validates through `isValidTimeZone`, so this one is caught at boot |
| `app.config.ts` | `defaultTimeZone` | refused at boot — `defineConfig` validates through core's own statement of the structural rule, so a stale key is `X_CONFIG_INVALID` naming the field, with the swap in its `fix:` |
| a client's `x-timezone` header | any of the 43 | no error — `resolveTimeZone` falls through to the configured default, so a hand-written client sending `CET` silently renders in your default zone. Browsers are unaffected: `Intl.DateTimeFormat().resolvedOptions().timeZone` is always `Area/Location` |

Find every candidate:

```sh
grep -rnE "(zone|tz|defaultTimeZone): *'[^/']+'" --include='*.ts' --include='*.tsx' .
```

Run it from the app root. Every hit is a single-label zone; `'UTC'` is the only one already correct.

### Why it changed

`Intl` answers "can I format this", never "is this an IANA zone", and at ICU 78 the two stopped agreeing: Bun 1.4 resolves `CET`, `EST`, `GMT` and `MST` where ICU 75 threw. A **runtime upgrade alone** therefore reopened the "no date without an explicit IANA zone" rule — silently, and in the direction that fails dangerous, because an abbreviation carries no DST rule. The judgement is now structural instead of delegated: an identifier is `Area/Location`, and `UTC` is the one legal exception. That refuses the single-label `backward` links along with the abbreviations, and is meant to — no structural rule keeps `CET` out while letting `Japan` in, both being one label, and the alternative is a denylist that grows with every tzdata release. [#251](https://github.com/developerz-ai/ultimate/issues/251), and [Timezones and dates](Timezones-And-Dates) for the rule it restores.

### Fixed, and neither costs an edit

| Fix | What changes for you |
|---|---|
| island JSX compiles through `babel-preset-solid` | client-side Solid reactivity inside an island works at all. An island containing JSX compiled to `React.createElement` and threw `ReferenceError: React is not defined` on first interaction, with the gate green. Two build-time dependencies join `@ultimat3/cli`; zero bytes reach your client bundle ([#243](https://github.com/developerz-ai/ultimate/issues/243)) |
| `@ultimat3/core` loads in a browser bundle | **core's** three module-scope `AsyncLocalStorage` constructions — the request context, the active span, the impersonation reason — moved onto one lazy seam, so `@ultimat3/ui` no longer throws `TypeError: undefined is not a constructor` at module evaluation ([#244](https://github.com/developerz-ai/ultimate/issues/244)). Six more constructions **outside** core were untouched at 6.0.0 and carry the same defect — `@ultimat3/db`, `@ultimat3/entity`, `@ultimat3/ai`; they are `[Unreleased]`, along with the guard that makes the rule a build error ([#255](https://github.com/developerz-ai/ultimate/issues/255)) |

Rebuild to pick either up.

## 4.1.0 → 5.0.0, entry by entry

Two breaking entries over six surfaces, one of which needs an edit. There is no codemod, and there
does not need to be: **the whole migration is deleting one line, and only if you wrote it.**

### Start here — the one edit

```diff
  jobs: {
-   driver: 'postgres',
    queues: ['app-default'],
    concurrency: 8,
  },
```

`jobs.driver` accepted `'postgres' | 'redis' | 'nats'` and had **no reader anywhere**. Boot always
built `createPgDriver`, so setting it to `redis` did not throw, did not warn and did not boot Redis
— it changed nothing and you silently got Postgres. If you were relying on it doing something, it
was not: you were on Postgres the whole time.

Which driver runs is `setJobDriver(driver)`, and only that:

```ts
import type { PgExecutor } from '@ultimat3/action';

// This release's API, declared because it is gone: since 31.0.0 the driver is `jobs:` in
// `apps/<app>/runtime.ts`.
declare function setJobDriver(driver: unknown): void;
declare function createPgDriver(options: { executor: PgExecutor }): unknown;
declare function createMemoryDriver(): unknown;
declare const executor: PgExecutor;

setJobDriver(createPgDriver({ executor }))   // production
setJobDriver(createMemoryDriver())           // a test
```

`JobsDriver` (the type) goes with it. `JobsConfig.driver` was its only use.

**Leaving the line in also works.** A spread carries a key no type names, so a stale
`app.config.ts` still boots and the field still does nothing — `packages/core/src/config.test.ts`
pins exactly that. TypeScript will flag it; the runtime will not.

### The other four need no edit unless you wrote a test driver

They are `@ultimat3/testing`'s `subscribe` fixture, which was **declared and had no driver** — so
nothing could have been implementing these types. They changed because they described an API that
could not work: `LiveTarget` was `{ name, queryHash }`, and a node keys a subscription by
`(name, input)`; a hash is the input already thrown away.

| Was | Is |
|---|---|
| `Subscribe = (target) => Promise<LiveFeed>` | `(target, input, actor?) => Promise<LiveFeed>` |
| `LiveTarget = { name, queryHash }` | `{ name }` — the query itself |
| `LiveFeed` had no `reconnect()` | it has one |
| `DRIVER_FIXTURE_NAMES` held `subscribe` | `FRAMEWORK_FIXTURE_NAMES` does; the framework builds it |

A test that destructured `subscribe` and called it now reads:

```diff
-const feed = await subscribe(liveFeed.as(actorFor(ada), { orgId: acme.id }));
+const feed = await subscribe(liveFeed, { orgId: acme.id }, actorFor(ada));
```

The actor is the third argument rather than baked into the target because that is where the
framework puts it: the shared window is built with **no subject**, and every decision about an
actor is per subscriber.

### Behaviour that changed without breaking a type

**Error fields are escaped where they are built.** `UltimateError` and `SchemaError` run
`singleLine` over `code`, `title`, `cause`, `fix` and `docs` in their constructors, so `.message`,
`.cause`, `format()`, `toJSON()` and any renderer you write are one line by construction. Measured
over every shipped `cause:`/`fix:` literal: none contains a newline, so no framework message
changed. If you build error text from a value a CALLER controls, you no longer have to remember —
and if you were already escaping, `singleLine` is idempotent, so nothing doubles.

**One `fix:` line changed text.** `X_REPLICATION_FAILED` on SQLSTATE `42704` said
`x db replication init`, which is not a command — `x db` takes `gen`, `migrate`, `reset`, `seed`,
`studio`, `branch`, `backfill`. It now names the `CREATE PUBLICATION` an operator can paste.

### One thing to know before you subscribe to a projected live query

Not a change in this release — a defect it made visible. If a `query({ live: true })` declares an
`orderBy` on a column its rows do **not** carry (a projection that omits it), every change to a row
reads as a move, and the re-delivered row is the raw entity row rather than the projection. Columns
you left out of the projection reach the subscriber. [#230](https://github.com/developerz-ai/ultimate/issues/230),
and [Known gaps](Known-Gaps) carries it. Until it is fixed, order a live query by a column its rows
carry.

## 3.0.0 → 4.0.0, entry by entry

Twenty-five `BREAKING —` entries. Most are one of two shapes: a **declaration nothing read**, deleted rather than implemented, and a **surface that answered the wrong thing**, corrected. Full rationale per row in the `4.0.0` section of `git show v4.0.0:CHANGELOG.md`.

**Start here — these three change behaviour whether or not you edit anything:**

| Surface | The edit |
|---|---|
| `on delete` now reaches the generated SQL. Any app that ever declared `references(…, { onDelete })` generates **different DDL** | run `x db gen` and read the diff before migrating. Every `add constraint` this framework had ever emitted dropped the rule, so the database has been refusing deletes under a declared `cascade`. Drift also gains `changed-foreign-key`, whose `fix:` hands over a `drop constraint` / `add constraint` pair — `add constraint` alone is `42710` on a name already taken |
| `llm()`'s `cache.semantic.scope` receives `{ input, ctx }` and **defaults to the calling actor**, not `'global'` | `scope: (input) => input.orgId` → `scope: ({ ctx }) => ctx.actor.orgId ?? 'none'`, or delete `scope` and take the default. A semantic lookup is a cosine nearest-neighbour with no tenant predicate, so the old shared store answered one tenant with another tenant's completion — reproduced at similarity 1.0. A deliberately shared cache must now say so |
| `reapBranches()` skips branches whose base is not `current_database()` | none, and re-read it if you run two Ultimate apps on one Postgres: `listBranches()` walks `pg_database` for the whole server, so one nightly sweep was dropping the *other* app's branches. A pre-4.0 marker records no base and is now skipped rather than dropped; the next `createBranch` writes it down, so it self-heals with no migration |

**Deleted because nothing read them** — in every case the edit is "delete the option":

| Surface | The edit |
|---|---|
| `CaptureOptions.timeoutMs` and `CaptureRequest.timeout` (`@ultimat3/scraping`) | delete them. The port required a timeout, `page-over-target.ts` threaded it, and **no driver honoured it** |
| `ScrapeTarget.click`'s `index` parameter | delete it. It was unreachable from the public vocabulary — `ScrapeFrame.click` takes `(selector, options?)` and has no index — and the two drivers disagreed on it |
| `PrecacheAsset.critical` (`@ultimat3/pwa`) | delete it. `buildPrecacheManifest` never copied it, and the documented promise ("critical assets are precached even if large") was vacuous — there is no size filter at all |
| `PERIODIC_SYNC_TAG`, `BackgroundSyncOptions.periodicMinIntervalMs` (`@ultimat3/pwa`) | delete them. Periodic Background Sync was never implemented in any sense: no listener, no registration, no capability flag |
| `realtime.heartbeatMs` (`RealtimeConfig`) | delete the key — `RealtimeConfig` is now `{ enabled, tier, transport, urlEnv }`. The socket beat is `new LiveClient({ heartbeatMs })` (browser code, which cannot read server config) and the presence beat is derived. **There is no runtime refusal**: `section()` copies unknown keys through, so a stale key is silently inert (25.0.0 refuses it at boot) |
| `@ultimat3/seo` no longer exports `extensionOf` | delete the import; `parseImageQuery` reads the format off the query |
| `@ultimat3/realtime` no longer exports `qidOf` or `canonicalJson` | change the import: `queryHash` from `@ultimat3/query`, `canonicalJson`/`fingerprint` from `@ultimat3/core`. **No live subscription re-keys** — the two spellings differed only on values JSON cannot carry |

**Corrected, because they answered the wrong thing:**

| Surface | The edit |
|---|---|
| `adminResource` no longer pluralises an entity name | set `path:` explicitly if you relied on the doubled URL. Every entity in both tracked apps is already named plural, so `entity('orgs')` was served at `/admin/orgses`. Which plural a name takes is an app's convention, not a mechanism the framework can own (axiom 8) |
| A local disk's signed URLs carry the **registered disk name**, not the driver kind | none, if you use `defineStorage` — it calls `registerAs(diskName)` at boot. A disk registered as `uploads` used to 404 every signature it had just written |
| `ordinal(value)` takes no locale | delete the second argument. It picked the plural category with your locale and appended the **English** suffix regardless, so `ordinal(1, 'de')` was `'1th'` |
| `registerFrameworkCatalog()` and `registerMailCatalog()` take no `locale` | delete the argument. `defineCatalogs` called them once per locale, seating the English-only catalog under **every** locale an app declared — an app shipping only `es` served English chrome with `isMiss` reading `false`, which is a fallback locale chain the i18n package forbids by name |
| `t.date` refuses a date-time with no offset and no `Z` | send `2026-08-19T10:00:00Z`. `2026-08-19T10:00` resolved against the **host process's** zone, so one wire value meant a different instant on each pod — reachable from a request through `coerceQuery`, and published as `format: 'date-time'`, which RFC 3339 requires an offset for |
| `in` with a non-array operand matches **no** rows on both drivers | pass an array. It matched one row in Postgres (the scalar was wrapped) and none in memory; `in` with a NULL in the list disagreed in the other direction, and the SQL now emits `(col in (…) or col is null)` |
| `isValidCron` / `parseCron` refuse an unsatisfiable day/month pair (`'0 0 30 2 *'`) | fix the expression; the refusal names the pair. It used to parse clean and then burn ~184ms of blocking CPU per tick in the scheduler's leader loop before throwing |
| `createRateLimiter({ now })` → `createRateLimiter({ clock })` | `{ config, now: () => t }` → `{ config, clock: { now: () => new Date(t) } }`. Callers that passed neither are unaffected |
| `requiresApp` is enforced by the dispatcher | none, unless a script matched on the old message. Outside an app, `x secrets set` and its siblings now answer `X_NOT_IN_APP` |
| `NackOptions.countsAsAttempt: false` no longer files a job `suspended` | none. "Do not burn an attempt" and "this is a `step.sleep` suspension" were one flag, so the worker's limiter and `job.concurrency` sheds pushed rows out of `ready` — and `queue_depth` / `queue_oldest_ready_seconds` under-reported because of it |
| A read whose input carries a `Date`, `Map` or `Set` gets a new cache key and cursor scope, **once** | none. `Object.keys(date)` is `[]`, so every date rendered `{}` and one key answered for every date window a read ever served. Affected cursors answer `X_CURSOR_INVALID` once with "request the first page again"; ordinary inputs are byte-identical |

**Type-level, for hand-built literals and exhaustive switches:**

| Surface | The edit |
|---|---|
| `ColumnDescription` / `ReferenceDescription` gain `onDelete: OnDelete \| null` | add the field to hand-built description literals (a test fixture, a custom generator). `null` is Postgres' `no action` and is the old behaviour |
| `DriftKind` gains `changed-foreign-key` | a `switch` over `DriftKind` with no `default` no longer compiles |
| `BranchInfo` gains `base: string \| null` | re-type if you built the shape by hand |
| Five generators write **typed** test filenames | re-run the generator, or rename by hand. `x verify` selects a suite by filename, so a generated `contractTest(…)` inside a plain `*.test.ts` ran under `unit` while `x test contract` answered `X_TEST_NO_FILES` — a step that passed by having nothing to run. `x g action`/`x g mutator` now also write `<name>.contract.test.ts`, `x g query --live` writes `<name>.live.test.ts`, and `x g job`/`x g task`/`x g backfill` write `<name>.job.test.ts` |

**One migration to run:** the `x_jobs` idempotency index gains the tenant. It was `(name, idempotency_key)` while the row already carried `tenant_id`. `x db migrate` applies it.

## 2.0.0 → 3.0.0, entry by entry

Ten `BREAKING —` entries, all from one bug sweep. Each was a documented surface that did nothing, or did the wrong thing; the fix is the edit named beside it. Full rationale per row in the `3.0.0` section of `git show v3.0.0:CHANGELOG.md`.

| Surface | The edit |
|---|---|
| `defineAuth({ mfa: { required: true } })` — refused at boot (`X_CONFIG_INVALID`), and `AuthMfaPolicy.required` narrowed to the literal `false` | delete `mfa.required`; enforce the requirement in your own enrolment flow. Nothing ever read the flag, so a user who never enrolled got a fully-privileged session under it |
| `enrolTotp(input)` → `enrolTotp(auth, input)`; `input.issuer` is now optional | pass the `auth` you built with `defineAuth`. The configured issuer never reached the `otpauth://` URI before |
| `@ultimat3/http` no longer exports `appErrorStatus()` | read your own registration module. `registerErrorStatus()` and `statusFor()` are unchanged |
| `SyncSocket.lastSeenAt` → `lastSeenMonotonicMs`, on `Clock.monotonic()` | rename the read. If you were formatting it as a date you were already wrong — the rename makes `new Date(...)` a compile error |
| `SQL_OUTBOX_RELEASE` and `SQL_OUTBOX_MARK_PUBLISHED` take one more parameter each (1 → 2, 2 → 3): the claimant | pass the claimant. `OutboxStore.release`/`markPublished` take it as an optional trailing argument, so an unfenced store still compiles |
| `SocketRegistry.sweepIdle()` → `idle()`, which returns the over-budget sockets and removes nothing | call `idle()` and evict through the node, or set the budget with `createSyncNode({ idleTimeoutMs })` |
| `DESCRIPTION_MIN_LENGTH` deleted from `@ultimat3/seo` | delete the import. There is no replacement and no minimum description length is checked — the constant was documented as enforced and was read by no validator |
| A metric redeclared with different `bounds` or a different `observe` is refused (`X_METRIC_NAME_INVALID`) | make the second declaration state the same `bounds`/`observe`, or fetch the handle without options — `gauge(name)` is unchanged |
| `Seed.run()` resolves with `SeedRun` instead of `void` | re-type the result if you typed it `void`. Awaiting it for the side effect alone is unaffected |
| `SeedContext.insert` skips a stored row instead of overwriting it | expect `skipped`, not an overwrite. `upsert` is the verb for a row the table keys |

`cachedFormatter` and `canonicalLocale` moved from `@ultimat3/time` to `@ultimat3/core` and are re-exported from `time`, so **no import breaks** — it is listed here because the move is real, not because it costs an edit.

## 1.x → 2.0.0, entry by entry

**Thirty-three `BREAKING —` entries — the largest major this project has shipped, and the first one semver covered.** Written up here `As of 2026-08`; the page carried a row pointing at this section for six releases and never carried the section. Full rationale per entry in the `2.0.0` section of `git show v2.0.0:CHANGELOG.md` — the numbers below are that section's own order. No codemod.

Two things are not compile errors and are the ones to read first: the **seven behaviour changes** under *Start here*, and the **one migration** every app with a `money()` column owes.

| # | Surface | Costs you an edit if |
|---|---|---|
| 1 | `x db branch` takes a verb | you ever ran the bare-name form, which created a database |
| 2 | `x new` writes no migration | you scaffold a new app, or your app carries a hand-written `0000_initial.sql` |
| 3 | an MCP tool is named by its export name, verbatim | you read a tool name off `openapi.json`, `describe().mcp.tool` or `.tool().name` |
| 4 | `selectMailDriver` refuses with no mail credential | you send mail from `staging` or `production` |
| 5 | a lapsed fleet slot cannot be renewed by its holder | a job run outlives its slot lease |
| 6 | `@ultimat3/query` ships no read-cache seam of its own | you called `setReadCache`, `invalidateQueryTags`, or imported `ReadCache` |
| 7 | `@ultimat3/auth` drops `requireRole` / `requireScope` | you gate a route with either |
| 8 | `@ultimat3/db` drops `readOnly()` and its four companions | you imported any of them |
| 9 | `@ultimat3/seo` drops the performance-budget surface | you imported `checkBudgets`, `parseBytes`, a `Budget*` type, or set `RouteRecord.budget` |
| 10 | `@ultimat3/seo` drops `renderLd` | you called it |
| 11 | seven zone and locale helpers are gone | you imported `attachTimeZone`, `timeZoneOf`, `attachLocale`, `localeOf`, `negotiateLocale`, `isValidTimeZone` or `resolveTimeZone` |
| 12 | `@ultimat3/seo` drops `renderHeadTags` | you called it |
| 13 | a derived `BudgetLedger` bills its parent | you already sit at an `llm()` budget ceiling — no signature changed |
| 14 | `idempotencyKeyFor` takes the actor, required and third | you call it, **or** you hold idempotency records written before the deploy |
| 15 | `Idempotency-Key` is enforced at 255 characters | a client sends a longer key |
| 16 | `@ultimat3/action`'s `fingerprint` is SHA-256/16 | you enqueue an action job across the deploy boundary |
| 17 | `markReady()` throws `X_LIFECYCLE_DRAINED` after a drain | a test or a process drains and then starts a role |
| 18 | a drain is bounded at 25s, and a hook that outruns it is abandoned | your drain legitimately takes longer |
| 19 | `cacheKeyFor` takes a fourth, required `authority` | you call it directly |
| 20 | the query fingerprint is SHA-256/16 hex | you hold cursors minted before the deploy |
| 21 | `semantic.remember` refuses a TTL the tiers refuse | you passed a non-finite or negative lease |
| 22 | `OutboxRelay.stop()` returns `Promise<void>` | you await teardown, or implement the interface |
| 23 | `TierFailure.tier` is `TierLabel` | you `switch` over it with no `default` |
| 24 | `hello` carries no cursors | you build a `hello` frame by hand, or read `FRAME_LIMITS.resume` |
| 25 | three more `@ultimat3/realtime` surfaces move | you call `qidOf`, read a mutation's `status` after a drain, or implement `SyncNode` |
| 26 | four projection changes — what a value becomes when it leaves the process | you have a `money()` column (**a migration**), read `schema.nullable`, pass an unclonable `.default`, or take a nested object as `query({ input })` |
| 27 | `EPOCH` is gone; call `epoch()` | you imported it, or declare a 6-field cron |
| 28 | `job()` and `backfill()` require a `tenant` | you declare any job or backfill |
| 29 | one `resolveEnvironment`, and it is `@ultimat3/core`'s | you imported seo's, or wrote `'preview'` |
| 30 | the NATS wire client is `nats@2.29.3`, behind the same transport seam | you imported a hand-rolled NATS name, or faked a byte stream in a test |
| 31 | `@ultimat3/cli` exports `checkSourceDrift`, not `checkDrift` | you imported the CLI's |
| 32 | `invariants` is a function, and `invariant()` takes a built expression | you declare an entity with invariants |
| 33 | the framework's version is a call, not a constant | you imported `FRAMEWORK_VERSION`, `DEFAULT_SERVER_INFO` or `CLI_VERSION` |

### Start here — entries 4, 5, 13, 15, 17, 18 and 21 change behaviour with nothing failing to compile

| # | What changes | What you do |
|---|---|---|
| 4 | with neither `SMTP_URL` nor `RESEND_API_KEY`, `staging` and `production` install a driver that rejects every send with `X_MAIL_CREDENTIAL_MISSING`. `development` and `test` are unchanged, and an app that sends no mail still boots — the refusal is on the send, not at boot | set one of the two env keys in every environment that sends. The SMTP `Message-ID`, and so `SendResult.id`, is now content-derived and stable across attempts of one send |
| 5 | `SQL_LEASE_RENEW` fences on `expires_at > now()` as well as `holder`, matching the memory store. A run whose slot lapsed is cancelled with `X_JOB_SLOT_LOST` instead of running on uncapped past `job.concurrency` | nothing, unless a handler holds a slot longer than its lease — raise the lease, or shorten the run. This is what the documented contract already said and what `x dev` already did |
| 13 | a derived ledger bills its parent, so a call that used to slip past a `request` ceiling can throw `X_AI_BUDGET_EXCEEDED`, and `gateway.spent()` returns a larger — correct — number | raise the ceiling, or accept the refusal. Listed as breaking because it is observable to an app already at its limit, even though it makes *"derive can only tighten"* true for the first time |
| 15 | `Idempotency-Key` is enforced at 255 characters. The OpenAPI operation published `maxLength: 255` all along and nothing checked it | shorten the key. A client sending longer keys worked by accident and now gets a 400 |
| 17 | `markReady()` throws `X_LIFECYCLE_DRAINED` on a drained lifecycle instead of declining in silence | call `resetLifecycle()` between a drain and the next start — which is what three test files were already doing by hand. A process that drains and then starts a role now fails at the mistake rather than binding a socket that answers 503 forever |
| 18 | a drain is bounded at **25s** by default and a hook that outruns it is **abandoned, not stopped** — it is still running when the process exits. `drainDeadlineMs()` returns a `number` always, and `remainingBudget()` is a `number` rather than `number \| undefined` | if your drain legitimately takes longer, say so — and move the pair together, or you have only relocated the kill |
| 21 | `semantic.remember` puts its TTL through `assertTtl` like every other write, with `jitterFraction: 0` | pass a finite, non-negative lease. It used to compute `ttlMs` itself and hand a tier a value no other write path can produce |

Entry 18's pair, both sides or neither:

```ts
import { configureLifecycle } from '@ultimat3/core';

configureLifecycle({ deadlineMs: 600_000 });   // and terminationGracePeriodSeconds >= 600
```

From 24.0.0 on the boot overwrites this call: `drain: { deadlineMs: 600_000 }` in `app.config.ts`.

`jobs` and `realtime` are the two roles that most need a bound and declared none, so before 2.0.0 they drained unbounded — a worker pod holding a long job past `terminationGracePeriodSeconds` is `SIGKILL`ed by the kubelet mid-statement, which is the failure the deadline exists to prevent.

### 26. What a value becomes when it leaves the process — and the one migration

A `money()` property is **three** physical columns, not two: `<p>_minor`, `<p>_currency` and the new `<p>_scale`. **Every existing app needs a migration** — without the column, every read of that table names a column it does not have.

```sql
alter table "<t>" add column "<p>_scale" integer check (<p>_scale is null or (<p>_scale >= 0 and <p>_scale <= 15));
```

Byte-for-byte what `generateMigration`'s `columnClause` emits. `NULL` is the right value for every existing row: it means *the currency's own minor unit*, which is what those rows always meant, where `0` would mean whole units. `examples/dummy/packages/db/migrations/0002_money_scale.sql` is the worked example, hand-written because `x db gen` answers `X_MIGRATION_SNAPSHOT_MISSING` in an app whose `0001` records no snapshot.

The other three projections in the same entry:

| Was | Now |
|---|---|
| `t.nullable(x)` emitted `{ …converted, nullable: true }` | `{ anyOf: [<converted>, { type: 'null' }], …annotations }`. `nullable` is an OpenAPI 3.0 keyword no later draft defines, so every validating consumer rejected `null`. A hand-written consumer reading `schema.nullable` reads `schema.anyOf` instead |
| `.default(value)` accepted any value | a default `structuredClone` refuses — a function, a class instance, a `Proxy` — throws `X_SCHEMA_DEFAULT_UNSHAREABLE` at the **first import of the file that declares it**. Pass a plain value, or a factory the handler calls |
| `query({ input })` accepted any schema | an input that cannot survive a query string is refused at `query()` with `X_QUERY_INPUT_UNENCODABLE`, in the declaring file. A read is `GET /_x/query/<name>`, so its input is characters: flatten the nested object, or make it an `action` |

### Entries 6, 14, 16 and 20 — state that does not survive the deploy boundary

No edit for most apps, and each is a one-time cost worth knowing before it is a support ticket.

| # | What goes cold, or re-runs | Why, and what to do |
|---|---|---|
| 6 | a cached query is cold once | `@ultimat3/query` no longer ships its own read-cache seam. Removed: `setReadCache`, `getReadCache`, `invalidateQueryTags`, `MemoryReadCache`, `DEFAULT_READ_CACHE_MAX_BYTES`, and the types `ReadCache` and `ReadCacheEntry`; `DEFAULT_READ_CACHE_TTL_MS` stays. A Redis deployment's read path changes in **both** directions — it was the Redis tier alone, so every cached read was a network round trip; it is now read-down/promote-up across `request-memo → lru → redis`, and concurrent misses of one key share a single load |
| 14 | an in-flight idempotency record is unreachable | the stored key's shape changed with the signature, so on the shared Postgres store a retry crossing the deploy boundary finds no record and **re-runs the handler**, inside the 24h window. `truncate x_idempotency` after deploying makes that state honest rather than half-reachable. The memory store dies with its process and is unaffected |
| 16 | an action job does not dedupe against its pre-deploy row | `@ultimat3/action`'s `fingerprint` is SHA-256/16, so `job-handle.ts`'s dedupe key `action:<name>:<fingerprint>` changed. Action idempotency itself is unaffected in practice, because the key changed too |
| 20 | a cursor minted before the deploy is rejected once | the query fingerprint is SHA-256/16 hex where it was FNV-1a/32 — 4×10⁹ values, brute-forceable offline in seconds, and a fingerprint here is a **sharing key over client-chosen input**. The canonical form is unchanged, so only the hash moved; `X_CURSOR_INVALID`'s `fix:` is already *request the first page again* |

An app that installed its own read cache registers it where every other cached surface already took one:

```diff
- setReadCache(myCache);
- invalidateQueryTags(tags);
+ registerTier(myTier);        // from @ultimat3/cache
+ invalidateTags(tags);        // literally the same call
```

A process that registers no tier reads **uncached** rather than filling a store no fan-out can see.

### Entries 1 and 2 — the CLI

`x db branch` takes a verb. The argument *was* the branch name and the dispatcher fell through to it, so `x db branch` with the argument `ls` (the verb is `list` since 26.0.0) — the `fix:` line the top-level `branch` command handed out while it was planned (it left the registry `As of 2026-11-16`, [Known gaps](Known-Gaps#open-by-decision)) — cloned the database into one called `ls`. A stray database is not a typo an agent can see: it is a copy of production-shaped data with a name nobody will recognise a week later.

```diff
- x db branch feat-new-billing
+ x db branch create feat-new-billing
```

| Verb | What it does |
|---|---|
| `x db branch create <name>` | the old bare-name form, said out loud |
| `x db branch list` | name, location, created-at, size |
| `x db branch delete <name>` | what only `dropBranch('<name>', { force: true })` could do before |

Every verb is itself a legal branch name, so verb-first is the only shape where a name cannot be read as a subcommand. A word outside that set is `X_CLI_UNKNOWN_COMMAND`, and its `fix:` hands your own word back inside the command that still creates it. `delete` (`drop` until 26.0.0) takes no confirmation flag deliberately — it may only remove what `list` shows. `branchSql` is removed with the `psql` shell-out it was the text for; an external clone now runs through `@ultimat3/db`'s `createBranch()`, which is what makes `list` work at all — the old path wrote the database and no marker comment, so every branch the CLI made was invisible to the only lister the framework has. Branches created by the old path carry no marker and are listed and dropped by neither.

`x new` writes no migration: the `0000_initial.sql` it wrote under `packages/db/migrations/`, and its `.hash`, are gone from the scaffold, and `x db gen` is that directory's single writer (axiom 1). A hand-written first migration could not carry the `.snapshot.json` only the generator produces. **A scaffold that declares an entity is therefore red on `x verify`'s `drift` step until the first generate runs, and that is correct behaviour:**

```sh
x db gen "initial"
x db migrate
```

`bin/setup` runs both for you, generating only when the directory holds no `.sql`.

### 3. An MCP tool is named by its export name, verbatim, on every surface

`snake_case` tool names are gone, and so is `toToolName`. One primitive was reachable under one name and published under another — the **served** name has only ever been the export name, while three *publishers* spelled the same tool `publish_post`. So an agent handed `openapi.json` called `tools/call { name: "publish_post" }` and got ToolNotFound: the catalog it was given was the wrong one.

| Was | Now |
|---|---|
| `publishPost.tool().name` → `'publish_post'` | `'publishPost'` |
| `openapi.json` → `"x-ultimate": { "mcpTool": "publish_post" }` | `"mcpTool": "publishPost"` |
| `publishPost.describe().mcp.tool` → `'publish_post'` | `'publishPost'` |
| `import { toToolName } from '@ultimat3/action'` / `'@ultimat3/query'` | removed from both — there is no derivation left to call |

Nothing that *worked* moves: a `tools/call`, a `scopes:` entry and a `visibleTo` list were already spelled verbatim, and a snake_case `scopes:` entry was already `X_MCP_SCOPE_UNKNOWN` at boot. What moves is everything read off the published contract — run `x manifest` to regenerate `openapi.json`, then re-point any agent prompt, saved tool allowlist, generated client or test that took its tool name from `x-ultimate.mcpTool`, `describe().mcp.tool` or `.tool().name`. `x.manifest.json` is unaffected: its `mcp` fact never carried a tool name.

### Entries 27, 29, 31 and 33 — renamed, one import each

```diff
- import { EPOCH } from '@ultimat3/time';
+ import { epoch } from '@ultimat3/time';        // 27 — call it: epoch()

- import { resolveEnvironment } from '@ultimat3/seo';
+ import { resolveEnvironment } from '@ultimat3/core';   // 29

- import { checkDrift } from '@ultimat3/cli';
+ import { checkSourceDrift } from '@ultimat3/cli';      // 31 — same signature, same findings

- import { FRAMEWORK_VERSION } from '@ultimat3/core';
+ import { frameworkVersion } from '@ultimat3/core';     // 33 — call it: frameworkVersion()
```

| # | Why the spelling had to move |
|---|---|
| 27 | `EPOCH` was one shared mutable `Date` exported from a tier-1 package, so any consumer calling `EPOCH.setUTCFullYear(...)` corrupted it for every other consumer in the process, permanently and silently. A `Date` cannot be frozen — `Object.freeze` does not close `setTime` — so it could not be fixed in place. `instant()` also returned the caller's own object and now does not, and `describeCron` **refuses** a 6-field expression with `X_CRON_NOT_DESCRIBABLE` where it used to return a wrong sentence |
| 29 | the name existed in `@ultimat3/core` and `@ultimat3/seo` with different parameters and different return unions — the axiom-1 violation the 1.1.0 notes named and deferred. Core's takes an options object, `resolveEnvironment({ env })`, and **throws** `X_ENVIRONMENT_INVALID` on a typo'd `ULTIMATE_ENV`; `tryResolveEnvironment()` is the caller that must answer rather than fail |
| 31 | two functions named `checkDrift` answered two different questions. `@ultimat3/db`'s keeps its name and its meaning — the live database against the ledger. The CLI's is the entity source hashed against what `x db gen` recorded, no database. Nothing an app writes calls either |
| 33 | read at module scope, the version resolved before `main` in every process that imported core, so `x build --target binary` produced an executable that threw at import. `@ultimat3/mcp`'s `DEFAULT_SERVER_INFO` becomes `defaultServerInfo()` and `@ultimat3/cli`'s `CLI_VERSION` becomes `cliVersion()` for the same reason — a constant holding the result is the module-scope read again, one import away |

Entry 29 also renames one environment across seo's surface. `isIndexable()` and `RobotsConfig.environment` take core's `Environment`, so `'staging'` is accepted and `'preview'` is a compile error; **no `robots.txt` body changes**, because neither spelling was ever indexable and only the `# environment:` comment line moves.

```diff
- buildRobots({ environment: 'preview' })
+ buildRobots({ environment: 'staging' })
- import type { SeoEnvironment } from '@ultimat3/seo';
+ import type { Environment } from '@ultimat3/core';
```

### 30. The NATS wire client is `nats@2.29.3`, and the transport seam did not move

`@ultimat3/realtime` hand-rolled the protocol — framing, parser, PING/PONG, TLS upgrade, inbox muxing and reconnect, 1,019 LOC plus a 431-line fake nats-server to test it. All of it is deleted, on [`docs/idea/18-build-vs-wrap.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/idea/18-build-vs-wrap.md)'s criterion: own what must join the transaction, context and error machinery; wrap a wire protocol with a dominant maintained client, because an agent knows that client's semantics from training and can never know a reimplementation. `nats` is the first external runtime dependency any `@ultimat3/*` package has taken, pinned exact, importable from exactly one file.

`Transport`, `NatsTransport`, `NatsTransportOptions` and `selectTransport` are the same seam and cost no edit. The test seam moved up one level, from an injected byte stream to an injected client:

```diff
- new NatsTransport({ url, bucket, open: (target) => Promise.resolve(stream) });
+ new NatsTransport({ url, bucket, connect: fakeNatsConnect(broker) });
```

| Direction | Names |
|---|---|
| removed | `NatsConnection`, `NatsConnectionOptions`, `NatsConnectOptions`, `NatsProtocolParser`, `NatsOperation`, `NatsServerInfo`, `NatsStream`, `natsStreamOver`, `bunNatsStream`, `FakeNatsServer`, `fakeNatsStream` |
| added | `NatsClient`, `NatsConnect`, `NatsClientOptions`, `NatsRequestOptions`, `NatsRequestManyOptions`, `openNatsClient`, `FakeNatsBroker`, `fakeNatsConnect` |
| unchanged, moved to `nats-client.ts` | `NatsHeaders`, `NatsMessage`, `NatsMessageHandler`, `NatsSubscription`, `NatsTarget`, `parseNatsUrl` |

The JetStream KV layer stays ours: this client's KV abstraction expresses neither per-message TTL nor a batch `multi_last` direct get.

### Entries 7–12 and 24 — deleted because nothing read them

Every one had zero callers in the framework and in both tracked apps. In each case the edit is *delete the import*, and the replacement — where there is one — is named beside it.

| # | Gone | Instead |
|---|---|---|
| 7 | `requireRole` / `requireScope` (`@ultimat3/auth`) | declare the rule as a `Policy` — `can('admin:access')`. They decided a 403 outside `@ultimat3/policy`, so a route gated that way reported `policy: null` in `x routes`, in `framework.manifest.json` and in `openapi.json`, and `x policy list` reported its permission unenforced. `requireActor` / `currentActor` stay — those assert *authentication* |
| 8 | `readOnly()`, `assertReadOnly()`, `inspectStatement()`, `MutationVerdict`, `ReadOnlyOptions`, `readonlyViolation()` (`@ultimat3/db`); `X_READONLY_VIOLATION` is retired | `readOnly(db()).query(f)` → `readOnlyQuery(text, { role: await ensureReadOnlyRole() })`, which reports which defences engaged. The deleted lexer judged statement keywords and nothing else, so `select pg_sleep(60)` and `select pg_read_file('/etc/passwd')` both read as reads |
| 9 | `checkBudgets`, `assertBudgets`, `parseBytes`, `DEFAULT_BUDGET`, `BUDGET_UNITS`, the four `Budget*` types, `budgetExceeded()`, `RouteBudget`, `RouteRecord.budget` (`@ultimat3/seo`); `X_SEO_BUDGET_EXCEEDED` is retired | nothing to call — the gate that runs is `@ultimat3/cli`'s, raising `@ultimat3/render`'s `X_BUDGET_EXCEEDED`. seo is tier 1 and cannot see a build's bytes, so it was never the package that could answer. The retired code's row moves under *Reserved codes* so an old log line still resolves |
| 10 | `renderLd` (`@ultimat3/seo`) | `ld.*` and `meta.ld` — `renderMeta` already emits one `<script type="application/ld+json">` per node, and an app calling both emitted its graph twice |
| 11 | `attachTimeZone`, `timeZoneOf` (`@ultimat3/time`), `attachLocale`, `localeOf` (`@ultimat3/i18n`), `negotiateLocale`, `isValidTimeZone`, `resolveTimeZone` (`@ultimat3/http`) | write the zone with `createContext({ tz })` or `withChildContext({ tz })`, read it with `currentTimeZone()`, and take the other three from the packages that own them. `HttpConfig.locale` and `HttpConfig.tz` hold header and cookie **names** only |
| 12 | `renderHeadTags` (`@ultimat3/seo`) | `renderHead(headFromMeta(meta, seoRenderers()))`. It escaped `</` and nothing else and had no caller, while `renderHead` — the path every `x dev` and every build takes — escaped nothing at all: two serializers, the unused one weaker and the used one vulnerable. It could not borrow render's escapers, because `xml.ts` escapes **into** entities, which is right for XML and exactly wrong inside a raw-text element |
| 24 | `HelloFrame.resume` and `FRAME_LIMITS.resume` | drop the key. A cursor rides its own `subscribe` frame, which is where resume was always decided — the node replied `resume: []` and read the field from nobody, so every reconnect shipped each cursor twice, up to 512 ids per subscription, during the exact restart storm the herd bound exists to flatten |

`PROTOCOL_VERSION` was deliberately **not** bumped for entry 24: `decode` builds a whitelist, so a new node drops an old client's `resume` and an old node reads a new client's omission as the empty list it always received. Both skews are readable, and bumping would refuse every in-flight client on a rolling deploy to buy nothing — the version guards incompatibility, not novelty.

Entry 11 also brings a stricter zone rule with it: `CET`, `EST5EDT`, `+01:00` and `''` are refused, and a resolved zone comes back canonically spelled, so one zone is one formatter-cache key. The supported locale set and fallback are `defineCatalogs({ locales, default })`; the fallback zone is `configureTime({ defaultZone })`. `TimeZoneSources` gains `cookie`, and the default order is `user, cookie, query, header` — explicit before inferred.

### Entries 19 and 28 — a required argument, because an optional one is one a call site can forget

```diff
- cacheKeyFor(name, input, tags)
+ cacheKeyFor(name, input, tags, readAuthority(ctx.actor, 'actor'))
```

`readAuthority(actor, scope)` is the only thing that produces the value, and `'actor'` keeps 1.2.0 behaviour for a per-caller read. The forgotten authority is a cross-tenant read, which is why it is positional and required rather than an option with a default. Entry **14** is the same argument on `idempotencyKeyFor(name, input, actor)`, where the forgotten one is a cross-actor replay.

Entry 28 puts one new line on every `job()` and every `backfill()`:

```diff
  export const notifySubscribers = job({
    input: t.object({ postId: t.uuid, orgId: t.uuid }),
    idempotencyKey: ({ postId }) => `notify:${postId}`,
+   tenant: ({ orgId }) => orgId,
    retry: { attempts: 5, backoff: 'exponential' },
    async run({ input, ctx }) { /* … */ },
  });
```

A definition with no `tenant` is `X_JOB_TENANT_REQUIRED` at declaration. `tenant: 'none'` is the other legal answer and means the **opposite thing on each side of the factory**: on a `job()` it declares the body touches no tenant-scoped table, because every scoped read then fails closed with `X_TENANCY_ACTOR_ORG_REQUIRED`; on a `backfill()` — which forwards `tenant` verbatim — it is how a sweep declares it spans every tenant, and `backfillPass` opens the bounded `crossTenant` scope for it, never the author.

In the same slice, on the read primitive, a bare boolean policy bypass gains a reason:

```diff
- sourceFor(target, input, { ctx, enforce: false })
+ sourceFor(target, input, { ctx, unenforced: 'explain returns no rows' })
```

The reason is required, a blank one is refused before the source is built, and one `query.policy.unenforced` audit line is written at `debug`.

### Entries 22, 23, 25 and 32 — types, and anything implementing an interface structurally

| # | Was | Now |
|---|---|---|
| 22 | `OutboxRelay.stop()` returned `void` | `Promise<void>`. It cleared the timer and returned *underneath* the pass in flight, so a role shutdown that awaited it resumed while a publish and its `markPublished` were still running — a torn write against a closing pool. Callers ignoring the return value keep compiling and keep the old race |
| 23 | `TierFailure.tier` was `TierName` | `TierLabel = TierName \| 'query-read'`, because `@ultimat3/query`'s read tier degrades through the same `bestEffort` wrapper and had nowhere to report as. A `switch` over it needs a `'query-read'` arm |
| 25 | `qidOf(name, input)` was `<name>:<fnv1a 32-bit>` | `<name>:<first 16 hex of SHA-256>`. A `qid` is a **sharing** key — a hit hands back the seated window, carrying the first subscriber's input and rows — and input is client-chosen, so 32 bits is a collision found offline in seconds and one client served out of another's window. A rolling deploy costs one bounded snapshot per subscription |
| 25 | `queue.drain(send)` marked each mutation `acked` when `send` resolved | a drained mutation stays `inflight` until the server settles it with `ack`/`fail` or `requeueInflight()` returns it. `DrainReport.remaining` is now what is still **sendable**; a UI rendering *unsynced* should read `pending()`, which is unchanged and still counts both |
| 25 | `SyncNode` had one teardown, `stop()` | it also declares `stopAccepting()`, called by the SIGTERM `accept` phase — additive for a `createSyncNode` caller, **breaking** for anything implementing the interface structurally. `SyncNode.websocket` no longer carries `publishToSelf` |
| 32 | `invariants: [ invariant(name, (c) => …) ]` | `invariants: (c) => [ invariant(name, …) ]` — see the diff below |

`SyncSocket.subscribeTopic` / `unsubscribeTopic` no longer call Bun's `ws.subscribe` / `ws.unsubscribe` either: every channel message is one filtered `send` per socket through `SocketRegistry.deliver`, because a native publish cannot be refused per socket, cannot report the frame it dropped and cannot mark a subscriber desynced.

Entry 32 is mechanical — move the `[` to after `(c) => `, drop each `(c) =>` inside `invariant()`, drop every `!`:

```diff
- invariants: [
-   invariant('post_title_not_blank', (c) => c.title!.trimmed().minLength(1)),
-   invariant('post_price_non_negative', (c) => c.price!.minor.atLeast(0)),
- ],
+ invariants: (c) => [
+   invariant('post_title_not_blank', c.title.trimmed().minLength(1)),
+   invariant('post_price_non_negative', c.price.minor.atLeast(0)),
+ ],
```

The defect it fixes is why every generated entity needed a `!`: `InvariantColumns` was an index-signature type, so under `noUncheckedIndexedAccess` every `c.title` was `ColumnExpr | undefined`. It is now a mapped type over the declared columns, so `c.title` is a `ColumnExpr` and `c.titel` is `TS2551: Property 'titel' does not exist … Did you mean 'title'?`. `unique()` and `satisfies()` take `keyof C & string`, so a typo in a column *list* is caught too. `indexes[].where` is unchanged — it was already a callback, and its `c` is now typed too.

## What semver covers

The covered and uncovered surface, and what each bump means, are on [Stability](Stability).

## Release policy

| Rule | Detail |
|---|---|
| Pins | between `@ultimat3/*` packages, exact (`"@ultimat3/core": "<version>"` in each `package.json`). An app declares `^<version>`, as `x new` writes (`packages/cli/src/templates/scaffold-repo.ts`), and `bun.lock` pins the exact build: `bun install --frozen-lockfile` never upgrades silently |
| Lockstep releases | one release bumps all 32 packages — 31 `@ultimat3/*` plus the unscoped `create-ultimate` — to the same version. One version, one commit, one tag. A mixed set is unsupported |
| Published with provenance | npm via OIDC trusted publishing. Every tarball from 3.0.0 onward carries an attestation — verified through 5.0.1; **2.0.0's do not**, that release went out by hand. Per version: `npm view @ultimat3/core@<version> dist.attestations` |
| Breaking changes land with the edit named | **no release has shipped a codemod**, so every `BREAKING —` entry names the manual edit itself; `x upgrade` walks the pins, the Bun floor and the gate, and points at the section |
| Dependency upgrades are framework work | Solid is pinned to **`1.9.14`, the stable line** — Solid 2 is still prerelease (`2.0.0-beta.N`, DOM renderer split into `@solidjs/web`) and every app inherits whatever core this repo pins. Bumping it is a framework release, never an app-level `bun update`. There is no ArkType or Drizzle pin to carry: `@ultimat3/schema` ships dependency-free builtin validators (ArkType is an optional provider you adapt yourself) and `@ultimat3/entity` ships its own `postgresDriver()` |
| Bun floor | `>=1.4.4` (`REQUIRED_BUN`, `As of 2026-11-02`), target 2.0. Below the floor → `X_BUN_VERSION`. It was `>=1.3.0` until 2026-08-27, while `x test` emitted `bun test --isolate` — a flag Bun added in 1.3.13 — so the declared floor named runtimes the CLI could not run on |
| Not shipped `As of 2026-08`, behind the interfaces that ship today | realtime tier 3 (`persist: true`, local-first), the plugin API and multi-region replication. The Redis **job** driver shipped (`@ultimat3/jobs/redis`) and the NATS stub is deleted, `As of 2026-11-02` |

Do not upgrade a transitive dependency of a `@ultimat3/*` package by hand. Open an issue instead — the pin is deliberate.

## `x upgrade`, one major per run

`As of 30.0.0`. Every hop gets its own gate, so a red one is that hop's. No codemod, no `openapi.json` step of its own (`x manifest` writes it): `x verify`'s findings carry what a section's rows do not.

```bash
x upgrade --dry-run --json                  # what this hop would do; writes nothing
x upgrade --json                            # one hop: pins, Bun floor, bun install, the gate
bunx @ultimat3/cli@latest upgrade --json    # an app below 30.0.0, whose own CLI has no such command
```

| # | Do | Why |
|---|---|---|
| 1 | commit or stash first | a dirty tree refuses (`X_UPGRADE_DIRTY_TREE`): git is the only state between runs |
| 2 | run it | exact pins in every workspace, `overrides` included, the Bun floor raised, `bun install`, then `x manifest`, `x doctor`, `x verify` from the CLI just installed |
| 3 | open `data.section.url` | that major's entries, in full. Only what the gate cannot see needs it |
| 4 | close each `data.verify.findings[]` by its `fix`, then `x verify --json` | `data.done` is verify's verdict, and the exit code follows it |
| 5 | review `git diff`, commit | it never commits |
| 6 | re-run until `data.next` is `null` | the pins say where the walk stands |

A repository with pins and no `app.config.ts` hops too: no `x verify` can run, so it runs the `typecheck` and `test` scripts it declares, and `data.proof` (`verify`, `scripts`, `none`) says what `done` rests on.

Refusals name their own fix: `X_UPGRADE_MIXED_PINS` (`x upgrade --to <the lowest pins' next major> --json`), `X_UPGRADE_HOP_TOO_WIDE`, `X_UPGRADE_PIN_UNREADABLE`, `X_UPGRADE_REGISTRY_UNREACHABLE`, `X_UPGRADE_VERSION_UNPUBLISHED`, `X_UPGRADE_INSTALL_FAILED`. `data.bun.manual[]` lists what only you can move: a digest-pinned image, an expression. `data.guards.differs[]` offers `x g guard <name> --force`, and your guard is never touched. A hop below 30.0.0 reports `X_BUDGET_UNMEASURED` until `x build --target static --json` has run. Field by field: [CLI reference](CLI-Reference-Tools#x-upgrade).

## Breaking-change classes and how each is detected

Nothing here relies on you reading a changelog carefully. Each class is a build error.

| Class | Detected by | Code | Fix |
|---|---|---|---|
| Action/query contract change | `x verify`'s `contract-diff` step, against the committed `x.manifest.json` | `X_MANIFEST_BREAKING` | `x verify --json` to read the finding, then bump the major version or restore the input/output shape |
| Breaking published surface | manifest contract diff, breaking subset | `X_MANIFEST_BREAKING` | bump the app's major version; old clients keep the old shape |
| Schema vs migrations | schema introspection vs migration history | `X_DB_DRIFT` | `x db gen "<message>"` then `x db migrate` |
| Stale generated facts | manifest freshness check | `X_MANIFEST_STALE` | `x manifest` |
| Import-tier change | `scripts/boundaries.ts` re-run over the new tier table | `X_BOUNDARY_VIOLATION` | move the import down a tier or invert the dependency |
| Budget ratchet | a release lowering a default budget | `X_BUDGET_EXCEEDED` | fix the regression, or set an explicit `budget` on the route |
| Config field rename/removal | config schema parse, and the compiler before it — an unknown key is an excess property on `Input<AppConfig>`, so it fails `typecheck` rather than reaching a runtime parse | `X_CONFIG_INVALID` | the cause names the field. No codemod has shipped yet, so this is a manual edit |
| Env schema change | typed env parse at boot | `X_ENV_MISSING` | add the key; fails in ~40ms, not as a later 500 |
| Renamed job step | duplicate/unknown step names in one `run` | `X_STEP_DUPLICATE` | renaming a step invalidates its stored result — treat as a new step |

Budgets ratchet **down** across releases. That is intentional: a framework release that makes bundles smaller should not leave your app's slack unclaimed.

## Version skew during a deploy

A client running build `A` requesting an asset from build `B` is the failure mode that actually breaks PWAs — not caching strategy.

| Mechanism | Behavior |
|---|---|
| Immutable build ID | content hash of the build, stamped into the HTML, every asset path, `x.manifest.json` and `sw.js`'s cache names — the worker half was emitted by no build until [#390](https://github.com/developerz-ai/ultimate/issues/390), `As of 2026-08`. Never a timestamp, never `latest` |
| Client sends its build ID | `X-Ultimate-Build` on RPC, query, and WS handshake — so the server answers "you are stale" instead of guessing |
| N-deploy asset retention | the last **3** builds' assets stay served — `retentionPlan(deploys, keep = 3)` in [`packages/pwa/src/version-skew.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/pwa/src/version-skew.ts). A count of deploys, with **no time component**: there is no 7-day half, and **no `pwa.retention` field** — `PwaConfig` was `{ enabled, offline, installPrompt, backgroundSync, push }` at 7.0.0 (`installPrompt` is deleted in 8.0.0). Pass `keep` at the call site to hold more |
| `AppUpdateAvailable` signal | a Solid signal flips when the server reports a newer build. Your app renders its own "Update available — reload". No forced navigation, no lost form state |
| Forced reload | **not a capability this framework has, `As of 2026-08`.** 9.0.0 deleted `updateSignal`, `updatePolicy`, `DEFAULT_GRACE_MS` and their types — they computed a grace, a `forced:` flag and a `deadlineAt`, and nothing performed the reload, nor could: `@ultimat3/http` (tier 2) and `@ultimat3/realtime` (tier 3) both sit below `pwa` (tier 4). Notification is complete — read `useConnection().updateAvailable`, or compare the worker's posted `to` with `detectSkew`, and render your own affordance. `x deploy --critical` was **removed in 4.0.0** for the same reason: echoed into the deploy plan, read by nothing |
| Skew is observable | the `/_x` live panel reports the build-ID distribution of connected clients. `x status --json` is **planned**, not shipped |
| The realtime **wire** is versioned separately | `PROTOCOL_VERSION` is a small integer in `@ultimat3/realtime`, `2` `As of 2026-08-24`. It is not the build id and it does not move per release: it moves only when a frame one side writes is a frame the other cannot read. A mismatch is `X_PROTOCOL_VERSION` on the frame — **clients and `sync` nodes are redeployed together across a bump**, because a cursor rides both the client's `subscribe` and the node's `snapshot`, so the skew breaks resume from either end ([Realtime](Realtime#wire-protocol-version)) |

Server behavior on a stale build ID:

| Request | Response |
|---|---|
| Asset within retention | serve it |
| Asset outside retention | `404` with `cache-control: no-store`, so no CDN keeps the miss. Declare the window: [`assets.retain`](Deployment#hashed-assets-across-a-deploy--assetsretain) |
| Action / query naming no build | executed; an input the new build cannot read is its ordinary validation error |
| Any request naming another build | `409` `X_BUILD_SKEW`, whether or not its input changed |
| WS handshake | accepted, then an `update-available` frame carrying the server's `buildId` → signal flips. The socket is **not** killed |

Full detail: [PWA and offline](PWA-And-Offline).

## Migrating jobs between drivers — **still nowhere to migrate to**

**Superseded `As of 2026-11-18`:** this section records the state before `redisJobDriver()` shipped (`@ultimat3/jobs/redis`, 2026-10) and before 31.0.0 replaced `setJobDriver` with `jobs:` in `apps/<app>/runtime.ts`. Current drivers: [Jobs and workflows](Jobs-And-Workflows). `x jobs drain` no longer exists; moving in-flight rows is the app's own migration.

**There is no `jobs.driver` field.** 5.0.0 deleted it, because it selected nothing: boot always built the Postgres driver, so `jobs: { driver: 'redis' }` gave you Postgres in silence; since 25.0.0 the key is refused by name (`X_CONFIG_INVALID`). Which driver runs is `setJobDriver(driver)` at boot, and only that.

**There is no driver migration to perform**, `As of 2026-10`. Postgres is the only durable driver — 25.0.0 deleted the NATS and Redis stubs, whose every method threw `X_NOT_IMPLEMENTED` — and `x jobs drain` is planned: it exits `X_NOT_IMPLEMENTED` before the queue boots, pointing at `x jobs list --json`. Its `--to` and `--dry-run` flags went with the drain body in 25.0.0 and are now `X_CLI_BAD_FLAG`. Before that a drain onto either stub leased the pending batch for five minutes, failed every enqueue and nacked it back; and the `memory` target, refused by name since 2026-09, acked every durable row off the source and lost the copy when the command exited — a target that dies with the command is not a migration.

The procedure for the day a second durable driver ships, with the drain itself **planned** — no invocation of it ships, so none is written here:

| Order | Step |
|---|---|
| 1 | deploy with the old driver still installed |
| 2 | drain the old queue onto the new driver — **planned** (`X_NOT_IMPLEMENTED` today) |
| 3 | change the `setJobDriver(…)` call at boot, `x verify`, deploy |
| 4 | confirm with `x jobs list --json` that the old queue is empty before removing its infra |

Job code never changes across a driver: `steps` is a driver member, so step persistence is identical on all of them. The outbox table stays the transactional record. At-least-once delivery is preserved; atomicity is not negotiable ([Jobs and workflows](Jobs-And-Workflows)).

## Migrating realtime tiers

| From → to | Change | Notes |
|---|---|---|
| tier 1 → tier 2 | `live: true` on the query | needs a `replicator` role and `orderBy` + `limit` on the `sql` |
| tier 2 → tier 3 | `persist: true` on the **entity** | shipped in 21.0.0, opt-in per entity. No new mutators, no new authz, no new server code ([Realtime](Realtime#tier-3-shipped-in-2100)) |
| `memory` → `nats` transport | set **`NATS_URL`** for every realtime role — the variable decides the bus. There is no `realtime.transport` or `realtime.urlEnv` key (removed in 31.0.0, entry 35); any other `Transport` is `transport` in `apps/<app>/runtime.ts` | roll `sync` and `replicator`; clients reconnect with server-directed backoff. From 22.0.0 to 30.x `realtime.transport` decided the bus and `'nats'` with its variable unset refused the boot (`X_CONFIG_INVALID`); on 21.x, as again from 31.0.0, the presence of `NATS_URL` decides it ([Realtime](Realtime), [Adapters](Adapters#transport)) |

## Where the facts live

| Source | Contents |
|---|---|
| [`CHANGELOG.md`](https://github.com/developerz-ai/ultimate/blob/main/CHANGELOG.md) | Keep a Changelog format, `Added` / `Changed` / `Removed`. A `BREAKING —` entry names its manual edit **inline**; there is no per-entry `Migration` block convention and never a codemod name — `grep -c '\*\*Migration' CHANGELOG.md` answers `9` `As of 2026-08-23`, against 111 breaking entries |
| [`docs/idea/14-roadmap.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/idea/14-roadmap.md) | the twelve milestones, 0–10 shipped. Milestone 11's two-platform deploy proof is the one item still open |
| [`docs/idea/15-risks.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/idea/15-risks.md) | what could still change shape — the sync engine is roughly 70% of total effort |
| [`docs/architecture/19-cutting-a-major.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/architecture/19-cutting-a-major.md) | how this page is maintained: one section per major, written when the first breaking change lands. Maintainer-facing — read it if you are opening a PR against the framework, not if you are upgrading an app |
| `x.manifest.json` | generated, per build. Diff two manifests to see exactly what a release changed in your app |

Read the changelog **backwards from your current pin to the target**, and read the `BREAKING —` entries only — the rest is regenerated for you.

## When an upgrade fails

```
git revert <the upgrade commit>      # or redeploy the previous image tag
x verify --json > verify.json
```

| Situation | Do |
|---|---|
| Prod is already rolling | redeploy the previous image tag. Assets from the previous build are inside the retention window, so sessions survive |
| An entry's named edit did not compile | keep the diff. It is the most useful part of the bug report, and it is the entry that is wrong |
| `x verify` fails on one check | read that step's findings from `x verify --json`, then reproduce it with the command its `fix` names |
| Cause is unclear | `x errors explain <CODE> --json` |

File an issue with `verify.json` attached, your previous and target versions, and the entry you were following. The JSON is the report — do not paraphrase the terminal.

Symptom-first fixes: [Troubleshooting](Troubleshooting). Code index: [Error codes](Error-Codes).

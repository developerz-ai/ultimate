# Changelog

All notable changes to Ultimate. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Framework packages version in **lockstep** — a release bumps every package to the same version, in one commit, under one tag. Declare `@ultimat3/*` at the exact `<version>`, as `x new` and `x upgrade` write and `x doctor` holds an app to (`X_FRAMEWORK_PIN_RANGE`); keep every one on the same version, since a mixed-version install is a combination nobody tested. See [PUBLISHING.md](PUBLISHING.md).

Semver applies from 1.0.0. A breaking change to a documented API needs a major — [Upgrading](https://github.com/developerz-ai/ultimate/wiki/Upgrading) says what "documented API" covers. From 23.0.0 on, each `BREAKING —` line names its migration as `(#N)` straight after the dash — row N of that major's `Entry by entry` table in Upgrading — and `bun run changelog-check` refuses a line without one (`X_DOC_MIGRATION_UNPAIRED`).

**Majors 1 through 30 were the pre-stability line**: shipped from 2026-08 under semver, often weeks apart, each with its edit in [Upgrading](https://github.com/developerz-ai/ultimate/wiki/Upgrading). v31 is the stable line: from it, at most one major every 90 days (`X_RELEASE_MAJOR_WINDOW`), breaking changes wait on `next` (`X_BREAKING_ON_MAIN`), and the previous major gets security fixes for six months — [Stability](https://github.com/developerz-ai/ultimate/wiki/Stability).

## [Unreleased]

Pending notes are the files in `.changes/`, one per change.

> **Owner release exception:** Ship Ultimate 32.0.0 for Solid 2 (2026-12-08).

### Highlights

- Solid 2 powers framework islands, generated apps, and the UI and admin packages.
- `x upgrade` updates Solid dependencies, imports and runtime registration in existing apps.
- `x verify` requires every step to run or have a documented reason to skip it.
- Live cursors without a valid signature restart from a fresh snapshot.
- Entity reads and writes use explicit pagination and filtered chains.

### Changed

- **BREAKING — (#1) `@ultimat3/db`: `recountSql` and `recountDriftSql` are no longer exported.** `x db recount` and the counter migration use them inside the package.
- **BREAKING — (#2) `@ultimat3/seo`: `BuildSitemapOptions.now` is removed.** `clock` is the one clock seam.
- **BREAKING — (#3) `@ultimat3/entity`: a bare `.all()` refuses `X_ENTITY_ALL_TRUNCATED` when another page exists and the chain set no `.limit(n)`, and the `repo-unbounded` guard gates in every app.** A page that fills exactly, with no row past it, still answers. The refusal names the call site when the stack supplies one, in every environment; `ALL_TRUNCATED` is no longer exported. `x upgrade` lifts an older app's `"repo-unbounded": "warning"` row or report-only copy (codemod `repo-unbounded-error`).
- **BREAKING — (#4) `@ultimat3/entity`: a foreign-key index another index already leads with is no longer emitted, and `x db gen --drop-redundant` is gone.** A plain `x db gen` writes its `drop index concurrently`; `x doctor` lists the pending ones.
- **BREAKING — (#5) `@ultimat3/entity`: the table handle's `updateWhere` / `deleteWhere` are removed.** `.where(filter).updateAll(patch)` / `.where(filter).deleteAll()` are the one filtered write (codemod `filtered-write-chain` reports every call site with its chain form and edits nothing; the typecheck's TS2339 names any it misses); a chain predicate valued `undefined` is `X_WRITE_UNFILTERED`, never dropped. The `Table` type loses both members.
- **BREAKING — (#6) `@ultimat3/auth`: the pre-31.2 `__Host-x_oauth_<provider>` handshake cookie is no longer read.** Only `__Host-x_sso_<provider>` finishes a login, and the pre-31.2 seal format is gone with it.
- **BREAKING — (#7) `@ultimat3/action`, `@ultimat3/query`: an input key the schema does not declare is refused as `X_INPUT_INVALID` (#1281).** One issue per key, naming the nearest declared key; a read's fix line names the rename. `X_INPUT_UNKNOWN_KEY` is retired, thrown by nothing. `UnknownKey` (`@ultimat3/schema`) gains `present`, the declared keys the same object already carries, and `unknownKeys(node, value, limit?)` takes a limit.
- **BREAKING — (#8) `@ultimat3/query`: a live query ordered by a text column not declared `text().collate('C')` is refused at subscribe.** `X_LIVE_ORDER_COLLATION`, in every environment, where development and test logged it.
- **BREAKING — (#9) `@ultimat3/jobs`: a `step.run` output past 256 KiB with no `stepOutputMax` fails `X_STEP_OUTPUT_TOO_LARGE`.** Terminal, nothing stored, where it was stored with a warning.
- **BREAKING — (#10) `@ultimat3/jobs`: `onSettled` is told at least once for every completion, a returned value included.** The result is stored as JSON in the new `x_jobs.settle_result` column (added by the boot's DDL), so a re-drive hands `result` in its JSON form. The hook's type says so: `JobCompleted` is `JobCompletedLive` (`result: R`) | `JobCompletedRedriven` (`redriven: true`, `result: StepOutput<R> | undefined`) — narrow on `redriven` before reading `result` as `R`, and make every hook idempotent.
- **BREAKING — (#11) `@ultimat3/realtime`: a live cursor without a matching `sig` cold-starts (#1280).** An absent sig is no longer resumed as a counted delta. New `ResumeReason` `'signature-mismatch'`; `onCursorRefused` events carry `reason` and `sig: 'absent' | 'mismatched'`. `onUnsignedCursor` and `LiveQueryRegistry.unsignedCursors` are removed. Types: `CursorDistrusted` gains `reason` and `sig`; `CursorTrustOptions` and `LiveQueryRegistryOptions` lose `onUnsignedCursor`.
- **BREAKING — (#12) `@ultimat3/realtime`: a device `hello` with no `v` is closed with `X_DEVICE_WIRE_VERSION`.** It was read as wire version 1; `DeviceWireVersionError` takes `node: number | null`.
- **BREAKING — (#13) `@ultimat3/realtime`: the `tenantColumn` option of the replicator and of `recordPublisher()` is removed.** Ignored since 31.38.1: the tenant of a change is the column its entity declares. Types: `LiveReplicatorOptions` and `RecordPublisherOptions` lose `tenantColumn`.
- **BREAKING — (#14) `@ultimat3/realtime/server`: `orgIdOf`, `parseLsn`, `normalizePatch`, `patchFromChange`, `kvStream`, `kvSubject`, `decodeValue`, `changeSubject` and `actorIdOf` are no longer exported.** `orgIdOf` is deleted outright — a window's org is its `tenant`, a change's its entity's tenant column; the other eight only leave the server barrel and stay internal to the package.
- **BREAKING — (#15) `@ultimat3/pwa`: `ServiceWorkerConfig.shellUrl` / `shellRevision` / `shellBytes` (and `PrecacheInput`'s) and `PwaRoute.dataUrl` are removed.** No build path ever set them; `PrecacheEntry.reason` is `'route' | 'asset' | 'fallback'`.
- **BREAKING — (#16) `@ultimat3/mcp`: a `jobTool` declaring `jobInput` with no `resultInput` is refused at declaration.** `X_MCP_JOB_TOOL_INVALID`: the `result` query is read with the job's input, which `jobInput` enriched, so it would now be `X_INPUT_INVALID` on every status read.
- **BREAKING — (#17) `@ultimat3/testing`: the e2e accessibility audit also names `listbox`, `option`, `menuitemcheckbox`, `menuitemradio` and `treeitem`, and flags a focusable node the browser gives no role (`focusable-no-role`).** There is no warn mode.
- **BREAKING — (#18) `@ultimat3/admin/dev`: `cachePanel`, `dbPanel`, `jobsPanel`, `livePanel`, `mailPanel`, `manifestPanel`, `policyPanel`, `routesPanel` and `timelinePanel` are no longer exported.** `DEV_PANELS` and `devDashboard` are the one way to a panel.
- **BREAKING — (#19) `@ultimat3/cli`: `x verify` is strict by default.** A step that ran no check is `X_VERIFY_STRICT_UNRUN` unless `x.verify.json`'s `skip` gives its why, with or without a floor; `"strict": false` is the one written opt-out, and it warns on every run.
- **BREAKING — (#20) `@ultimat3/cli`: `plannedSubcommand` is no longer exported.** No command called it; a subcommand a command lacks is `X_CLI_UNKNOWN_COMMAND`.
- **BREAKING — (#21) `@ultimat3/cli`: `X_BOUNDARY_DEV_IMPORT` is red on the `boundaries` step.** A module the boot scan imports may not reach `@ultimat3/cli`, `@ultimat3/testing` or `bun:test`; it was a warning.
- **BREAKING — (#22) `@ultimat3/cli`: the single-page error-reference checks are no longer exported.** `documentedCodes`, `liveCodes`, `checkErrorCodeRegistry`, `checkErrorCodeDocs`, `declaredUnthrown`, `checkErrorCodesThrown` go; the `…In(pages)` names are the one way.
- **BREAKING — (#23) `@ultimat3/cli`: the `motion-adapter`, `raw-frame-loop` and `effect-without-fallback` guards gate in every app.** Report-only in an existing app since 31.53.0; `x upgrade` (codemod `motion-guards-error`) drops their warning rows and unedited vendored copies; an edited companion test keeps both files, severity lifted, and is reported.
- **BREAKING — (#24) `@ultimat3/cli`: an app with no `.claude/kit.json` is `X_KIT_DRIFT`.** It was a warning; `x upgrade` installs the kit in the same hop.
- **BREAKING — (#25) `@ultimat3/core`: `ERROR_DOCS_URL` is removed, and only framework codes get a default docs link.** `errorDocsUrl(code)` (from `@ultimat3/schema`, re-exported by core), the docs site's page, is the default for a code an `@ultimat3` package registered with `registerErrorCodes(codes, { owner: 'framework' })`, and for `SchemaError`'s own codes. An app's code (`defineError`) or an unregistered one gets no default link and carries `docs` only when its declaration or throw site sets one; `RemoteActionError` keeps an absolute `http(s)` link the server sent. A string that is not an `X_SCREAMING_SNAKE` code never becomes a URL path: `errorDocsUrl` answers the `/error-codes/` index. So `UltimateError.docs`, `ErrorCodeDescriptor.docs`, `ErrorReport.docs`, `ProblemDocument.docs`, `SchemaError.docs` and `x errors explain`'s `docs` are `string | undefined`. Types: `CORE_ERROR_CODES` holds `ErrorCodeDeclaration`s (no `docs`), not descriptors; `UltimateErrorJSON`, `SchemaErrorJSON`, `ErrorFacts` and `ErrorExplanation` type `docs` as optional, and so does `@ultimat3/ui`'s `errorParts` answer, whose `ErrorState` shows no link without one.
- **BREAKING — (#26) `@ultimat3/testing`: `paced` and `TEST_PACE_ENV` are no longer re-exported.** Import them from `@ultimat3/core/test-pace`, the only path (deprecated on the testing path since 31.54.0).
- **BREAKING — (#27) solid-js 2 is the peer: `solid-js` and `@solidjs/web` 2.0.5.** `@ultimat3/ui`, `admin`, `effects` and `testing` peer on `^2.0.5` of both, `x new` pins both exact, islands compile with `@solidjs/babel-plugin` 2.0.4 (Solid 2's own compiler; it replaces `babel-preset-solid`) into `@solidjs/web` imports, and `jsxImportSource` is `@solidjs/web`. An app's own `.tsx` follows Solid's 2.0 migration (`solid-js/web` → `@solidjs/web`, `JSX` from `@solidjs/web`, `onMount` → `onSettled`, two-function `createEffect`, `Suspense` → `Loading`, `ErrorBoundary` → `Errored`). `setSolidRuntime` takes ten functions — `getOwner` and `runWithOwner` join the seven, because Solid 2 disposes a root with the computation it was made in and a keyed row is built under the component's owner instead, and `untrack`, because Solid 2's development build warns on every read made outside tracking (`STRICT_READ_UNTRACKED`) unless it is marked, which `SearchableSelect`'s seed and `VirtualList`'s scroll settle now are — and `SolidRuntime` is typed in Solid 2's own signatures (two-function `createEffect`, the context is its provider). `mountIsland`'s `fire`, `resize` and `scroll` drain the microtasks Solid 2 lands a write on; `flush()` drains any other. Types: `MountedIsland` gains the required `flush()`, and `@ultimat3/ui`'s `Accessor` is Solid 2's own type, re-exported, where it was a restated `() => T`. `mountIsland` and `x dev` build islands on Solid's development build (`buildIslands({ development: true })`), whose checks throw on a signal written in a component body or an `onCleanup` in a ref callback — `x build` stays production — and the island cache key carries the compiler's name and version (`islandCompiler()`), so a compiler swap rebuilds. `Popover` and `Menu` close on an outside press through one rule that never counts the event dispatching as they open, nor a press whose composed path crosses them — Solid 2 runs an effect between a real click's listeners.
- `x verify` sizes its parallel work against the shared memory budget and cgroup limit, reducing contention when builds and tests run together.

### Fixed

- The development database panel handles long quoted SQL input without regex backtracking stalls.

## Releases

| Version | Date | Summary |
|---|---|---|
| [31.63.2](docs/changelog/31.63.2.md) | 2026-12-03 | A native MCP client that registers `http://localhost/callback` signs in on whatever port it binds: the authorization server matches an `http://localhost` `redirect_uri` on any port, as it does for `127.0.0.1` and `[::1]`. |
| [31.63.1](docs/changelog/31.63.1.md) | 2026-12-03 | A native client that binds an ephemeral port signs in: the authorization server matches an `http://127.0.0.1` or `http://[::1]` `redirect_uri` on any port (RFC 8252 §7.3). |
| [31.63.0](docs/changelog/31.63.0.md) | 2026-12-02 | **A push device belongs to the sign-in that made it:** `pushSubscribe()` records the session of a cookie sign-in (an actor with no session stores none), and signing out, revoking a session or disabling the account removes that session's devices through `@ultimat3/auth`'s new `onSessionEvent`; a rotation moves them. |
| [31.62.0](docs/changelog/31.62.0.md) | 2026-12-02 | **A split surface can answer an unlocated call with the app's own refusal:** `split.miss` on a `'meta-split'` surface is asked when `{ resource, action }` locates nothing the caller can see; returning keeps the hidden not-found, a thrown coded error becomes the answer. |
| [31.61.1](docs/changelog/31.61.1.md) | 2026-12-02 | **Validators are per request:** a declared read's ETag now hashes the request target as well as the actor and the body, so a validator for one input never revalidates another. |
| [31.61.0](docs/changelog/31.61.0.md) | 2026-12-02 | **Server code hears channel events:** `subscribeChannelEvents` and `nextChannelEvent` in `@ultimat3/realtime/server` read a channel on the bus the boot installed, from any process, at most once. |
| [31.60.0](docs/changelog/31.60.0.md) | 2026-12-01 | **An app's own statement can carry the session:** `verifySessionWithUser` takes the app's read, so the session, its user and the app's own rows (the memberships an actor is built from) arrive in one statement; `SESSION_WITH_USER_COLUMNS` and `sessionWithUserOf` are the select list and mapper the builtin adapter uses. |
| [31.59.0](docs/changelog/31.59.0.md) | 2026-12-01 | **A row-secure transaction joins again:** since 31.58.0, a statement sent inside an open transaction through a client held from before it (an auth adapter's, say) queued behind that transaction on the embedded database until the request timed out; it joins the transaction again, as in 31.57.0. |
| [31.58.0](docs/changelog/31.58.0.md) | 2026-12-01 | **Row security sends fewer statements:** a plain `select` the typed repository generated, sent outside a transaction, whose every table the client can prove has row security off (no CTE, no app function) goes alone (1 statement, was 4); a read that may reach a protected table, and every raw `sql` read, is framed in 3 (was 4); and a root transaction sends its settings with its `BEGIN`, as one statement. The skip assumes row security and the tenant settings' defaults change only through `x db migrate`: row security enabled by hand, or `x.tenant` / `x.cross` preset by hand on a role or database, needs a restart of the serving roles. |
| [31.57.0](docs/changelog/31.57.0.md) | 2026-12-01 | **Fewer statements per write:** a filtered write of an entity with an app-only rule judges that rule only when its patch sets a column the rule reads, so such a write by primary key that sets none is one statement (a non-keyed `updateWhereReturning` still counts its rows); and `holdKey` / `holdKeys` take a transaction-scoped lock in the caller's transaction with no savepoint. |
| [31.56.0](docs/changelog/31.56.0.md) | 2026-11-30 | **A shared frame declares its island once:** `island({ src: '~/apps/web/shared/…' })` resolves from the app root on every route, and the frame's islands build together; an over-budget page whose islands were built apart now names `islands: { sharedChunks: true }` in its fix. |
| [31.55.0](docs/changelog/31.55.0.md) | 2026-11-29 | **Scraping holds its browser under load:** `localBrowser` and `remoteBrowser` no longer ride Bun's WebSocket client, which misread intact frames and dropped live browsers — `remoteBrowser` uses the package's own validated socket, `localBrowser` a pipe (raw `cdpConnect` still uses Bun's `WebSocket`). |
| [31.54.0](docs/changelog/31.54.0.md) | 2026-11-29 | **Tests at the machine's pace, in every tier:** `@ultimat3/core/test-pace` gives any package's tests the pace `x verify` measures, and the slow suites now declare paced deadlines instead of fixed ones. |
| [31.53.1](docs/changelog/31.53.1.md) | 2026-11-29 | **Safer agent kit:** the kit's `audit` agent never runs a reviewed branch's tests outside a sandbox that shares nothing with the host, and the `feature` skill merges only on every required check and review passed on the verified head. |
| [31.53.0](docs/changelog/31.53.0.md) | 2026-11-28 | **Motion, ours:** `@ultimat3/ui/motion` is one WAAPI engine on the token scale — springs as CSS `linear()`, `Presence`, `layout()` (FLIP), `stagger`, `inView`, `frameLoop` — with a page-wide `MotionToggle` pause and no runtime dependency. |
| [31.52.0](docs/changelog/31.52.0.md) | 2026-11-28 | **Signed live cursors and a versioned device wire:** a resumed live query trusts only a cursor the node signed, and device agents speak `DEVICE_WIRE_VERSION` 1, with published fixtures for non-JS clients. |
| [31.51.0](docs/changelog/31.51.0.md) | 2026-11-25 | **Sign-in by mailed link:** an app can sign a user in from a link issued under a purpose it declared for that. |
| [31.50.0](docs/changelog/31.50.0.md) | 2026-11-24 | **Tenant-aware bearer mounts and meters:** one token can act across tenants, `drawMeter` counts work measured after the fact, and a keyed draw judges every key by its counter's own period. |
| [31.49.0](docs/changelog/31.49.0.md) | 2026-11-20 | **Processes per container:** a production container can run several processes on one port, so `web`, `sync` and `worker` roles use the cores they are given. Set by `ULTIMATE_PROCESSES`; an upgrade changes nothing until a container declares a CPU budget. |
| [31.48.0](docs/changelog/31.48.0.md) | 2026-11-19 | **Many agents, one machine:** heavy commands reserve their measured memory in one machine-wide ledger and share a local core cap, so parallel agents queue instead of swamping the box. `x heavy status` shows who runs and who waits. |
| [31.47.1](docs/changelog/31.47.1.md) | 2026-11-18 | **`x upgrade` leaves an old app green:** an app with pages but no `site/page.tsx` gets a working e2e suite or a stated skip, `test-ports` moves both files or neither, old scaffold guard copies are recognised, and re-running at the target version changes nothing. |
| [31.47.0](docs/changelog/31.47.0.md) | 2026-11-18 | **The finish sweep (plan 101):** a replayed offline write is bound to the principal that queued it, the gate's `exercise` step gives the same verdict for the same code, scaffolded apps run their full CI weekly and open one issue on a scheduled failure, and every known gap, stub and exemption now carries a decision or is gone. |
| [31.46.0](docs/changelog/31.46.0.md) | 2026-11-18 | **One redirect path for a browser's form (D10):** the sign-in and invite actions `x g sign-in` and `x g invite` write answer a native form post through `native:` alone, and the hand-written `landAt()` helper is gone. The generated tests now post a real form through the HTTP pipeline. A fresh saas app gates green with no `X_NATIVE_FORM_UNANSWERED`. |
| [31.45.0](docs/changelog/31.45.0.md) | 2026-11-18 | **Faster, steadier CI, and what the adopter rollout taught:** |
| [31.44.0](docs/changelog/31.44.0.md) | 2026-11-17 | **Audit rounds 5 and 6 (plan 101b, slice 20), security first:** |
| [31.43.0](docs/changelog/31.43.0.md) | 2026-11-17 | **Audit round 4 (plan 101b, slice 20):** OAuth client-metadata fetches are metered for every caller; presence leave frames fit the client's frame limit; the `assets.retain` sweep no longer deletes a file another pod's publish reused; `x upgrade` survives a reused pid; scaffold CI pins every action by SHA; one env declaration form, `envSchema`. Each fix has a test that failed first. |
| [31.42.1](docs/changelog/31.42.1.md) | 2026-11-17 | **An s3 disk on R2 (or any endpoint) works in its default addressing:** the Bun client reached the account root instead of the bucket, so reads, lists and `assets.retain` failed unless `S3_FORCE_PATH_STYLE=1` was set. |
| [31.42.0](docs/changelog/31.42.0.md) | 2026-11-17 | **The gate's `live` step holds a strict floor to its word:** a `live` test that skipped with the database in reach is red, and a runner with no database stays a warning. The signal travels through `--json` to `x verify merge`. |
| [31.41.0](docs/changelog/31.41.0.md) | 2026-11-17 | **Audit round 3 (plan 101b, slice 20), its P2s:** `x dev`'s rebuild, the schema wait under an early SIGTERM, the test-services stack for older apps, and the docs the auditors falsified, plus three regressions an adopter's upgrade surfaced. Each fix has a test that failed first. |
| [31.40.1](docs/changelog/31.40.1.md) | 2026-11-17 | **Audit round 3 (plan 101b, slice 20), its security half:** the realtime channel tenant leak (P0) and two P1s, each with a test that failed first. The round's P2s follow in the next release. |
| [31.40.0](docs/changelog/31.40.0.md) | 2026-11-17 | **Audit round 2 (plan 101b, slice 20):** six read-only auditors (bugs in the unread tiers, concurrency, security on injection and secrets, a DX pass, an architecture review). Every confirmed finding is fixed, each with a test that failed first. Counts: P0 0 · P1 6 · P2 22 fixed (the DX pass by real use: 2 P1, 10 P2), plus 2 P2 parked for the next major or deferred to round 3. |
| [31.39.0](docs/changelog/31.39.0.md) | 2026-11-17 | **Audit round 1 (plan 101b, slice 20):** four read-only auditors, production evidence and the open issues. Every confirmed finding is fixed, each with a test that failed first. The security fix ships separately in 31.38.1. |
| [31.38.1](docs/changelog/31.38.1.md) | 2026-11-16 | **Security: live queries no longer cross tenants on a tenant column not named `orgId`.** Upgrade; no code change needed. |
| [31.38.0](docs/changelog/31.38.0.md) | 2026-11-16 | **Eight app shapes, each gated twice in CI.** `x new <name> --shape saas \| agent \| realtime \| content \| offline` join `api`, `dashboard` and `blog`: |
| [31.37.0](docs/changelog/31.37.0.md) | 2026-11-16 | **CI is faster where it was slowest.** Shards are dealt on measured per-file time, with 4 unit shards and 3 live shards: the slowest unit part went from 415 s to 315 s on CI. |
| [31.36.0](docs/changelog/31.36.0.md) | 2026-11-16 | **A fix line opens with what to paste or run.** 917 `fix:` lines across every package and the repository scripts opened with a sentence; 862 now open with a command, a code shape (`policy: '<resource>:<verb>'`, `assertCurrency('USD')`, `` sql`…` ``) or an `edit <file>:<line> — …`, with the old instruction after it as a comment. The 55 that remain carry a reason per package in `scripts/lib/fix-prose-pins.ts`: a remedy that is judgement, or one at a call site the thrower cannot see. |
| [31.35.0](docs/changelog/31.35.0.md) | 2026-11-16 | **The error reference is an index plus one page per owner**, as the changelog is. `wiki/Error-Codes.md` was one 627 KB page of 1,358 rows. It is now: |
| [31.34.0](docs/changelog/31.34.0.md) | 2026-11-16 | **A test states its own verdict with `expect`, never a bare `Error`** (plan 101b slice 12 M6, third PR). 80 sites where a test threw a bare `Error` to fail itself now use `expect.unreachable` or a direct assertion: `realtime`, `http`, `query`, `db`, `entity`, `seo`, `cli`, `jobs`, `testing`, `admin`, `ai`, `auth`, `render` and `ui`. Several were silently weak, a throw the subject or the test's own handler swallowed, and are stronger now: `auth`'s JWKS "never asked for a key", `ai`'s SSE frame count. Every remaining pinned site is an INPUT, a stub that throws at the subject, and its row says what it simulates. |
| [31.33.0](docs/changelog/31.33.0.md) | 2026-11-16 | **Every shipped source file opens with its 1–4 line responsibility header, and every `node:` import says why Bun cannot do the job** (plan 101b slice 12 M6, second PR). The `source-headers` pin table is empty: 316 rows fell. `node-imports` fell from 173 explained-or-not sites to 0. Where Bun has the same API, the import is gone instead: `Bun.CryptoHasher` in `@ultimat3/entity`'s seed ids (pinned by a known-answer test against an independent uuid5), `Bun.file().exists()` in four `x verify` readers, and `Bun.Glob` and `Bun.pathToFileURL` in tests. |
| [31.32.0](docs/changelog/31.32.0.md) | 2026-11-16 | **The security and robustness ratchets are burned down** (plan 101b slice 12 M6). Every site eight guards pinned across `cli`, `scripts` and every package was repaired, or keeps one row with a permanent written reason. Done by the guards' own repair, never a dodge: |
| [31.31.0](docs/changelog/31.31.0.md) | 2026-11-16 | **The `next` lane runs itself up to the merge.** `next-sync.yml` merges `main` into `next` weekly. `scripts/release-due.ts` reports `data.nextLane`: once the major window is open and `next` is green and ahead, it proposes the `chore: release X.0.0` PR, which a person merges. `scripts/next-breaks.ts` renders the tracking issue of every parked break, cited at the line that parked it. |
| [31.30.0](docs/changelog/31.30.0.md) | 2026-11-16 | **Test determinism.** One helper per flake class in `@ultimat3/testing` and one guard per unsafe form, each pin table empty: |
| [31.29.0](docs/changelog/31.29.0.md) | 2026-11-15 | A deploy no longer crash-loops when roles start before migrate: a serving role whose framework schema or app migrations are behind its build **waits** (jittered backoff, one log line, `/healthz` 200 and `/readyz` 503 on its own port), serves once the migrate step lands, and exits with `X_FRAMEWORK_SCHEMA_UNAPPLIED` / `X_APP_MIGRATIONS_UNAPPLIED` after `ULTIMATE_SCHEMA_WAIT_MS` (default 5 minutes; `0` refuses at once). |
| [31.28.0](docs/changelog/31.28.0.md) | 2026-11-15 | `x upgrade` carries an app's scaffold files forward with **codemods**: every scaffold-owned change between your version and the target is applied, and a file you edited is listed with its diff and never overwritten. Apps scaffolded at 31.4, 31.15, 31.20 and 31.22 reach 31.28.0 with no hand edit (`scripts/upgrade-fixtures.ts`, run in CI). |
| [31.27.0](docs/changelog/31.27.0.md) | 2026-11-15 | `x verify` cannot pass on a skipped step: every step that ran no check is listed as `skipped: <reason>` (`data.skipReasons`), and `x.verify.json` gains `strict` — with `strict: true` every step must run a check or carry a written `skip` why (`X_VERIFY_STRICT_UNRUN`); without it, a warning names the steps an app never runs. New scaffolds are strict and run `live` against real Postgres and `e2e` in a real browser. |
| [31.26.0](docs/changelog/31.26.0.md) | 2026-11-15 | `llm()` and `agent()` take `fallbackModels`: an ordered list tried on a declared failure class (rate limited, overloaded, timeout, unavailable), every attempt billed at its own model's price and traced under one span; and a typed `providerOptions` bag, validated per wire before any request. |
| [31.25.0](docs/changelog/31.25.0.md) | 2026-11-15 | `limiter(name, { rate, concurrency })` is a named fleet budget every job naming it spends (`job({ limiter })`); a run over it is deferred, never dead-lettered. |
| [31.24.0](docs/changelog/31.24.0.md) | 2026-11-15 | A policy `scope` takes `or`, `and` and `via` (a hop into another entity, `col in (select …)`), compiled to one statement and tenant-scoped inside every hop — `andWhereNode()` on the chain; a custom driver declares `predicate:or` / `predicate:via` or is refused. |
| [31.23.0](docs/changelog/31.23.0.md) | 2026-11-14 | A retried job attempt no longer pages: it counts on `jobs_retried_total{job,code}`, and only a dead letter reaches the error tracker, once, as `error`. A job opts its retries back in with `retry: { report: 'every-attempt' }`. |
| [31.22.3](docs/changelog/31.22.3.md) | 2026-11-14 | The Redis cache bus never unsubscribes a channel its connection already holds, so a peer's invalidation sent while a node boots is no longer lost (#1132). |
| [31.22.2](docs/changelog/31.22.2.md) | 2026-11-14 | `x dev` holds a stale module pin until the process restarts, so a second save tick never reports "reloaded" over a read still serving the old service, and `/_x` keeps `X_DEV_RESTART_REQUIRED` until the restart. |
| [31.22.1](docs/changelog/31.22.1.md) | 2026-11-14 | `postgresAuditSink({ groupCommit: true })` sends each batch outside any caller's transaction, so one request's rollback no longer loses other requests' audit rows. |
| [31.22.0](docs/changelog/31.22.0.md) | 2026-11-13 | Agent tooling: the format hook `x new` writes now runs (it read a variable Claude Code never sets); the dev MCP server gains `docs.search`, `db.explain`, `requests.statements` and `verify.narrow`; `x docs` answers task phrasing. |
| [31.21.0](docs/changelog/31.21.0.md) | 2026-11-13 | `x verify`'s `drift` step warns `X_DB_INDEX_UNDECLARED` for an index in the schema dump that neither the newest migration snapshot nor any entity declares — the shape that hid seven duplicate indexes in production. A warning in 31.x. |
| [31.20.0](docs/changelog/31.20.0.md) | 2026-11-13 | Security: a revoked, expired or forged session no longer keeps its live-query socket streaming after sign-out, and a stale session cookie no longer answers 401 on every route. Existing apps are protected by upgrading; the `x new` and `x g sign-in --oidc` templates return `null` for a session refusal. |
| [31.19.0](docs/changelog/31.19.0.md) | 2026-11-13 | A release commit no longer cold-installs on every CI job: the bun cache is keyed on the packages `bun.lock` resolves, not the whole file. |
| [31.18.1](docs/changelog/31.18.1.md) | 2026-11-13 | `x exercise` on a large app is about a quarter faster (494 s → 380 s on a 487-primitive app): the seed solver no longer re-tries every parent earlier tenants took, crash-proof id renaming is one pass, and the frozen clock no longer throws per bound string. Findings, verdicts and seed graphs are unchanged. |
| [31.18.0](docs/changelog/31.18.0.md) | 2026-11-13 | The admin search ignores case and reads four resources at a time; a declared row scope stays case-sensitive, because it is authorization. |
| [31.17.0](docs/changelog/31.17.0.md) | 2026-11-13 | New commands: `x token` (API keys), `x config show` (redacted), `x logs tail`, `x cache graph\|bust\|clear`, and `x explain <query>` (plans what a query actually sends, never against production). |
| [31.16.0](docs/changelog/31.16.0.md) | 2026-11-13 | `x exercise` is fairer and stricter: a refused test-seed table is one finding instead of every check going unproven, one call is held to 100 statements (loops declared with `expectedQueryLoop` excluded), and a data-dependent branch no longer reads as an N+1. `x.verify.json` `exercise.unprovenMax` / `statementsMax` floors are red when declared, warnings otherwise. |
| [31.15.0](docs/changelog/31.15.0.md) | 2026-11-12 | An island whose render throws keeps its server HTML instead of going blank (`mountOver`, used by `x g island`, `x new` and the resource form; the `island-mount-clears` guard finds older islands). |
| [31.14.0](docs/changelog/31.14.0.md) | 2026-11-12 | A deploy no longer reloads every live query: a replicator that stops cleanly hands over to its successor (change envelope v2), so sync nodes keep their windows; a crash still re-reads, once. Roll sync nodes before the replicator to get it on the first roll. |
| [31.13.1](docs/changelog/31.13.1.md) | 2026-11-12 | Security: the framework's lockfile resolves `source-map-js` 1.2.2 (GHSA-68fv-2mgg-jv7q). Not reachable through `@ultimat3/render` — `sass` declares it but never loads it — so an app needs only `bun update source-map-js` to clear `bun audit`. |
| [31.13.0](docs/changelog/31.13.0.md) | 2026-11-12 | An idle job queue costs a quarter of what it did: a worker on two queues, the outbox relay and the scheduler leader send 543 statements an hour, down from 2,418 — workers rest until the next due row instead of claiming every 5 s, counters are batched, and lease renewals are HOT updates. |
| [31.12.0](docs/changelog/31.12.0.md) | 2026-11-12 | A page no longer stays unstyled after one stylesheet fails during soft navigation: the router does a full load instead of swapping in a page whose CSS did not load, and keeps the previous sheets. |
| [31.11.0](docs/changelog/31.11.0.md) | 2026-11-12 | Security: a `native:` form answer and `uploadFlow` are host- and row-guarded — a refused form never redirects off this host, and an upload's policy judges the row it attaches to. |
| [31.10.0](docs/changelog/31.10.0.md) | 2026-11-12 | Security: `subjectErase` now reaches `<table>_history` — every image naming the erased person is purged in the parent's transaction, including rows deleted earlier and images a `set null`/`cascade` write records. An undeclared history table is `X_SUBJECT_TABLE_UNDECLARED`. |
| [31.9.0](docs/changelog/31.9.0.md) | 2026-11-12 | Set-based entity writes: `db.x.where(…).updateAll(patch)` / `.deleteAll()` is one statement, and `updateMany([{ id, patch }])` writes 1,000 different rows in one statement. |
| [31.8.0](docs/changelog/31.8.0.md) | 2026-11-12 | A rate-limit check writes no WAL: `x_rate_limit` is unlogged at fillfactor 70 (2 WAL records per take → 0). |
| [31.7.0](docs/changelog/31.7.0.md) | 2026-11-12 | Security: a sealed column no longer enters a history image (its lookup ciphertext was an equality oracle), and the authorization server enforces each client's registered grants and auth method. |
| [31.6.1](docs/changelog/31.6.1.md) | 2026-11-11 | After a deploy, a CDN can no longer hand a page an island chunk from the previous build: every island and `/_x/assets` script is named by a hash of its final bytes (#1075). |
| [31.6.0](docs/changelog/31.6.0.md) | 2026-11-11 | `contract-diff` compares against the manifest as committed, so `x manifest` or `x g` can no longer rebaseline a breaking change away before the gate sees it. |
| [31.5.0](docs/changelog/31.5.0.md) | 2026-11-11 | One address no longer meets 429 on a cold page load: built, content-hashed assets spend a new `assets` rate-limit bucket (2,000 burst, 200/s) instead of `default`. Measured: 180 of 300 island-chunk GETs from one address answered 429 before, 0 after. |
| [31.4.2](docs/changelog/31.4.2.md) | 2026-11-11 | `launchChrome` no longer gives up on a cold Chrome that has already opened its debugging port: the connection now gets what is left of the 60 s launch deadline, not the 10 s per-call one. |
| [31.4.1](docs/changelog/31.4.1.md) | 2026-11-11 | An island that throws an app error code ships about half the bytes: import `defineError` from `@ultimat3/core/page` (12,019 B → 6,507 B). |
| [31.4.0](docs/changelog/31.4.0.md) | 2026-11-11 | `ROLE=migrate` loads 104 fewer modules (977 → 873): the framework schema now reads the auth tables from the new `@ultimat3/auth/schema` leaf instead of the whole auth package. |
| [31.3.0](docs/changelog/31.3.0.md) | 2026-11-11 | Read one row's recorded history in write order with `history(db.postsHistory, id)`: versions numbered from 1, scoped to the tenant. |
| [31.2.0](docs/changelog/31.2.0.md) | 2026-11-10 | `x build` and `x exercise` honour `runtime.ts`: an audit sink declared there makes audited pages measurable and audited primitives reachable. |
| [31.1.0](docs/changelog/31.1.0.md) | 2026-11-10 | `x affected`, `x verify --changed` and `x test --affected` measure a change against `origin/main` by default, not a local `main` nobody pulled, and `bun test $(x affected --paths)` receives only paths. |
| [31.0.0](docs/changelog/31.0.0.md) | 2026-11-10 | **v31 is the stable line.** 74 breaking changes — most delete a second way to do one thing, the rest are security fixes and limits — each with its edit in [Upgrading](https://github.com/developerz-ai/ultimate/wiki/Upgrading#30x--3100-entry-by-entry). The next major comes no earlier than 2027-02-08, 90 days from today ([Stability](https://github.com/developerz-ai/ultimate/wiki/Stability)). |
| [30.9.0](docs/changelog/30.9.0.md) | 2026-11-09 | The test network seal is whole: every DNS resolver, `node:net`/`tls`/`http(s)`/`http2` and UDP are refused unless loopback, mocked or allowed — a test that reached the internet through one of them now fails, and `allowHost('<host>')` is the fix it prints. |
| [30.8.0](docs/changelog/30.8.0.md) | 2026-11-08 | Every primitive of a real app can be reached by `x exercise`: an entry can carry its call's cookies and headers, a job and an action of one name get separate entries, and a throwing entry is that primitive's record instead of the end of the pass. |
| [30.7.0](docs/changelog/30.7.0.md) | 2026-11-08 | `x exercise` runs at the size of a real app. A crash proof costs the same over 1,500 seeded rows as over 3: one job's proof cost a 504-primitive app most of a 172-minute pass. Every record and the report now say where the time went. |
| [30.6.0](docs/changelog/30.6.0.md) | 2026-11-08 | `x exercise` counts a job's own statements: never the jobs it queued, never jobs it found queued. A job that queues one child per row is no longer `X_QUERY_SCALES_WITH_ROWS`. |
| [30.5.0](docs/changelog/30.5.0.md) | 2026-11-08 | `x exercise` reports what a 5xx said, seeds a NOT NULL `json(t.json())` column, resolves mocked hosts under the sealed network, and names the step a crash-proof effect ran inside. |
| [30.4.0](docs/changelog/30.4.0.md) | 2026-11-07 | `x exercise` runs vendor-calling handlers for real under the sealed network: `defineExercise(overrides, { setup })` installs an app's `mockFetch` routes or `cassette()` for the pass. |
| [30.3.0](docs/changelog/30.3.0.md) | 2026-11-07 | `x exercise` seats a job in the tenant it is enqueued under, whatever field its `tenant(input)` reads: no more `X_JOB_TENANT_MISMATCH` (and `X_TENANCY_ACTOR_MISMATCH` inside) on a job whose org field the id binder did not recognise. |
| [30.2.0](docs/changelog/30.2.0.md) | 2026-11-07 | `seo: { llms: false }` hands `/llms.txt` to the app: an app serving its own no longer fails to boot with `X_ROUTE_CONFLICT`. |
| [30.1.0](docs/changelog/30.1.0.md) | 2026-11-07 | `x exercise` seeds a table with your own `defineFactory`, so an entity whose rows no generated value satisfies — a cross-column `satisfies`, a JSON column with required keys — runs the gate's `exercise` step. |
| [30.0.0](docs/changelog/30.0.0.md) | 2026-11-07 | One major for the whole of plan 101: every breaking change below lands here once, each with its edit in [Upgrading](https://github.com/developerz-ai/ultimate/wiki/Upgrading). |
| [29.4.0](docs/changelog/29.4.0.md) | 2026-10-31 | Added · Changed |
| [29.3.2](docs/changelog/29.3.2.md) | 2026-10-31 | Added · Fixed |
| [29.3.1](docs/changelog/29.3.1.md) | 2026-10-30 | Fixed |
| [29.3.0](docs/changelog/29.3.0.md) | 2026-10-30 | Added · Fixed |
| [29.2.0](docs/changelog/29.2.0.md) | 2026-10-30 | Added · Changed |
| [29.1.0](docs/changelog/29.1.0.md) | 2026-10-29 | Added · Changed |
| [29.0.0](docs/changelog/29.0.0.md) | 2026-10-28 | Added · Changed · Fixed |
| [28.0.0](docs/changelog/28.0.0.md) | 2026-10-24 | Changed · Added · Fixed |
| [27.16.1](docs/changelog/27.16.1.md) | 2026-10-24 | Fixed |
| [27.16.0](docs/changelog/27.16.0.md) | 2026-10-23 | Added · Fixed |
| [27.15.0](docs/changelog/27.15.0.md) | 2026-10-22 | Added · Fixed |
| [27.14.1](docs/changelog/27.14.1.md) | 2026-10-22 | Fixed |
| [27.14.0](docs/changelog/27.14.0.md) | 2026-10-22 | Added · Fixed |
| [27.13.2](docs/changelog/27.13.2.md) | 2026-10-21 | Fixed |
| [27.13.1](docs/changelog/27.13.1.md) | 2026-10-20 | Fixed |
| [27.13.0](docs/changelog/27.13.0.md) | 2026-10-20 | Added · Fixed |
| [27.12.0](docs/changelog/27.12.0.md) | 2026-10-18 | Added · Changed |
| [27.11.0](docs/changelog/27.11.0.md) | 2026-10-17 | Fixed |
| [27.10.4](docs/changelog/27.10.4.md) | 2026-10-15 | Fixed |
| [27.10.3](docs/changelog/27.10.3.md) | 2026-10-15 | Fixed |
| [27.10.2](docs/changelog/27.10.2.md) | 2026-10-14 | Fixed |
| [27.10.1](docs/changelog/27.10.1.md) | 2026-10-12 | Fixed |
| [27.10.0](docs/changelog/27.10.0.md) | 2026-10-12 | Added · Changed · Fixed |
| [27.9.0](docs/changelog/27.9.0.md) | 2026-10-11 | Added · Fixed |
| [27.8.1](docs/changelog/27.8.1.md) | 2026-10-11 | Fixed |
| [27.8.0](docs/changelog/27.8.0.md) | 2026-10-11 | Added · Fixed |
| [27.7.0](docs/changelog/27.7.0.md) | 2026-10-10 | Fixed |
| [27.6.1](docs/changelog/27.6.1.md) | 2026-10-10 | Fixed |
| [27.6.0](docs/changelog/27.6.0.md) | 2026-10-10 | Added · Fixed |
| [27.5.0](docs/changelog/27.5.0.md) | 2026-10-10 | Added · Fixed |
| [27.4.0](docs/changelog/27.4.0.md) | 2026-10-09 | Added · Fixed |
| [27.3.0](docs/changelog/27.3.0.md) | 2026-10-09 | Added · Fixed |
| [27.2.3](docs/changelog/27.2.3.md) | 2026-10-09 | Fixed |
| [27.2.2](docs/changelog/27.2.2.md) | 2026-10-09 | Fixed |
| [27.2.1](docs/changelog/27.2.1.md) | 2026-10-09 | Fixed |
| [27.2.0](docs/changelog/27.2.0.md) | 2026-10-09 | Added · Fixed |
| [27.1.0](docs/changelog/27.1.0.md) | 2026-10-09 | Added |
| [27.0.0](docs/changelog/27.0.0.md) | 2026-10-09 | Changed · Added · Fixed |
| [26.1.1](docs/changelog/26.1.1.md) | 2026-10-08 | Fixed |
| [26.1.0](docs/changelog/26.1.0.md) | 2026-10-08 | Added · Fixed |
| [26.0.0](docs/changelog/26.0.0.md) | 2026-10-08 | Changed · Added |
| [25.2.0](docs/changelog/25.2.0.md) | 2026-10-07 | Added · Fixed |
| [25.1.0](docs/changelog/25.1.0.md) | 2026-10-07 | Added · Fixed |
| [25.0.0](docs/changelog/25.0.0.md) | 2026-10-07 | Added · Security · Changed · Fixed |
| [24.0.0](docs/changelog/24.0.0.md) | 2026-10-04 | Added · Changed · Fixed |
| [23.0.0](docs/changelog/23.0.0.md) | 2026-10-02 | Added · Changed · Fixed · Removed |
| [22.15.0](docs/changelog/22.15.0.md) | 2026-10-01 | Added · Changed · Fixed |
| [22.14.0](docs/changelog/22.14.0.md) | 2026-09-30 | Added |
| [22.13.0](docs/changelog/22.13.0.md) | 2026-09-29 | Added · Changed · Fixed |
| [22.12.0](docs/changelog/22.12.0.md) | 2026-09-29 | Added · Fixed |
| [22.11.0](docs/changelog/22.11.0.md) | 2026-09-29 | Changed · Added · Fixed |
| [22.10.0](docs/changelog/22.10.0.md) | 2026-09-29 | Added · Changed |
| [22.9.1](docs/changelog/22.9.1.md) | 2026-09-29 | Fixed |
| [22.9.0](docs/changelog/22.9.0.md) | 2026-09-29 | Added · Fixed |
| [22.8.2](docs/changelog/22.8.2.md) | 2026-09-28 | Fixed |
| [22.8.1](docs/changelog/22.8.1.md) | 2026-09-28 | Fixed · Added |
| [22.8.0](docs/changelog/22.8.0.md) | 2026-09-28 | Added · Changed |
| [22.7.1](docs/changelog/22.7.1.md) | 2026-09-28 | Fixed |
| [22.7.0](docs/changelog/22.7.0.md) | 2026-09-28 | Changed · Added · Fixed |
| [22.6.2](docs/changelog/22.6.2.md) | 2026-09-27 | Fixed |
| [22.6.1](docs/changelog/22.6.1.md) | 2026-09-27 | Fixed |
| [22.6.0](docs/changelog/22.6.0.md) | 2026-09-27 | Added · Changed · Security |
| [22.5.1](docs/changelog/22.5.1.md) | 2026-09-27 | Security |
| [22.5.0](docs/changelog/22.5.0.md) | 2026-09-27 | Added · Fixed |
| [22.4.0](docs/changelog/22.4.0.md) | 2026-09-27 | Added · Fixed |
| [22.3.6](docs/changelog/22.3.6.md) | 2026-09-26 | Fixed |
| [22.3.5](docs/changelog/22.3.5.md) | 2026-09-26 | Fixed |
| [22.3.4](docs/changelog/22.3.4.md) | 2026-09-26 | Fixed |
| [22.3.3](docs/changelog/22.3.3.md) | 2026-09-26 | Security · Fixed |
| [22.3.2](docs/changelog/22.3.2.md) | 2026-09-26 | Fixed |
| [22.3.1](docs/changelog/22.3.1.md) | 2026-09-26 | Added · Changed · Fixed |
| [22.3.0](docs/changelog/22.3.0.md) | 2026-09-25 | Added · Changed · Fixed |
| [22.2.2](docs/changelog/22.2.2.md) | 2026-09-25 | Added · Fixed |
| [22.2.1](docs/changelog/22.2.1.md) | 2026-09-25 | Fixed |
| [22.2.0](docs/changelog/22.2.0.md) | 2026-09-24 | Added · Fixed |
| [22.1.0](docs/changelog/22.1.0.md) | 2026-09-24 | Changed · Security · Fixed |
| [22.0.0](docs/changelog/22.0.0.md) | 2026-09-24 | Changed · Added · Fixed |
| [21.0.0](docs/changelog/21.0.0.md) | 2026-09-23 | Added · Fixed · Changed |
| [20.2.1](docs/changelog/20.2.1.md) | 2026-09-19 | Changed · Fixed |
| [20.2.0](docs/changelog/20.2.0.md) | 2026-09-19 | Added · Fixed |
| [20.1.6](docs/changelog/20.1.6.md) | 2026-09-18 | Fixed |
| [20.1.5](docs/changelog/20.1.5.md) | 2026-09-18 | Fixed |
| [20.1.4](docs/changelog/20.1.4.md) | 2026-09-18 | Added · Fixed |
| [20.1.3](docs/changelog/20.1.3.md) | 2026-09-18 | Fixed |
| [20.1.2](docs/changelog/20.1.2.md) | 2026-09-16 | Changed · Fixed |
| [20.1.1](docs/changelog/20.1.1.md) | 2026-09-12 | Fixed |
| [20.1.0](docs/changelog/20.1.0.md) | 2026-09-12 | Added · Changed · Fixed |
| [20.0.0](docs/changelog/20.0.0.md) | 2026-09-08 | Added · Changed · Fixed |
| [19.4.0](docs/changelog/19.4.0.md) | 2026-09-08 | Added |
| [19.3.3](docs/changelog/19.3.3.md) | 2026-09-07 | Added |
| [19.3.2](docs/changelog/19.3.2.md) | 2026-09-07 | Added · Fixed |
| [19.3.1](docs/changelog/19.3.1.md) | 2026-09-06 | Fixed |
| [19.3.0](docs/changelog/19.3.0.md) | 2026-09-06 | Removed · Fixed |
| [19.2.0](docs/changelog/19.2.0.md) | 2026-09-06 | Added · Changed · Fixed |
| [19.1.3](docs/changelog/19.1.3.md) | 2026-09-06 | Fixed |
| [19.1.2](docs/changelog/19.1.2.md) | 2026-09-06 | Fixed |
| [19.1.1](docs/changelog/19.1.1.md) | 2026-09-05 | Fixed |
| [19.1.0](docs/changelog/19.1.0.md) | 2026-09-05 | Fixed · Changed · Not changed, and the evidence for why |
| [19.0.0](docs/changelog/19.0.0.md) | 2026-08-27 | Added · Fixed · Changed · Not changed, and the evidence for why |
| [18.0.0](docs/changelog/18.0.0.md) | 2026-08-27 | Added · Changed · Fixed |
| [17.0.0](docs/changelog/17.0.0.md) | 2026-08-26 | Added · Changed · Fixed · Removed |
| [16.0.0](docs/changelog/16.0.0.md) | 2026-08-26 | Added · Fixed · Changed |
| [15.0.0](docs/changelog/15.0.0.md) | 2026-08-25 | Fixed · Changed · Known |
| [14.0.0](docs/changelog/14.0.0.md) | 2026-08-25 | Added · Fixed · Changed |
| [13.0.0](docs/changelog/13.0.0.md) | 2026-08-25 | Added · Fixed · Changed |
| [12.0.0](docs/changelog/12.0.0.md) | 2026-08-24 | Security · Fixed · Added · Removed · Changed |
| [11.3.0](docs/changelog/11.3.0.md) | 2026-08-24 | Fixed · Added · Changed |
| [11.2.0](docs/changelog/11.2.0.md) | 2026-08-23 | Added · Fixed · Changed |
| [11.1.0](docs/changelog/11.1.0.md) | 2026-08-23 | Added |
| [11.0.0](docs/changelog/11.0.0.md) | 2026-08-23 | Added · Changed · Fixed |

## Older releases

`10.0.0` and everything before it are **in git history, not in this file**. No length cap is
enforced: trimming is a deliberate edit that deletes the oldest `## X.Y.Z` sections, because a
changelog nobody scrolls to the bottom of is a changelog nobody reads, and every deleted line is
one `git show` away.

| Want | Run |
|---|---|
| one past release's section | `git show v10.0.0:CHANGELOG.md` — or any tag; every release from 1.0.0 on is tagged |
| when a line was written, and by whom | `git log -p --follow -- CHANGELOG.md` |
| the whole file as it stood at the last full release | `git show v13.0.0:CHANGELOG.md` |
| what a major broke, without git | [`wiki/Upgrading.md`](https://github.com/developerz-ai/ultimate/wiki/Upgrading) — it walks **every** major, oldest first, and is deliberately NOT truncated |

**The upgrade guide is the one that has to stay complete**, and it does: a reader upgrading across
four majors needs every walkthrough in order, where a reader of this file wants the last release.
Two documents, two jobs — `bun run changelog-check` reads the oldest `## X.Y.Z` heading still here
as the retention boundary and stops demanding a section below it, so trimming this file again is
deleting sections and nothing else.

# @ultimat3/testing — history

The reasoning moved out of [`packages/testing/CLAUDE.md`](../../packages/testing/CLAUDE.md) (plan 101,
slice 18, `As of 2026-09-23`), verbatim and under its original headings. A record of why, never
a current fact: the rules that still hold are in that file, and where the two disagree it wins.

## The rule table, in full

| Rule | Detail |
|---|---|
| No mocks of the DB | clone a template database; `template-db.ts` is the only DB path |
| No wall clock | `frozenClock` / `advanceClock`; `Date.now()` is frozen by the preload |
| Frozen ≠ different | `globalThis.Date` becomes a subclass, so `FrozenDate[Symbol.hasInstance]` brands on the `[[DateValue]]` slot — `Date.prototype.getTime.call(value)` throws or it doesn't. Without it `value instanceof Date` is false for every Date the runtime built itself — a `timestamptz` off a Postgres socket, a `structuredClone`, anything from another realm — and the guards that read it fail under test and nowhere else |
| Slot, not prototype | the brand is cross-realm on purpose: `instanceof RealDate` misses a `node:vm` or worker Date, and `Object.prototype.toString` is spoofable by `Symbol.toStringTag: 'Date'`. Only the slot is both |
| No unmocked egress | `sealed-network.ts` patches fetch; a miss is `X_TEST_NETWORK_SEALED` |
| Self is not egress | a port core's `markListening()` announced passes through — a socket test never unseals |
| Offline is a state, not a mock | `network.offline()` / `.drop()` fail every request as `X_TEST_NETWORK_OFFLINE`, ahead of the mocks — the app's own offline path runs |
| One way offline | the `network` fixture. `setNetworkState` is the gate's only writer and is not exported — setting it from a test body skips the fixture's disposal and leaves every later file offline |
| No retries | a flake is fixed or deleted the day it flakes; there is no `retry: 3` |
| `toBeUltimateError` reads THREE fields | an `X_` code plus a `cause` plus a `fix`, all through core's `stringField`. `typeof value.code === 'string'` alone passed a Node `ENOENT` — so a suite pinning "never throw a bare `Error`" stayed green through exactly the regression it guards (`matchers.test.ts`). Same discriminator `packages/cli/src/output.ts` uses to decide what the terminal shows, and a hostile getter answers `undefined` instead of raising inside the assertion |
| One matcher WAITS, and it is `toBeVisible` | `await expect(locator).toBeVisible()` retries `isVisible()` to a budget — 5000ms every 100ms, Playwright's own default, narrowable per call. **`.not` waits for the element to GO**: it reads bun's `isNot` (measured — the flag is real but is not in bun's published types) and inverts what it waits FOR, never just the answer. Inverting a single look is a no-op that passes on a page which has not painted yet, which is the failure a retrying assertion exists to remove. `expect(await locator.isVisible()).toBe(true)` is the point-in-time spelling and stays a different assertion |
| The budget is counted in LOOKS, not milliseconds | this package freezes `Date.now()`, so a deadline computed from the clock never expires and the loop spins forever. `attemptsFor(budget)` is `1 + floor(timeout / interval)` — one free look plus one per whole interval — and it is what a test asserts, because elapsed time is the one thing a frozen clock cannot give it. `retryUntil`'s `sleep` is a DEFAULT PARAMETER for the same reason a `random = Math.random` default is: a test injects a counting stub and measures how many times it looked and slept |
| A FIXED interval, and never a curve | doubling the gap makes the last look land long after the state changed, and the caller's deadline is the contract. There is exactly one backoff curve in the framework (`@ultimat3/core`'s `backoff.ts`) and this is deliberately not a second one. A zero or negative interval is REFUSED: the failure mode is a test that never fails — it hangs, and CI reports a runner timeout with no assertion in it |
| A matcher that may throw a coded error MUST NOT be `async` | measured against Bun 1.4.0: an `async` matcher has any error it throws REPLACED by bun's own `Matcher \`x\` returned a promise that rejected`, so the code, the cause and the fix are gone before a reader sees them. `X_TEST_SCHEMA_EXPECTED` and `X_TEST_JOB_EXPECTED` were declared, registered, titled — and unreachable by any caller for their whole life, because nothing asserted them. The shape is a SYNCHRONOUS prologue that validates the receiver (`assertStandardSchema`, `assertJobDeclaration`, `assertVisibilityProbe`) and a promise returned after it. `matcher-receiver.test.ts` pins all four |
| Wrong receiver throws, wrong value returns | a matcher handed a page where a locator belongs is not FALSE, it is unanswerable — `pass: false` would read as "the element was hidden". A wrong-shaped receiver is a coded throw; a wrong value is `result(false, …)` |
| A matcher MESSAGE is a thunk, and never `JSON.stringify` | `result(pass, () => …)` — `expect.extend` reads `message()` only on the wrong verdict, and the string used to be built EAGERLY. `JSON.stringify` refuses a BigInt and throws on anything cyclic, so `expect(schema).toRejectInput({ n: 1n })` — a schema that DID reject — came back as ``Matcher `toRejectInput` returned a promise that rejected``, with the real answer gone, on the PASSING path. Three matchers quoted their input that way. `renderCauseValue` (`@ultimat3/core`) is the renderer: it quotes what JSON can quote and names the shape of what it cannot, so the message still reads `expected the schema to reject {"id":"ok"}` |
| Every message thunk needs a test that PROVOKES it | a thunk is a function, so an unread message is an UNCOVERED function and `bun run scripts/coverage-gate.ts --package testing` is what says so — the eleven thunks landed with two of them read and took the package from 95.62% to 94.03%. That number is the useful half: `.not` on a `pass: false` never asks for the message, so `expect({ paths: {} }).not.toMatchOpenApi(…)` passes with the type guard deleted, and the same test reads as covering the matcher. `messageOf()` in `matchers.test.ts` awaits the FAILING side and asserts the sentence, whichever way bun delivers it |
| Test names | the filename picks the step; `testName(type, name)` on the outer `describe` puts that type on every failure line under it. Never on the inner `test` too — the prefix would print twice |
| `test` here is `fixtureTest`, and it takes no timeout | `(name, body)`, nothing else (`fixtures.ts:248`, exported as `test` by `index.ts:107`) — `bunTest` is called with two arguments, so bun's own third one is unreachable and no case can ask for more than the default 5s. Slow work goes in `beforeAll(fn, 60_000)`, which is `bun:test`'s own re-export and does take one; that is where both generated island tests and `examples/dummy/apps/web/app/settings/settings.island.test.ts` build their chunk, once, for every case to share — a Babel pass plus a browser bundle is seconds. A case that needs 60s of its own is work sitting in the wrong place |
| Injection | `SqlRunner` and `connect` are parameters, so unit tests need no server |
| Fixtures | the preload registers the whole framework bag — an app registers only what the framework cannot know (`seed`, `actorFor`) |
| e2e without a driver | `e2eTest` becomes `test.skip`, and the gate reports the step GREEN over it — `bun test` exits 0 on a skip and the exit code is the only channel between the step and the child that registers the driver. `hasE2eDriver()` is what a harness asks instead of reading an all-skipped run as a pass. Zero drivers are registered BY DEFAULT and that is the design, not a gap: `@ultimat3/cli`'s `installE2eDriver()` is the one that exists (`packages/cli/src/e2e-driver.ts`), an app's test preload is what calls it, and CI has no browser |
| The seam has an inverse, `As of 2026-08-25` | `resetE2eDriver()`. `useE2eDriver` writes MODULE scope and `bun test` is one process, so a file that installed a browser handed every later file in the run an `e2eTest` that opened a page nobody asked for — `test-types.test.ts` was itself doing it, at module scope, with nothing to undo it. Same shape and same reason as `@ultimat3/scraping`'s `resetScrapeDriver()` |
| Built vs declared | `clock` `mail` `network` `runJobs` `statements` `subscribe` are built in-process; `page` `budget` `signIn` `deploy` are declared and wait for a driver (`X_TEST_FIXTURE_UNAVAILABLE`). The four left all need a browser or a second build — things the framework genuinely cannot bundle |
| `page` HAS a driver now, and the other three still do not, `As of 2026-08-25` | `installE2eDriver({ page, baseUrl })` registers `page` over its declaration and leaves `budget`, `signIn` and `deploy` refusing, on purpose: byte counts come off a built `dist/`, a sign-in route is the APP's, and a new build id is a fact about the SERVER — a page port can answer for none of the three, and a fixture that silently no-opped would make the assertion after it read as proof |
| `network` is THIS process's fetch, and an e2e page is not in this process | `sealed-network.ts` patches `globalThis.fetch` here; a browser's requests never pass through it. So `network.offline()` in a test that also destructures `page` is a **no-op on the browser** — the app's online page passing an offline test. `E2eFixtures.offline()` is the browser-side spelling, and `As of 2026-08-27` it FORWARDS — through `E2eBrowserPage.offline()` to `ScrapePage.offline()` to `CdpPageLike.setOfflineMode`, which `cdp-port.ts` has declared since #351. This row said the CDP driver refused it "because `CdpPageLike` declares no `setOfflineMode`", and that was untrue in the commit that wrote it; the refusal it describes now fires only for a hand-rolled `E2eBrowserPage` with no `offline()`, and names that. Two words, two mechanisms, and only one of them can put a browser offline |
| `subscribe` is a whole `sync` node | `live-node.ts` assembles what `x dev --role sync` assembles minus the listener — real `LiveQueryRegistry`, real `liveQueryDefinition` bridge, real per-subscriber gate, real cursor — over a socket that is two objects handing each other the JSON a WebSocket would. `startLiveReplicator` feeds it from `@ultimat3/entity`'s `setRowObserver`, which is the change SOURCE a test process never had. It lives in `@ultimat3/realtime/server` (`packages/realtime/src/live-replicator.ts`) and this package imports it from there; the re-export this package kept was dropped in 22.0.0. PGlite has no walsender and the memory driver no log, so `InMemoryChangeFeed` had nothing upstream of it. The WAL decoder is the only thing substituted; everything downstream of it is production code |
| What `subscribe` does NOT hold | a client store, an offline queue or a rebase log — so `feed.local()` answers `undefined` rather than the server row. A twin reported as applied whether or not a mutator ran is coverage that reads as proof, which is worse than none. That half is `useMutation` / `useMutationQueue` and an e2e |
| Draining is a macrotask yield | the node dispatches `message` into a floating async task, so `settled()` yields with `setImmediate` until the frame count stops moving. Counting microtask turns is a number that is right until someone adds an `await` — the first version drained 32 and read `examples/dummy`'s deeper feed read as "the node answered nothing" |
| A lone subscriber cannot resume | the retained window is the registry's ENTRY and the entry is dropped when its last subscriber goes, so a reconnect with nobody else holding it re-snapshots — correctly. `fixture-subscribe.test.ts` asserts both halves |
| Strict is opt-in by destructuring | `statements` installs the N+1 detector in throw mode for one test. A fixture nobody names is a fixture nobody built, so there is no `strict: true` and no suite-wide switch — and no way to leave it on for the next file |
| One threshold, one error | `N_PLUS_ONE_THRESHOLD` and `nPlusOne()` are `@ultimat3/entity`'s. A number or a message written here would make a loop that fails a test a different loop from the one `x dev` warns about |
| The unit of work is the test | `x dev`'s ledger tallies per `Ctx` and ignores a statement issued outside a request; this counts every statement from build to disposal, because `posts.findById(id)` in a unit test has no request and is exactly the loop worth catching |
| Throws once per shape | the failing line is the loop's own statement (the seam lets `onStatement` throw for this reason alone). It keeps counting after, so a body that catches the error still reports the whole loop through `shapes()` — the same hole Bullet's `raise` has, named rather than papered over |
| Measure vs judge | `all()` `count()` `shapes()` count `expectedQueryLoop` statements too; only the verdict honours the suppression, so "this page issues two statements" never depends on who declared what |
| One seam for drivers | a driver registers over a declaration with `defineFixtures` — merges, last wins. Never a second registration mechanism |
| A driver arrives whole | `defineFixtures` holds every name `Fixtures` declares to its declared type, so a half-built `page` is a compile error at the registration, not a missing method three awaits later |
| Registry hygiene | the fixture registry is process-global; a test that clears it snapshots with `fixtureSnapshot()` and hands it back in `afterAll` |
| Leaks are the file's, not the next file's | `installRegistryLeakGuard()` runs from the preload and fails the run naming the FILE that left cache tags declared or a cache tier registered after its last test (`X_TEST_REGISTRY_LEAK`). `bun test` is one process, so without it the failure lands on an innocent suite in another package. What a file's MODULE graph declares is its environment; what the file installs after that is its own to undo |
| The baseline is not a hook | measured on Bun 1.3.14 the order is onLoad → module eval → file `beforeAll` → describe `beforeAll` → preload `beforeEach`, so a preload hook cannot sample before the file's own `beforeAll` — a `declareTags()` there read as environment and the run went green. The load handler appends the sample to the file's source instead: after evaluation, before any hook the file registers. It is also the only signal carrying file identity, which `bun:test` hooks do not |
| Reported and restored are different sets | the guard also RESTORES, at the same file boundary, the registries whose module-scope declarations a neighbour's cleanup destroys — the locale config, the catalogs, the permission set and the role map (`registry-snapshot.ts`). A module evaluates once per process, so a later file's own `import` is a cache hit that declares nothing: `clearPermissions()` in one CLI test took `admin:*` from `@ultimat3/admin`'s barrel for the whole run, and a `defineCatalogs()` inside a loaded app narrowed `supported` so `Accept-Language: de-DE` answered `en` in files that never mentioned locales. Nothing restored is reported and nothing reported is restored — a repair followed by a failure over it would be two answers to one question |
| A catalog restore is a MERGE, never a replace, `As of 2026-08-23` | the other three registries are replaced with the snapshot; the catalogs are not. `registerCatalog` has no inverse, so the only thing a file can cost its neighbour is a `resetCatalogs()` — and that is all this repairs. Everything the live registry still holds survives, a key first registered during the file and an override of a framework base string alike, because both are one-time MODULE-scope declarations: `loadApp()` in a test body dynamically imports the app's i18n package after the file's baseline was sampled, so a replace dropped 519 keys nothing could re-add and `t()` answered `⟦brand.name⟧` for the rest of the process (#312, measured: `bun test ./apps/admin/` in `dummy/social-media-clone`, 4 fail → 0). The override half is the same defect with no `⟦…⟧` to show it — the demo app overrides `admin.denied.body`, and reverting it rendered `@ultimat3/i18n`'s own copy. The cost, stated: a file that CLOBBERS an inherited key owns the cleanup, and the cleanup is `resetCatalogs()` in its own `afterAll`, which this repair is built around |
| The same is still true of permissions, and it is MEASURED, `As of 2026-08-23` | permissions, roles and the locale config are still replaced with the file's baseline, so an app's `definePermissions()` reached only by a dynamic `loadApp()` is dropped at that file's boundary exactly as the catalogs were. Reproduced: `bun test apps packages` in `dummy/social-media-clone` — one process, unsharded — leaves 6 `.contract.` cases failing on `knownPermissions()` missing `dashboard:read`, and every one of them passes when its file runs alone. The catalog fix took that run from 16 fail to 6; these are the 6. Not fixed here, and the reason is not that it is a different defect — it is the same one — but that the same union rule applied to permissions leaks every permission `packages/policy/src/permissions.test.ts` declares into every later file, and judging that needs a repo-wide `bun test` this package cannot run for itself. Its own piece of work, not a rider on this one. The `unit` step is green over it because `.contract.` is a different step and it shards |
| Guarded state is boot state | only the two registries whose honest invariant is "clean when the file ends" — `declareTags` and `registerTier` are boot installs. `entity()`, `job()` and `defineRoute()` register at MODULE scope, which is how an app declares itself, so a filled registry there is idiomatic and unREPORTED |
| Filled and CLEARED are different questions | and the row above answers only the first. "Idiomatic to leave filled" is about the leak REPORT; it says nothing about a file that calls `clear*()`/`reset*()` and takes a module-scope declaration away from every file after it, which is what the RESTORE half exists for. The restore covers four registries and roughly nine have a reset export — routes (`clearRoutes`, `@ultimat3/render`), jobs and tasks (`@ultimat3/jobs`), actions and queries (`resetRegistry`), models/prompts/agents (`@ultimat3/ai`), mails (`@ultimat3/mail`). The table in `registry-leak-guard.ts` is the list. **Not closed, `As of 2026-08-23`**, and the reason is the shape rather than the difficulty: `jobs`, `action`, `query` and `mail` publish a lister and a reset but no RESTORE, so each needs the pair `@ultimat3/policy` got (`restorePermissions` / `restoreRoles`) before one line here can use it — and it has to land as one change, because anything less means editing `ProcessRegistrySnapshot` twice |
| An empty registry is a premise you state | a test whose subject is "nothing is declared" — `x db gen` with nothing to generate — calls `isolateEntityRegistry()` and restores in a `finally`. Inheriting it means the test passes until a neighbouring file imports an entity |
| That one helper is off the barrel | `@ultimat3/testing/registry-isolation`, its own entry point. It is the only module here that value-imports `@ultimat3/entity` — the restore is handed back synchronously, so it cannot be a dynamic import inside the call — and a static re-export from `src/index.ts` would load the entity registry into every test that imports this package for `expect` |
| Teardown restores, never uninstalls | `describeApp`/`testApp` capture the seal and the determinism snapshot before booting and put those back — `restoreDeterminism()` in a scope hands the REAL clock and the REAL `fetch` to every later FILE in the process. `captureDeterminism()` / `restoreCapturedDeterminism()` are the pair for any nested install |
| Teardown is a `finally` | an `app.close()` that rejects still reaches `db.drop()` and still restores the process state; the first failure is what the caller sees. A stranded clone is one `ultimate_test_template_wN` leaked per failing run |
| A boot that rejects is its own teardown | `acquireWorkerDatabase`, `seed` or `boot` throwing returns no `BootedHarness`, so no caller can ever reach `close()` — `bootApp` drops the clone it acquired and restores the seal, the allow-list and the clock itself, then rethrows the boot's OWN error. A `drop` that also fails is swallowed: there is no handle left to report a second failure through |
| A found template is not a migrated one | `template-db.ts` tolerates "already exists" for the `CREATE DATABASE` alone. `config.migrate` runs unconditionally and un-swallowed — on any Postgres that outlives one run the template is found, not created, and skipping it clones the first run's schema forever |
| Fixture teardown | a fixture that installs process-global state (the ambient job or mail driver) implements `Symbol.dispose` / `Symbol.asyncDispose` and restores what was there; `fixtureTest` disposes in reverse build order even when the body throws |
| Building one by hand | `createRunJobs()` outside `fixtureTest` is not disposed for you — reset the driver in `afterEach`, or the next file in the process inherits your queue |
| Factory strategy | an association is built with the strategy that asked for it: `build()` never reaches a database, `create()` writes the parent first. Never a third strategy |
| One write seam | `usePersister` is the only place `create()` writes. A factory that took a repo argument would put the seam at every call site |
| Factory seeds | derived from the table name unless given, so two entities never draw the same uuid stream. `reset()` cascades into associated parents — a half-reset row is worse than none |
| Shared examples | `behavesLike` calls `describe`, so it goes at declaration scope; bun rejects a `describe` inside a test body |
| An island needs a BUILDER, not an import | `buildIslands` is `@ultimat3/cli`'s and both packages are tier 5; the one declared edge is `cli → testing`, so the reverse is a `bun run boundaries` failure. `mountIsland({ build, root, file })` takes the function as a parameter and declares only the two fields it reads — `IslandChunkLike` is `{ file, code }`, so a CSS artifact, a source map or a dev/production flag the bundler grows is invisible here. Moving the bundler down a tier was the alternative and it drags `@babel/core` and `babel-preset-solid` with it, into a package whose whole point is being importable from tier 0 |
| `mountIsland` AWAITS `mount` | `IslandEntry['mount']` returns `unknown`, not `void`, and the call is awaited — the shipped runtime chains `import(e).then((m) => m.mount(el, props))` (`packages/render/src/hydrate.ts`) and only marks the element mounted when that settles, so an `async` mount is an ordinary island and `like.island.tsx` already is one. Typed `=> void` and called bare, the fixture returned before an island that opens a queue or a socket had rendered anything, so every assertion after it read an empty wrapper — and worse, the mount RESUMED after `restore()` had taken the fake `document` back out, failing with `document is not defined` inside whichever later test happened to be running. Not a breaking change: `IslandEntry` is module-private and an island module is matched structurally off an `unknown` import, so nothing implements it. |
| Dispose STOPS the island, then restores the globals | `mountIsland` keeps what `mount` resolved to and, when it is a function, calls it in `[Symbol.dispose]` BEFORE `restore()` — the island's disposer clears an interval whose callback reads `document`, or removes a listener from it, and must find the `document` it was made against. Solid's `render` returns a disposer, so `return render(…)` is an island's whole side of it (`X_TEST_ISLAND_NO_MOUNT`'s fix line and `x g island`'s template both say so). Restoring the globals was the whole teardown until 2026-09-07, and an island that polled on an interval kept ticking after the DOM was gone: measured in ai-maxxing as `document is not defined` thrown into whichever later test was running and as one file's fetch stub receiving another file's POSTs. Once — `using` and an `afterAll` that also disposes by hand are both real — and a disposer that throws still hands the globals back in a `finally`; the throw is the test's to see |
| The micro-DOM is the fixture's, once **for islands** | `island-dom.ts`. **"Once" is scoped to this job, and said so only from 2026-08-23**: `packages/ui/src/fake-dom.ts` is a second micro-DOM (201 lines, test-only, off that package's barrel) for a different one — focus, `activeElement`, `contains` and a `:not()` selector grammar for keyboard code, none of which parses a `<template>`. It is not a copy to collapse: `ui` is tier 4 and this package is tier 5, so `ui -> testing` is an upward import the boundary check refuses, and the merge would need the shared half moved down to a tier neither grammar belongs in. `bun test` has no DOM and no DOM library may be added; `generate: 'dom'` builds every element from `_$template("<label …>")`, so a stub without a parsed `<template>` cannot run one line of a compiled island. It lived twice, ~200 lines each, in `packages/cli/src/island-bundle.test.ts` and the reference app's island test |
| `style` and `classList` RECORD, `As of 2026-08` | `FakeStyle` is one declaration map behind all four spellings compiled Solid uses on one element: a STATIC entry baked into the template's `style=` attribute, a dynamic one through `setStyleProperty` → `style.setProperty`, a whole-object or string prop through `style()` → `cssText`, and a cleared one through `removeAttribute`. It was `style = {}` until 2026-08-21 — `<Form>`, `<Stack>`, `<Grid>` and `<Container>` each set a CSS custom property, so every one of them died inside `mount` with `e.style.setProperty is not a function`, and `x g resource` emitted a plain `<form>` rather than the design system's. A design-system component kept out of generated code by the limits of a TEST DOUBLE. A no-op `setProperty` would have stopped the crash and left "the component set `--form-gap`" unassertable, which is the same hole one layer down |
| `classList` is the class attribute | not a list of its own, so `classList.toggle` — what the compiler emits INLINE for `classList={{ … }}`, with no runtime helper in front of it — and `className` can never answer one element two ways. `add` was the only method the stand-in had and is the one Solid never calls |
| A `document` listener is the documentElement's | this DOM has no bubbling at all, so `document.addEventListener` registers on `documentElement` and `fire(mounted.documentElement, 'keydown', …)` drives it through the surface `MountedIsland` already exposes. `@ultimat3/ui`'s Menu, Popover and focus trap each close on an Escape registered on `document` and never on their own node — a no-op here made all three mountable and unclosable. One handler per type, last wins: two components listening for the same event is this design's limit, and `listeners`' value type is public surface a fix would break |
| `querySelector` skips `this` | descendants only, as the DOM's does. Matching the element it is called on made a host `<div>` answer `find('div')` with the container the test built rather than the markup the island rendered |
| The selector grammar is SMALL and REFUSES, `As of 2026-09-05` | `island-selector.ts`: compounds of tag, `#id`, `.class`, `[attr]`, `[attr="value"]`, joined by a space (descendant) or `>` (child), matched right to left as CSS matches. Until then it was one regex — `[attr="value"]` or a bare tag — and a selector outside it MATCHED NOTHING: `find('[data-role="list"] button')` read as a tag with a space in it and answered `null`, so a virtualized list could be addressed one element at a time or not at all. Outside the grammar is `X_TEST_ISLAND_SELECTOR_UNSUPPORTED` with the offset, never an empty answer. No `,`, no `+`/`~`, no pseudo-classes: each is a CSS engine's worth of edge cases, and the rule above about a DOM library holds |
| The box is 0 until a test writes it | `clientHeight`, `scrollTop`, `scrollHeight` and the rest are plain writable numbers, default 0, and `getBoundingClientRect()` derives from the offset box. This DOM lays nothing out, so any other number is a fact the harness invented — and `undefined`, which they were, turns a windowed list's `Math.ceil(height / row)` into `NaN` rows with no throw near the cause. `size:` on `mountIsland` writes the HOST's box before `mount` (the one element that exists then); `mounted.resize` writes everything the island created, after |
| `ResizeObserver` records and never fires on its own | `island-observers.ts`, one registry PER DOCUMENT. `observe` fires nothing: a browser's initial notification lands at the next rendering opportunity, after `mount` returned, and here that opportunity is `mounted.resize(el, { width, height })` — which writes `client*` and `offset*`, delivers a spec-shaped entry to every observer of THAT element and no other, and answers whether one ran, for `fire`'s reason. `disconnect` leaves the registry, so `mounted.observing(el)` after an island's cleanup is the assertion that its `onCleanup` disconnected. `IntersectionObserver` is the same class of gap and is not modelled — no shipped island reads one |
| A mount installs process globals | so `MountedIsland` is `Disposable` and a `mount` that THROWS restores before it rethrows. A fake `document` left installed reaches every later FILE in the run, and fails somewhere with no thread back |
| `fire` answers whether a handler ran | a selector matching nothing and an island that attached no handler are the same silence otherwise — the second is a bug, the first a typo. It reads Solid's delegated `$$click` property or an `addEventListener` listener; a compiled island uses one or the other |
| A states file is PURE DATA, and it is enforced | `defineIslandStates` declares the states an island can be photographed in — error, empty, over-quota, read-only — in a sibling file (`settings.island.states.ts`) that may not import the component, JSX or `solid-js`. Three consumers read that file and only one of them has a browser: the command that takes the pictures (which must know the complete expected list BEFORE a browser exists, or "produced nothing and exited 0" reads as success), the harness page, and `island-states-guard.test.ts`. `assertIslandStatesPure` is the static rule — `X_TEST_ISLAND_STATES_NOT_PURE` — because a module that imports Solid still evaluates perfectly well under Bun, so nothing dynamic can catch it |
| The rule is the RELATIVENESS, not the extension, `As of 2026-08-23` | the scan refused `solid-js` and a specifier ENDING in `.tsx`/`.jsx`, and `import { X } from './settings.island'` resolves to `./settings.island.tsx` under Bun — so the guard answered PURE for a file that drags Solid into a browser-free process, which is worse than no guard. Every RELATIVE runtime specifier is refused now (`IslandStatesSiblingImportError`), because `./helpers` reaches the component one hop further on and this scanner reads ONE file's text. `.json` is the one exemption: a JSON module has no imports, so it is the single relative target whose graph needs no following. That rule needs no copy of `ISLAND_EXTENSION` either, which is the row below still holding |
| `import type` is not an import, and it is the one way to name the component | `verbatimModuleSyntax` erases a statement that BEGINS `import type` / `export type` — proved against Bun in `island-states-pure.test.ts`, which writes the pair to disk and asserts the sibling never evaluated, because the whole exemption rests on it. `examples/dummy`'s states file types its props that way and the rule may never refuse it. The other direction is the one that would leave the hole open: `import { type X } from './y'` is emitted as `import {} from './y'` and DOES evaluate `./y`, so an inline modifier is a runtime edge and is refused. Both directions are pinned |
| Unreadable is not pure | a computed specifier — ``import(`./${name}.island`)``, `require(SPEC)` — is refused as `IslandStatesOpaqueImportError` rather than passed. "A file it cannot read is pure" was this scanner's stated totality and it is the same optimism the extensionless case shipped with |
| What the scan does NOT follow, stated rather than silent | a BARE specifier other than `solid-js` (`@ultimat3/ui` re-exports Solid components and is not refused — a package list here would be the drift a list always is), an ABSOLUTE path specifier (`packages/cli`'s own test tree and this package's guard test both import the barrel by absolute path, which is the only way to reach it from a scratch directory with no `node_modules`), and a specifier inside a string LITERAL, which is read as an import. The first two are holes; the third is a false refusal, and the safe direction of the two |
| Props are JSON or they are refused | they ride `data-x-props`, which `@ultimat3/render`'s `emitIslandProps` `JSON.stringify`s, so anything else is a prop the component never receives. `jsonFault` is stricter than `JSON.stringify` in exactly the three places that DEGRADE rather than throw: `undefined` disappears, a non-finite number becomes `null`, and a `Date` becomes a string that no longer answers `.getTime()` |
| The clock is pinned in the vocabulary, zone included | `timeZone` defaults to `ISLAND_SHOT_TIME_ZONE` (`UTC`) and `now` to this package's own `DEFAULT_NOW`, and both ride onto every `IslandShotTarget`. A harness that freezes the instant and leaves the ZONE ambient photographs `12:00` on one machine and `14:00` on the next; the review diff then reports a component change that never happened |
| Loose in, strict out | `findIslandStates` resolves `Settings`, `settings`, `settings.island.tsx` and the full path to one manifest, and refuses a name nothing answers to by listing EVERY valid one — a typo and an island whose states were never declared are one symptom and two edits. It is the only refusal in the vocabulary: `parseIslandAddress` falls back on an unknown theme instead, because a page that renders an error over a typo turns a mistyped address into a screenshot of the framework |
| The disk check is not in `defineIslandStates` | a declaration evaluates wherever it is imported from, so a rule that reads the filesystem at import time fails on the cwd rather than on the path. `assertIslandFiles(manifests, root)` is separate and belongs to whoever knows a root — the guard test, and the command |
| The island EXTENSION is not restated here | `.island.tsx` is `@ultimat3/render`'s `ISLAND_EXTENSION` and `render` is not a dependency of this package. A manifest's `name` is therefore the island basename up to its FIRST dot, which needs no copy of that constant — and the shot directory is that name, so two islands sharing a basename are `X_TEST_ISLAND_STATES_AMBIGUOUS` rather than two sets of pictures in one folder |
| The chunk is imported from a temp FILE, `As of 2026-08-21` | `mkdtemp`ed on the FIRST mount and named by the chunk's SHA-256, so an edited island is a different module rather than a cache hit on the same path and no test leaves a `.mjs` behind in the app it just built. It was a `data:` URL until 2026-08-21 and that read better: `bun test --coverage` panics with `range end index N out of range for slice of length 4096` on `import()` of any `data:` module past ~4 kB, and an island chunk is 12-55 kB — so every island test dumped core in the per-package CI job while the root gate stayed green. Measured on Bun 1.4.0; `fixture-island.test.ts` pins the file form as a source rule, because the failure is invisible to a `bun test` without `--coverage` |
| The scratch directory is lazy and removed, `As of 2026-08-22` | `mkdtempSync` ran at MODULE scope and nothing removed it, so every process importing `@ultimat3/testing` at all — this module is on the `.` barrel, so `expect` alone did it — left one directory in `/tmp` forever. Created on the first `modulePathFor` and `rmSync`ed from `process.on('exit')`: the handler has to be synchronous, and it is per PROCESS while `MountedIsland`'s `Disposable` is per mount and is never reached by a mount that threw. `fixture-island-cleanup.test.ts` asserts both halves from a CHILD process, which is the only place either is observable |
| Attaching a node MOVES it | `appendChild`, `insertBefore` and `replaceChild` detach the node from its old parent first, and `removeChild` clears `parentNode` — as the DOM does, and as `reconcileArrays` requires: a `<For>` re-order calls `parentNode.insertBefore(child, ref)` on a child ALREADY in that parent (`solid-js/web`'s `web.js:155`), so an attach that only pushed left the node in BOTH positions and a five-row list reconciled to ten. A removal that left `parentNode` set was the same defect read backwards — `indexOf` answers -1, so the orphan's `nextSibling` was its old parent's FIRST child instead of `null`. `textContent = ''` detaches too; it opens every island's `mount` |
| Globals install all-or-nothing | `installGlobals` saves DESCRIPTORS, not values — a saved value cannot tell "no such global" from "a global holding `undefined`", and the teardown deleted both — and rolls the whole install back if one assignment throws. That rollback is the half with teeth: the install runs BEFORE `mountIsland`'s own `try`, so a getter-only own global among the caller's `globals` used to leave the fake `document` installed for the rest of the process |
| Which command shards | `bun test` is one process on one database, and that is still what a scaffolded app's `test` script runs. `x verify` DOES shard its parallel test steps, over `ULTIMATE_TEST_WORKER` and one database per worker; `live` and `e2e` stay serial because a replication slot is cluster-scoped and `e2e` has one built `dist/`. Say which command a claim is about |

## The frozen instant is screened, and so is the seed — `As of 2026-08-26`

`installDeterminism({ now })`, `setFrozenClock`, `frozenClock` and `advanceClock` all write ONE
module-level number, and `bun test` is one process: `new Date('yesterday').getTime()` is `NaN`, so
one unreadable instant makes `Date.now()` answer `NaN` and `new Date()` answer `Invalid Date` for
every file after it, where every `expiresAt > Date.now()` in the framework reads false and no
assertion anywhere names the clock. Nothing repairs it either — `NaN + ms` is `NaN`, so
`advanceClock` only carries it forward, which is why that required parameter is screened too. All
four go through one `instantMs`, and `defineIslandStates` already refused an unpinned `now` at
declaration (`isPinnedInstant`) — this is that rule where the clock is actually set.

**The seed is NOT a bound, and it is screened anyway — measured before deciding.**
`seededRandom` starts at `seed >>> 0`, so `NaN`, `±Infinity`, `0.5`, `-1` and `2 ** 32` all produce
the SAME sequence as `seed: 0`. A non-finite seed therefore does not make a run non-deterministic;
it silently makes it the seed-0 run, and the record of which seed produced it is false — in the
package whose promise is reproducibility. `preload.ts` already screened its own environment read by
hand (`Number.isFinite(seed) ? { seed } : {}`) while `harness.ts` passed an app's `seedValue`
straight through, which is the repair-in-another-file shape. What the screen does NOT claim: `>>>`
is modulo `2 ** 32`, so a seed above that still wraps onto another one.

`finiteOption`/`finiteCount` from `@ultimat3/core` are the one form; `determinism-bounds.test.ts`
holds both sides, restores the captured instant after EVERY case, and pins seed `0` as legal.
`retry.ts`'s budget was already screened, and `matcher-visible.ts` passes its `timeout`/`interval`
into that screen rather than growing a second one.

## The browser-backed e2e driver (moved here from `@ultimat3/cli` in 22.0.0)

It was in `@ultimat3/cli`, on the argument that the adapter joined `testing`'s `PageLike` to
`@ultimat3/scraping`'s browser and only `cli` could import both. That stopped being true when the
browser became RAW CDP (below): the driver needs `@ultimat3/core` and Bun, nothing else, so it
lives beside the `PageLike` it implements. `cli` imports it over the declared `cli -> testing` edge.

| File | Job |
|---|---|
| `e2e-driver.ts` | `installE2eDriver({ page, baseUrl })` — the ONE call an app's test preload makes. Registers `page` over its declaration and installs the `e2eTest` seam; returns the undo |
| `e2e-page.ts` | `PageLike` over four members of `ScrapePage`, declared structurally so a test stands one up in six lines |
| `e2e-locator.ts` | `LocatorLike` — a handle that resolves nothing until asked, one round trip per question |
| `e2e-selection.ts` | what a locator SELECTS, as data, and the one in-page expression that resolves it |
| `e2e-evaluate.ts` | the closure→string crossing, which is the only lossy edge in the adapter |
| `e2e-errors.ts` | one constructor per refusal |
| `e2e-dom-fixture.ts` | a document small enough to hold in a test and real enough to RUN the expressions above |
| `cdp-browser.ts` | the two doors: `openE2eBrowserIfAvailable()` (undefined when there is no browser) and `openE2eBrowser()` (refuses by name), and the close that undoes both halves |
| `cdp-launch.ts` | which Chrome, and starting it — the candidate list, the flags, the launch deadline and the one relaunch (one start is `cdp-launch-attempt.ts`) |
| `cdp-connection.ts` | CDP over a transport (the launched Chrome's pipe, a remote one's `WebSocket`): request framing, reply correlation by `id`, one-shot event waiters, the per-call deadline |
| `cdp-e2e-session.ts` | the BROWSER half, `E2eSession`: every target attached at browser level, a page and a shared or service worker, is PAUSED until its Network domain is on (a SharedWorker opens its socket at start-up); `newTab()`, `addInitScript()`, `offline()` for every page and worker including later ones, `setCookie()`, and, beside it, `deliverPush(session, { origin, data })` to a page's active service worker (`cdp-e2e-push.ts`). A page's own workers attach under it UNPAUSED — paused there, the emitted service worker never took control (measured, `e2e/service-worker.e2e.test.ts`) |
| `cdp-e2e-network-log.ts` | the log of the WebSockets (`sockets()`) and requests (`requests()`) the driver watched, in any realm, each once, however many sessions reported it. The driver's own offline probe is left out, and so is what a realm sent before it was watched: the list is at `requests()` in `cdp-e2e-session.ts` |
| `cdp-e2e-page.ts` | one TAB, `E2eTab`: `E2eBrowserPage`'s five methods plus `reload`, `waitFor`, `indexedDbNames`, `close`. `offline()` forwards to the session — the switch is browser-wide |
| `e2e-app.ts` | `startE2eApp({ root, mode: 'dev' \| 'serve', seed })`: reset + seed + spawn on a THROWAWAY `ULTIMATE_STATE_DIR` (database, disk, dev lock) and a free web AND metrics port, `/readyz`-gated, `stop()` removes the directory. Never the developer's `.x/pgdata`; two apps and an `x dev` coexist. Measured: `examples/dummy` up in ~12 s |
| `e2e-preload.ts` + `e2e-browser-handle.ts` | the `e2e` step's own preload: with `ULTIMATE_E2E_ROOT` set (`E2E_ROOT_ENV`, by `verify-e2e.ts`) it spawns that app on a throwaway database, opens ONE browser, `installE2eDriver`s its first tab, and publishes the whole `E2eBrowser` for `e2eBrowser()` and the app for `e2eApp()`; `e2eBaseUrl()` is a function answering the spawned app's origin, never an env var |
| `verify-e2e.ts` | `withE2eApp`: in an APP on a machine with Chrome, the `e2e` step spawns the app and runs the suite with `--preload e2e-preload.ts`. No browser or not an app: the suite runs exactly as before. Until this, no app ever installed a driver, so every `e2eTest` skipped and every `page` fixture refused |
| `cdp-errors.ts` | one constructor per way the browser half refuses |

**Absent by default, and that is a requirement rather than a state.** Nothing here runs until
`installE2eDriver` is called, so `hasE2eDriver()` still answers `false` and the gate's `e2e` step
still refuses instead of passing over a browser it does not have. This paragraph also said "CI has
no Chrome" until 2026-08-27, and that is false and was the reason issue #390's fourth requirement
— a real browser check — was recorded as out of reach: GitHub-hosted `ubuntu-latest` ships one at
`/usr/bin/google-chrome`, preinstalled, with no download step and no new dependency.

**The browser is RAW CDP — over its debugging pipe since 22.0.0, Bun's own `WebSocket` only for a remote one — and carries no dependency.**
`packages/scraping/src/cdp-port.ts` declares a ~25-method port because `ScrapePage` is a full
scraping surface and its intended implementation is `puppeteer-core`. `E2eBrowserPage` is FIVE
methods, and CDP's wire format is one JSON object with an `id` — so the whole thing an e2e driver
needs is four small modules, which is why `x test e2e` needs nothing installed that `bun install`
did not already put there. `x shot` and the dev MCP server's `ui.*` tools launch on the same
`launchChrome` since 22.0.0 (`packages/cli/src/cdp-shot-driver.ts`), with a page surface of their
own over this package's `CdpConnection` — so there is one launcher and one wire, and no browser
library anywhere in the tree outside `@ultimat3/scraping`.

**A CDP event listener is handed the event's `sessionId`** (`CdpEventListener`), because a
subscriber that owns ONE page must ignore the frames every other attached target sends — a remote
browser carries other people's pages. `e2e/cdp-browser.e2e.test.ts` drives a real Chrome against a real
`Bun.serve` and asserts all five methods; `openE2eBrowserIfAvailable()` answering `undefined` is
what makes it a SKIP on a laptop without one rather than a red step.

**The load EVENT is the completion signal, never `Page.navigate`'s reply.** Measured on Chrome 150:
a navigation that swaps the render process — `about:blank` → `http://localhost:<port>/`, the most
ordinary one there is — loads the page, hits the server and answers a later `Runtime.evaluate` from
the new document, and the navigate frame **never comes back at all**. A driver that awaited the
reply waited out its full deadline on every first navigation. So `cdpConnect().once()` registers a
`Page.loadEventFired` waiter BEFORE the send, and the reply is raced against it — still read, but
for `errorText`, which is the one place a refused navigation is named, and for `loaderId`, which
tells a new document (it has one) from a fragment jump inside the page on screen (none). A reply
that names a new document is then awaited on that same waiter before `settle()`, and so is a reply
that never came back at all: a dropped frame cannot say which it was, and the swap that drops it is
the navigation that does fire a load. Only a fragment jump skips that waiter, because it fires no
load event; it still runs `settle()`, which waits on a document that is itself still loading. No load
inside the budget is a slow page, the app's business, once something committed: the frame
(`Page.getFrameTree`'s `loaderId`) holds the document the reply named, or, when the reply was dropped
and named none, a loader other than the one read just BEFORE the send (pipelined, so no wait). A
frame still on the old document throws, since settling there would pass on the page being left: the
dropped reply's own rejection, else `X_CDP_TIMEOUT`. A reply still out when the waiter gives up is
waited out too, and its `errorText` thrown.

**A CDP call is deadlined and a close settles every call in flight.** Without that, a suite whose
browser died waits out one full deadline per call and reports a timeout, where the true fault is a
dead browser. The four codes are four repairs, which is why they are not one:
`X_CDP_BROWSER_MISSING` (install one), `X_CDP_LAUNCH_FAILED` (read the browser's own stderr, which
the cause carries), `X_CDP_CALL_FAILED` (look at the page), `X_CDP_TIMEOUT` (raise the deadline).

**`evaluate` is the edge that cannot be lossless.** `PageLike.evaluate` takes a closure and every
browser port in this framework takes a string, so what crosses is `Function.prototype.toString()`
and nothing else. A zero-parameter closure naming only page globals is supported; a native or bound
function, a declared parameter and a method shorthand are refused STATICALLY, before a byte leaves;
a binding the page does not have comes back named, from the page's own `ReferenceError`. Measured on
Bun 1.3.14 and 1.4.0 alike — re-measured on both when the repo moved back to the 1.3 series, because a version-stamped claim that names one runtime is unread evidence on the other — and load-bearing: **Bun's transpiler folds `wanted === 3` to `!0` before `toString()` ever
runs**, so a captured PRIMITIVE can vanish from the source and never fail at all, while a captured
reference always survives as its name. No static rule in this process can see the difference — which
is why the refusal is raised from the page's answer rather than from a scan of the source.

**One of `E2eFixtures`' four members still refuses, and it is the one that is not a port gap.**
`update()` needs a second build served under a new immutable build id, which is a fact about the
SERVER, and no page port has ever been able to speak for one. `offline()`/`online()` FORWARD — to
`E2eBrowserPage.offline`, which `cdp-e2e-page.ts` implements as
`Network.emulateNetworkConditions` and `@ultimat3/scraping` implements through
`CdpPageLike.setOfflineMode`. They refused until 2026-08-27 on a reason the tree contradicted on
the day it was written. A fixture that silently no-opped would make the assertion after it read as
proof — `offline()` followed by "the fallback rendered" is the app's ONLINE page passing an offline
test — so an `E2eBrowserPage` that declares no `offline` still gets the refusal, now naming the
method the double is missing rather than a capability the framework does not have.

## The e2e driver, in brief (moved 2026-10-01)

Moved verbatim out of `packages/testing/CLAUDE.md`, which sat 97 bytes under its 24 KB cap.

**Raw CDP over Bun, no dependency.** A launched Chrome is driven over its debugging PIPE
(`cdp-pipe.ts`); a remote one over Bun's `WebSocket` (`cdpConnect`). `x shot` and the dev MCP
server's `ui.*` tools launch on the same `launchChrome` since 22.0.0
(`packages/cli/src/cdp-shot-driver.ts`) — one launcher, one wire. A CDP event listener is handed
the event's `sessionId` (`CdpEventListener`), so a subscriber owning one page ignores the rest.

**The load EVENT is the completion signal, never `Page.navigate`'s reply** — Chrome drops the reply
when a navigation swaps the render process. The waiter goes up before the send; the reply is read
for `errorText` and for `loaderId` — a reply naming a new document (it has a `loaderId`) is awaited
on the waiter already up, a reply that never arrived is awaited too (a dropped frame is no evidence
of a fragment jump), and only one with no `loaderId` is a fragment jump: it skips the waiter and
still runs `settle()`. No load in the budget with the named document uncommitted is `X_CDP_TIMEOUT`.

**Every call is deadlined, and a close settles every call in flight.** Four codes, four repairs:
`X_CDP_BROWSER_MISSING` (install one), `X_CDP_LAUNCH_FAILED` (read its stderr, in the cause),
`X_CDP_CALL_FAILED` (look at the page), `X_CDP_TIMEOUT` (raise the deadline).

**`evaluate` is the lossy edge.** Only `Function.prototype.toString()` crosses: a zero-parameter
closure over page globals works; native, bound, parameterised and method-shorthand closures are
refused statically; a missing binding comes back named from the page's own `ReferenceError`.

**`update()` still refuses** — a second build under a new build id is a SERVER fact no page port
can speak for. `offline()`/`online()` forward to `E2eBrowserPage.offline`.

## The launch deadline, the one relaunch and the group reap — `As of 2026-10-02`

**What happened.** `scaffold-smoke (demoapp)`, run 37007059251 attempt 1: `X_CDP_LAUNCH_FAILED`
quoting three D-Bus lines. Those lines are start-up noise — a healthy Chrome 150 prints them
100-240 ms after spawn and answers at ~250 ms — so the browser was still STARTING when it was
killed. The launcher had given the first call the per-call deadline (30 s).

| Measured | Value |
|---|---|
| `e2e` step, warm (second pass of a job) | 5.5-8.8 s |
| `e2e` step, cold first launch, 11 green jobs | 12.6-27.7 s — 5-19 s over warm |
| the red job | 38.9 s: a warm step + 30 s + the 1 s exit wait, and the test never ran |
| Chrome 3 s late against a 2.8 s deadline, locally | the same cause, the same three lines |

**The wire.** Since 22.0.0 a launched Chrome is driven over `--remote-debugging-pipe`
(`cdp-pipe.ts`); there is no `DevTools listening` line and nothing is parsed off stderr. The first
answer to `Browser.getVersion` is readiness. `X_CDP_LAUNCH_FAILED`'s title still says "announced a
DevTools endpoint" because a shipped title does not move.

**The launch deadline is its own number.** `LAUNCH_TIMEOUT_MS` = 60 s: twice what the red job
exceeded, three times the worst green cold penalty. `launchTimeoutMs` defaults to the larger of it
and `timeoutMs`. Finite, and paid only by a browser alive and silent — one that exits closes its
pipe and fails at once.

**One relaunch, never a loop.** `LAUNCH_ATTEMPTS` = 2. A process start is the one step whose
failure can be the machine's, and the second start of a cold binary is warm. The first is reaped
before the second exists; a process that outlives SIGKILL gets no relaunch. Two unanswered starts
are one error carrying both: `deadline` or `closed`, the exit code, each start's own stderr.

**The group reap.** Chrome's network process outlives the browser process and flushes into the
profile, re-creating a directory removed a moment before: 6 of 30 and 12 of 30 closes left one
behind (Chrome 150), and one developer box held 2827 of them. Chrome now starts in its own process
group (`detached: true`); the reap kills the group, waits for it to be EMPTY (signal 0 → `ESRCH`),
then removes the profile — 0 of 30, twice. Chrome still ends with its parent: it exits when its
fd 3 closes.

**One `close()`, awaited.** `LaunchedBrowser.close()` and `E2eBrowser.close()` return a promise
that settles when the reap has finished; the synchronous `close()` and the optional `closed()`
beside it are gone. Every caller was already in an async hook, and the synchronous one was the
leak: it removed the profile before the processes writing to it were gone. `x shot` awaits it too
(`cdp-shot-driver.ts`), because the process exits after the last picture.

## The unanswered call that names its cause, and the cable put back — `As of 2026-10-02`

Run 37025330024, attempt 1: `offline-feed.e2e.test.ts`'s stale-build test failed `X_CDP_TIMEOUT` —
one `Runtime.evaluate` unanswered for 30 s, right after the app restarted. Not reproduced: 0 of 30
plain runs, 0 of 25 on two starved cores. The error said "did not answer" and nothing else, so the
cause is still unknown. What changed is what the NEXT one says, and three things found on the way.

| What | Before | Now |
|---|---|---|
| `X_CDP_TIMEOUT` | the method and the deadline | `meta.reading`: `target-gone` · `lost-in-transport` · `no-answer`, with the frames that arrived since the call (count, last 8), the frames dropped as unparseable, the transport's state, the target's fate, the navigations since (`cdp-wire-watch.ts`) |
| an unparseable frame | dropped in silence | dropped and COUNTED — the call whose reply it was says so at its deadline |
| the dummy's `network` fixture | sync `[Symbol.dispose]`, `void session.offline(false)` | `[Symbol.asyncDispose]`, awaited by `runWithFixtures` |
| a refused init-script removal | skipped the restore, dropped the page from the set | restore still attempted, page kept, `X_CDP_CALL_FAILED` surfaced |
| the e2e app's port | whatever the OS handed out | never one Chromium refuses (`free-port.ts`) |
| the stale-build assertion | `toBeVisible()`, 5 s of looks | the banner's insertion awaited in the page |

**The cable.** Traced: the next test's `Page.navigate` went out between the restore's round trips —
three worker sessions still cut, the `navigator.onLine` override still registered, its removal then
answered `Script not found`. The stale-build document read `navigator.onLine === false` in 9 of 15
runs; 0 of 25 with the awaited teardown.

**The port.** A box whose ephemeral range starts at 1024 was handed 4045; all six tests of that
run failed `net::ERR_UNSAFE_PORT` (1 of 25). CI's default range starts above every refused port.

**The budget.** After a restart the banner waits on the sync socket's reconnect backoff: up to
3.3 s of the 5 s budget after a 3.5 s restart, and the next gap is 6.4 s. The test now awaits the
banner as an event, bounded only by the per-call deadline — which now explains itself.

## Moved out 2026-11-03 (plan 101 wave 2, the `CLAUDE.md` ceiling)

Verbatim from [`packages/testing/CLAUDE.md`](../../packages/testing/CLAUDE.md), which keeps each rule's first sentence and points here.

### @ultimat3/testing — boundary

| | |
|---|---|
| A `runJobs` pass is a real worker's `tick()` | `fixture-jobs.ts` builds an unstarted `jobWorker` per pass, so admission runs: `concurrency` waits and `whenBusy: 'fail'` refuses (`X_JOB_KEY_BUSY`) exactly as in a fleet. Never `executeJob` on a bare `claim()`. The lease and slot renew every 1 ms of TEST time (`RENEW_MS`, `frozen-scheduler.ts` on `onClockMoved`), never on a wall-clock interval: cancel, `clock.advance(1)`, and the body hears `X_JOB_LEASE_LOST` — no hand-built worker |

### @ultimat3/testing — boundary

| | |
|---|---|
| The seal key is a test process's, and nobody's export | `test-seal-key.ts`: installed by the preload only when `NODE_ENV === 'test'` and neither `ULTIMATE_SECRETS_KEY` nor `.secrets.key` exists; `startE2eApp` hands it to the child by VALUE (`testSealKeyEnv`): a spawned server must never install one. The constant is module-private and off the barrel (`test-seal-key.test.ts`). Never loosen the `NODE_ENV` check: the key is public |

### @ultimat3/testing — boundary

| | |
|---|---|
| A page test RENDERS, with no cast | `render-view.ts`: `renderRoute(module, { url, actor })` resolves `load` once and hands `meta` and the page that one object, as every render mode does; `renderView(Component, props)` is one component. `@ultimat3/render` is imported inside both, never at module scope: a tier-0 test imports this barrel |

### @ultimat3/testing — boundary

| | |
|---|---|
| A matcher that may throw a coded error MUST NOT be `async` | bun REPLACES an `async` matcher's thrown error with `returned a promise that rejected`, so code, cause and fix are gone. A synchronous prologue validates the receiver, then a promise is returned; `matcher-receiver.test.ts` pins all four |

### @ultimat3/testing — boundary

| | |
|---|---|
| `toEqualRow` never prints a server-only value | `matcher-row.ts` compares every OWN property (`toEqual` cannot see a `.sealed()` column — empty diff). A non-enumerable property that differs is NAMED; its value and its length stay out of the message, which lands in CI logs |

### @ultimat3/testing — boundary

| | |
|---|---|
| `network` is THIS process's fetch, and an e2e page is not in this process | `network.offline()` beside `page` is a no-op on the browser. `E2eFixtures.offline()` is the browser-side spelling and forwards to `E2eBrowserPage.offline()`; a page port with none refuses by name |

### @ultimat3/testing — boundary

| | |
|---|---|
| The micro-DOM is the fixture's, once **for islands** | `island-dom.ts`. `packages/ui/src/fake-dom-fixture.ts` is a second one for keyboard code, and `ui -> testing` is upward: not a copy to collapse. `bun test` has no DOM and no DOM library may be added |

## Moved out 2026-11-05 (plan 101 wave 6b, the `CLAUDE.md` ceiling)

Verbatim from [`packages/testing/CLAUDE.md`](../../packages/testing/CLAUDE.md), which keeps them as one row, "The micro-DOM records and does not pretend".

| | |
|---|---|
| `style` and `classList` RECORD | `FakeStyle` is one declaration map behind all four spellings compiled Solid uses (static attribute, `setProperty`, `cssText`, `removeAttribute`), so a test can assert the component set `--form-gap` |
| `classList` is the class attribute | not a list of its own, so `classList.toggle` (compiled inline from `classList={{ … }}`) and `className` never answer one element two ways |
| A `document` listener is the documentElement's | no bubbling: `document.addEventListener` registers on `documentElement`, and `fire(mounted.documentElement, 'keydown', …)` drives it. Every listener per type runs; removal is by function identity |
| `querySelector` skips `this` | descendants only, as the DOM's does. Matching the element it is called on made a host `<div>` answer `find('div')` with the container the test built rather than the markup the island rendered |
| The box is 0 until a test writes it | `clientHeight`, `scrollTop`, `scrollHeight` and the rest are writable numbers, default 0; `getBoundingClientRect()` derives from the offset box |
| `ResizeObserver` records and never fires on its own | `island-observers.ts`, one registry PER DOCUMENT. |
| Attaching a node MOVES it | `appendChild`, `insertBefore`, `replaceChild` detach it from its old parent first; `removeChild` clears `parentNode` |

## Moved out 2026-11-06 (plan 101 wave 7, the crash proof's row)

Verbatim from [`packages/testing/CLAUDE.md`](../../packages/testing/CLAUDE.md), the registry leak guard's row.

| | |
|---|---|
| The baseline is not a hook | measured on Bun 1.3.14 the order is onLoad → module eval → file `beforeAll` → describe `beforeAll` → preload `beforeEach`, so a preload hook cannot sample before the file's own `beforeAll` |

## Moved out for plan 101's wave 9 (`As of 2026-11-06`)

Verbatim from [`packages/testing/CLAUDE.md`](../../packages/testing/CLAUDE.md), which keeps each rule in one line and points here.

### Deps (why `entity` is reached at all)

`entity` serves two calls, the
tenant witness and `nPlusOne()`: the strict fixture reports `x dev`'s error, with the `fix:` the schema's
own relations spell — a second N+1 code here would be a second answer to one condition. Its one
static import: `registry-isolation.ts`, own entry point, off the barrel.

### Slot, not prototype

| Slot, not prototype | the brand is cross-realm on purpose: `instanceof RealDate` misses a `node:vm` or worker Date, and `Object.prototype.toString` is spoofable by `Symbol.toStringTag: 'Date'`. Only the slot is both |

### The budget is counted in LOOKS / A FIXED interval

| The budget is counted in LOOKS, not milliseconds | this package freezes `Date.now()`, so a deadline computed from the clock never expires and the loop spins forever. `attemptsFor(budget)` is `1 + floor(timeout / interval)` |
| A FIXED interval, and never a curve | doubling the gap makes the last look land long after the state changed, and the caller's deadline is the contract. |

### Wrong receiver throws / message thunk

| Wrong receiver throws, wrong value returns | a matcher handed a page where a locator belongs is not FALSE, it is unanswerable — `pass: false` would read as "the element was hidden". A wrong-shaped receiver is a coded throw |
| A matcher MESSAGE is a thunk, and never `JSON.stringify` | `result(pass, () => …)` — `expect.extend` reads `message()` only on the wrong verdict, and the string used to be built EAGERLY. |

### Permissions are still REPLACED at a file boundary

| Permissions are still REPLACED at a file boundary, and it is measured | an app's `definePermissions()` reached only by a dynamic `loadApp()` is dropped at that file's boundary exactly as catalogs were; the union rule would leak `permissions.test.ts`'s declarations into every later file. Open, its own piece of work (history) |

### The browser-backed e2e driver (why it moved)

It was in `@ultimat3/cli`, on the argument that the adapter joined `testing`'s `PageLike` to
`@ultimat3/scraping`'s browser and only `cli` could import both. That stopped being true when the
browser became RAW CDP (below): the driver needs `@ultimat3/core` and Bun, nothing else, so it
lives beside the `PageLike` it implements. `cli` imports it over the declared `cli -> testing` edge.

### The island fixture's whole-chain proof

The whole-chain proof — real Babel, real Solid, a real island —
is `examples/dummy/apps/web/app/settings/settings.island.test.ts`; `fixture-island.test.ts` pins
this package's own contract against modules written in the idiom `babel-preset-solid` emits, with
no bundler, because a test here cannot import one.

Moved from the package `CLAUDE.md` 2026-11-08 (the ceiling), verbatim: `fixture-island.ts`,
`island-dom.ts`, `island-selector.ts` and `island-observers.ts` are on `.` and import
`@ultimat3/core` and nothing else, so they cost a tier-0 test nothing.

### An island needs a BUILDER, not an import

| An island needs a BUILDER, not an import | `buildIslands` is `@ultimat3/cli`'s and both packages are tier 5; the one declared edge is `cli → testing`, so the reverse is a `bun run boundaries` failure. |

### The disk check is not in `defineIslandStates`

| The disk check is not in `defineIslandStates` | a declaration evaluates wherever it is imported from, so a rule that reads the filesystem at import time fails on the cwd rather than on the path. |

### The island EXTENSION is not restated here

| The island EXTENSION is not restated here | `.island.tsx` is `@ultimat3/render`'s `ISLAND_EXTENSION` and `render` is not a dependency of this package. |

### Props are JSON or they are refused

| they ride `data-x-props`, which `@ultimat3/render`'s `emitIslandProps` `JSON.stringify`s, so anything else is a prop the component never receives. |

### Unreadable is not pure

| Unreadable is not pure | a computed specifier — ``import(`./${name}.island`)``, `require(SPEC)` — is refused as `IslandStatesOpaqueImportError` rather than passed. |

### Guarded state is boot state / Filled and CLEARED

| Guarded state is boot state | only the two registries whose honest invariant is "clean when the file ends" — `declareTags` and `registerTier` are boot installs. |
| Filled and CLEARED are different questions | and the row above answers only the first. "Idiomatic to leave filled" is about the leak REPORT |

### `subscribe` (the four rows)

| `subscribe` is a whole `sync` node | `live-node.ts` assembles what `x dev --role sync` assembles minus the listener — real `LiveQueryRegistry`, real `liveQueryDefinition` bridge, real per-subscriber gate, real cursor |
| What `subscribe` does NOT hold | a client store, an offline queue or a rebase log — so `feed.local()` answers `undefined` rather than the server row. |
| Draining is a macrotask yield | `message` runs in a floating async task, so `settled()` yields with `setImmediate` until the frame count stops moving |
| A lone subscriber cannot resume | the retained window is the registry's ENTRY and the entry is dropped when its last subscriber goes, so a reconnect with nobody else holding it re-snapshots |

### One threshold, one error / Strict is opt-in

A fixture nobody names is a fixture nobody built, so there is no `strict: true` and no suite-wide switch |
| One threshold, one error | `N_PLUS_ONE_THRESHOLD` and `nPlusOne()` are `@ultimat3/entity`'s. A copy here would fail a different loop than the one `x dev` warns about |

### A mount imports from its own temp DIRECTORY

| A mount imports from its own temp DIRECTORY | `island-scratch.ts`: per mount (identical chunks stay two modules); removed on dispose, at the file boundary and in the run's `afterAll` — `exit` never fires under `bun test`. Never a `data:` URL (coverage panics past ~4 kB) |

### The frozen instant and the seed are screened

`installDeterminism({ now })`, `setFrozenClock`, `withFrozenClock` and `advanceClock` go through one
`instantMs`: an unreadable instant would make `Date.now()` answer `NaN` for every later file. The
seed is screened too — `seed >>> 0` maps `NaN`, `0.5` and `2 ** 32` onto seed 0 silently.
`finiteOption`/`finiteCount` from `@ultimat3/core` are the one form; `determinism-bounds.test.ts`
holds both sides.

### One `mockFetch` (the cassette clause, now its own row)

`cassette()`: a file of its routes; records by hand, never in `CI`, secret-scanned |

### The seal key is a test process's

; `startE2eApp` hands it to the child by VALUE, and `x exercise` (a test process on a scratch database) to itself through `testSealKeyEnv`. Full rule: `docs/history/testing.md` |

### `cdp-e2e-session.ts`

: every target attached at browser level, a page and a shared or service worker, is PAUSED until its Network domain is on (a SharedWorker opens its socket at start-up) |

### `e2e-app.ts`

: reset + seed + spawn on a THROWAWAY `ULTIMATE_STATE_DIR` and free ports a browser opens (`free-port.ts`), `/readyz`-gated, spawned through the app's own `@ultimat3/cli` bin (`xBin`); `stop()` removes the directory |

### Loose in, strict out

`findIslandStates` resolves `Settings`, `settings`, `settings.island.tsx` and the full path to one manifest, and refuses a name nothing answers to by listing EVERY valid one |

### A11y on raw tabs

`e2e-a11y-tabs.ts` audits every raw tab too: checked after each `goto`/`reload` and at the test's end
from the preload's `afterEach`. The full AX tree is read only in `cdp-e2e-page.ts` (`FULL_AX_TREE`, a
convention). Exceptions are `allowA11y([{ role, selector, because }])`, never a switch.

## A Worker-backed promise is settled by hand

Moved out of [`packages/testing/CLAUDE.md`](../../packages/testing/CLAUDE.md) for its size pin,
`As of 2026-12-08`. Bun 1.4.4: once a test has awaited one Worker reply,
`expect(p).rejects`/`.resolves` wait for the next one without ever delivering it, and the file
hangs until killed (an image transform runs on core's raster Worker). So the promise is settled
by hand — `expect(await p.then(() => 'passed', () => 'refused')).toBe('refused')`. Repro and fix:
`image-transform-conformance.test.ts`.

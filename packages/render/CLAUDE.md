# @ultimat3/render — boundary

Owns: the `route` primitive, the four render modes, the route table, the surface boundary,
islands + budgets, hydration directives, `<head>` merge, **the server JSX runtime and the two Bun
loaders that make an app's `.tsx` and `.scss` runnable**.
A row marked `†` has its full text in [`docs/history/render-rules.md`](../../docs/history/render-rules.md).

**Entry points**: `"."`, `"./server"`, `"./client"`, `"./navigation"`, and `"./adapter"` (`adapter.ts`, the
`isrStore` port's TYPES — `IsrStore` and its entry shapes; no installer: `@ultimat3/cli` reads
`runtime.ts`'s `isrStore`). `"."` and `"./server"` disjoint. `"."` (`index.ts`) is the CLIENT half and bundles for the browser;
`"./server"` (`server.ts`) is the build-time half — `css-modules`, `module-loader`, `render-html`,
`render-isr`, `render-ssr`, `render-static`, `render-stream` — and does not (`css-modules.ts` needs
`node:url`, which a browser build cannot link; no `sideEffects` value repairs that). Never re-export
a name from both barrels: `index.test.ts` asserts the empty name intersection and that `index.ts`'s
runtime import graph reaches none of those seven modules; `scripts/browser-barrel.test.ts` holds
the end property. **`"./client"` (`client.ts`) is THE browser entry** for what an island calls
(`navigate`, `refresh`, `openModal`, `closeModal`, the modal refusal, the three event names,
`mountOver` — an island's mount that restores the server markup on a render throw): its
graph never reaches `errors.ts` (the barrel's `sideEffects` keeps that table in every chunk), held
by `client-bundle.test.ts`. A name there stays on `.` too (additive); a refusal it can construct
lives in its own module over `@ultimat3/core/page`'s `UltimateError` (`navigation-errors.ts`) and
`errors.ts` re-exports it — one class, never two.

`island()` is a **factory over the route's own `hydrate`**, not a ninth primitive and not a second
render mode. It adds no key to `defineRoute`.

Tier 4. May import tiers 0–3: `core`, `schema`, `i18n`, `money`, `time`, `cache`, `seo`,
`entity`, `policy`, `http`, `action`, `query`. **Never** `pwa`, `mcp`, `ai`, `manifest`, `ui` — all
tier 4, so sideways. This package sits above its floor of 2 so `render → pwa` stays refused, and
`ui` is held level with it so `render → ui` stays refused (`FLOOR_ABOVE` in `scripts/lib/tiers.ts`;
axiom 6). Never `cli` (upward).

| Rule | Detail |
|---|---|
| `offline`, `meta` | required by `RouteDefinition`. Never make them optional. |
| `hydrate` | optional, **derived from `island()`** — `'interaction'` when the module declared one, `'never'` when not. Declaring it still wins and is the only way to reach `idle` / `visible`. Never give an island its own strategy: `RouteDescriptor.hydrate` is read by `sw.js`, the web manifest and `x routes`. |
| `defineRoute` shape | the route declaration keys (`cache`, `ssr` only, is the tenth; `post`, an action's export name bound to `POST` at the page URL, the eleventh — never on `static`, `X_ROUTE_POST_INVALID`; the CLI mounts it and refuses an unregistered name at boot; `navigation`, the twelfth — `route-navigation.ts`, read only through `navigationModeOf`/`navigationPrefetches`; refused off a `navigation.client` surface at boot, `X_ROUTE_NAVIGATION_INVALID`). `modalReserve` holds a modal's loading height; new route *metadata* goes inside `meta`. |
| `load` | optional, and the ONE server-side data seam. Resolved once per render by `routeDataFor()` and handed to **both** `meta` and the page component. Absent `load`, the context IS the data (`{ params, url }`). |
| `load` is required when the context cannot supply the data | `LoadRequirement<TData>` in `defineRoute`'s parameter. `RouteContext` is a type ALIAS on purpose — only an alias carries the implicit index signature that makes it a `RouteData`. |
| A loader's own error | rethrown only when `isUltimateError` says so (core's brand), never a `code` property and never `instanceof UltimateError` — a tier-0 error is branded, not a subclass. Everything else is `X_ROUTE_LOAD_FAILED`. |
| A loader's own STATUS | `withStatus(status, data)` (`route-status.ts`) — the ONE way a page answers 404/410/503; `routeStatusOf(data)` reads it; a 3xx is `X_ROUTE_STATUS_INVALID` † |
| Type claims | `type-pins.tsx`, never a `.test.ts` — `tsconfig.json` excludes tests. `.tsx` so the island-as-JSX claim is checked against the JSX an author writes. |
| Descriptor `meta` / `load` | always `(x) => Promise<…>`. Authors may declare either sync; consumers never branch. |
| Descriptor `budget` | always an object, `{}` when undeclared. `budget.js === undefined` is the site/ hydration failure. |
| `RouteBudget` keys | **`js` only, PROJECTED as `budgetJs`** — `lcp` went with `budgetLcp`, measured by nothing. `assertModeInvariants` refuses any other key that arrives by a cast (`X_ROUTE_MODE_INVALID`); `type-pins.tsx` derives the allowed set from `RouteDescriptor`'s `budget*` keys, so an unprojected key is a build error; `scripts/declaration-readers.ts` finds the class across every declaration. |
| No `describe()` on a route | `describePages()` is the one route list. |
| Mode invariants | `modes.ts` only; never inline a mode check in a render-\* file. **Four modes, and every one renders the route's component.** A fifth mode has to name the function that renders it. |
| Island declaration | `island({ src })` — a **specifier**, never an import, so a `static` page's graph cannot grow the island's dependencies. Never add an overload that takes a component. |
| Island filename | `*.island.tsx`, `ISLAND_EXTENSION` — one spelling. Never widen it. |
| Island timing | the route's `hydrate` and nothing else. `hydrate: 'never'` + an island, or an `island()` call below the `defineRoute` that drains it, is `X_ISLAND_NOT_HYDRATED`; `islandNeverDrained(spec)` tells the two causes apart so the `fix:` names exactly one edit. |
| Island node shape | a **branded array** (`IslandNode extends Array<never>`); every walker tests `isIslandNode` BEFORE `Array.isArray`. Solid's `JSX.Element` is an unaugmentable alias whose only object member is `ArrayElement`. Never import solid's union. The brands `JSX_NODE`, `ISLAND_NODE`, `HOLE_NODE` are `@ultimat3/core/render-node`'s, imported by `jsx.ts`, `island.ts` and `hole.ts` (`hole.test.ts`) |
| Island declaration order | `island()` above `defineRoute`, drained by it (`drainDeclaredIslands`), reachable from `./island` and never from `src/index.ts`. Per MODULE (evaluated once), unlike the per-render collector. A rooted `src` (`~/apps/…`, a shared frame's) is never drained. |
| Derived budget | `registry.ts`, from the surface: `site/` → `20kb`, `app/` → `34kb` (`DEFAULT_ISLAND_JS_BYTES` above `jsBaselineBytes`), calibrated on a Solid island. A declared `budget.js` wins; a `'never'` route gets none. |
| `RouteEntry.islands` | filled from `config.islands` at registration and nothing else — `RegisterRouteInput` has no `islands` key. |
| Island props | declared, JSON-safe, under `ISLAND_PROPS_MAX_BYTES` (16 KiB; the doc comment carries the arithmetic) — `island-props.ts` is the one gate, a structural walk, never a `JSON.stringify` round trip. Over the cap the cause names the heaviest props and the fix names the endpoint pattern, never "raise the cap". `X_ISLAND_PROPS_INVALID` has a row in `@ultimat3/http`'s table (500). |
| A prop lands via `Object.defineProperty` | never `out[key] = v` — `__proto__` (a real own key off `JSON.parse`) would run the prototype setter. |
| An attribute alias is a `Map` | never a record (`toString` resolved to a function). `MODE_SPECS[config.render]` is guarded by `Object.hasOwn` for the same reason. |
| An attribute NAME is validated too | `ATTRIBUTE_NAME` in `html.ts`, refused as `null`; `head-attributes.ts` prints through the same `attributePair`. One rule, never two † |
| Which attributes take a URL | `URL_BEARING_ATTRIBUTES` in `html.ts` — core's four plus `data`, `poster`, `ping`, `xlink:href`. `srcdoc` is refused outright (entity-decoded, then parsed as HTML). |
| Island collection | per render, `renderToHtml(tree, { islands })`. Never module-global and never on an ambient context. |
| A byte count in a message | `formatBytes` from `@ultimat3/core`, never a local one. |
| Island bytes | **not this package's**: `@ultimat3/cli`'s `packages/cli/src/budgets.ts` measures the EMITTED document and is the gate. What stays here is the budget grammar (`parseByteBudget`) and `defaultIslandBudget`. |
| The hydration runtime's CSP | `HYDRATE_RUNTIME_BODIES` — every inline body `hydrateRuntime` can emit, hashed by `@ultimat3/cli`'s `script-csp.ts`; `runtimeBody` is the one string served and hashed † |
| Island markup | the props `<script>` is emitted INSIDE the wrapper by `render-walk.ts`; an assembler only adds `hydrateRuntime(directives)`. `boot` reads `:scope>script[data-x-props]` first — an id repeats per render (page under a modal) — and by id only a script in no island's wrapper. |
| Island boot | `el.__x` holds the boot PROMISE, never a boolean. |
| Island mount markers | `data-x-mounted=""` when `mount()` resolved, `data-x-failed="<message>"` when it rejected, or `"404"`, the status, when the server refused the chunk — set by the runtime, never by `emitIslandAttributes`. The rejection handler RETHROWS. Prelude sizes `As of 2026-12-25`: `idle` 2,284, `visible` 1,526, `interaction` 2,193 B (what `DEFAULT_ISLAND_JS_BYTES` derives from). |
| What a person edited | the prelude marks a field on a TRUSTED `input`/`change` (`ISLAND_EDITED_PROPERTY`); `mountOver` carries a marked one alone. A value the browser restored on Back fires neither: never carried, never told to the island (`island-mount-state.test.ts`) |
| A runtime that calls `boot` | TERMINATES the chain: `idle`/`visible` end in `.catch(hush)`, `interaction` passes `off` as the rejection arm. `hydrate-runtime.test.ts` reds on an unhandled rejection. |
| `idle` replays too | `idle` and `interaction` share ONE `catchUp(el)` in `hydrate.ts` (capture listeners for `data-x-events`, default `click`; a queue; `aim`; one flush). A caught event wakes an `idle` island early; each event replays once. `hydrate-replay.test.ts`. |
| Where `interaction` replays | `aim(el, ev)`, never `ev.target` (`mount` detaches the pressed node). Fallback order: `docs/history/render.md`. `hydrate-replay.test.ts`. |
| A held island | `island-hold.ts`: `hold` on the collector, revealed together, never hidden for good. Full rule: `docs/history/render.md` |
| `idle`'s deadline | `IDLE_HYDRATE_TIMEOUT_MS`, interpolated INTO the runtime string and exported for `x shot`'s settle. |
| Route truth | `registry.ts`. Never a second route list and never a second matcher — `@ultimat3/http`'s trie (`stages.ts`) serves requests. `routeFor` is an exact-path `Map` lookup. |
| Route filename | `page.tsx` under `site/`/`app/` — `ROUTE_FILENAME`, keyed by `RouteSurface`. Anything else is `X_ROUTE_FILE_INVALID`, any file under `api/` or `shared/` included. |
| Mounted routes | `registerMountedRoutes(mount, routes)` (`mounted-routes.ts`): a package's routes with no surface file — described, never rendered here; a clash is `X_ROUTE_DUPLICATE` † |
| Registry input | descriptors only. `registerRoute` refuses a raw declaration with `X_ROUTE_UNNORMALIZED`; it fills in only the island budget. |
| Descriptors | `describePages()` stays JSON-safe, sorted by path, deterministic. |
| Every string order | `byCodeUnit` (`code-unit-order.ts`), never `localeCompare` (ICU default locale and collation version vary by machine). |
| Boundary | `surfaces.ts` throws; it never warns. Type-only edges are not violations. |
| Surface vocabulary | `SURFACES`/`Surface` are core's (`route-vocabulary.ts`); the `Surface` type is re-exported, `SURFACES` never (`X_HELPER_COPY`). `JsonValue` is schema's |
| Stream cancellation | the source has a `cancel()` and `write` is guarded on it; a disconnect aborts `StreamHole.resolve(signal)`. |
| ISR detach | `attach()`'s returned function clears the revalidator too — only if the slot is still its own (`installedRevalidator`). |
| "Is this a TTL?" has one reader | `parseTtlMs` in `duration.ts`, below `modes.ts` and `render-isr.ts`. |
| A build-time frame reads a throw with `renderThrowable` | `render-html.ts`, `render-static.ts`, `css-modules.ts`, `module-loader.ts`, `route-data.ts`. `bun run error-render` cannot see a value laundered through a local helper. |
| `X_ROUTE_LOAD_FAILED` computes its pathname BEFORE the try | `pathnameOf` never throws on a relative `ctx.url`. |
| The ISR key | `isrKey(url, locale, origin?)` — the path in http's `canonicalPath` spelling (no base path), the locale in the reserved `__x_locale` parameter, the request's origin in `__x_origin` when the app declares none, then the sorted DECLARED query. Stored per build: `render-isr-builds.ts`. Rule: `docs/history/render.md` |
| A bust that lands MID-render | fenced with `@ultimat3/cache`'s `sampleFence({ key, tags })`, taken before `render()` and asked before `store.set`. `edges.add` runs BEFORE the render. |
| ISR regeneration | `@ultimat3/core`'s `singleFlight`, `deadlineMs` = `regenerateDeadlineMs` (`DEFAULT_ISR_REGENERATE_DEADLINE_MS`, 30 s, no opt-out), `schedule` injectable. Past it the PATH is free; `latest` drops a late result once a newer run started. |
| The ISR controller | rules a to e in the header of `render-isr.ts`, a `describe` each in `render-isr-rules.test.ts`: a new wait, place or store call meets all five first. A bust is owed until the store confirms it (`render-isr-busts.ts`). Visitors: `visitorCalls`. |
| Which route a stored ISR path is | exact path first, else the MOST SPECIFIC pattern: `route-pattern.ts`'s `compilePattern` (never a second compiler), sorted on `CompiledPattern.specificity`. Never table order: `describePages()` sorts `*` before `:`. |
| `CompiledPattern.specificity` | the ONE ordering rule, read by ISR, `@ultimat3/cli`'s sitemap extras and `@ultimat3/admin`'s `adminRouteMatch`: `@ultimat3/core`'s `routeRank(path)` — the request trie's order as one integer, shared with `@ultimat3/pwa`'s worker rule order. Never a local rank. |
| `compilePattern`'s regex | a `*catch-all` owns its separator, `(?:/(.*))?`, so the bare prefix `static-path.ts` writes for an empty rest (`/docs`) matches; a literal segment is `@ultimat3/core`'s `literalSegmentPattern` (pwa's worker rules too): raw, or each character `encodeURIComponent` escapes as its escape, either hex case — a store key is `canonicalPath`'s, and `precios-españa` arrives as `precios-espa%C3%B1a`. A gratuitous escape (`%70osts`) is not owned since 31.40; no store key carries one. `route-pattern.test.ts`. |
| Marking a page stale | `IsrStore.markStale(path)` in place, never `set({ ...entry, stale: true })`. |
| ISR store bound | `memoryIsrStore()`: entries + bytes, LRU (`markStale` keeps place). Shared: `storageIsrStore`, write-then-verify fence, oldest write first. |
| A `RenderResult.status` | `finiteStatus(subject, status)` (`finite-status.ts`), 200–599 whole, at every site that takes one from a caller; `isRenderStatus` is the TOTAL read of a stored `IsrEntry.status`. The name carries `finite` so `bun run finite-bounds` recognises it. |
| `IsrEntry.ttlMs` off a store | normalised by `entryTtlMs`, TOTAL — anything not positive-finite is tag-only `null`, with an `isr.entry_ttl_invalid` warning. |
| Route path from file | `locateSurface()` answers which surface AND where it starts. Never re-derive the offset from the surface name. |
| An undecodable path segment | no match, never a throw (`decodeSegment`, `registry.ts`). |
| ISR registration | reconciled with `store.paths()`, once registrations outgrow the last listing (`render-isr-edges.ts`). |
| A write vs an invalidation | the process fence is asked again once the write has LANDED, however late; moved → taken down as the route purges, `cacheable: false`. |
| Stream hole deadline | `DEFAULT_HOLE_TIMEOUT_MS` (15 s), `holeTimeoutMs: null` to opt out, otherwise a whole number ≥ 1. A hole reveals exactly once — promise, rejection or deadline. |
| Errors | `errors.ts` subclasses only, but for `navigation-errors.ts` (re-exported; keeps `./client` off the table). Never a bare `Error`, never a bare `TODO`. |
| Policy | render checks *presence* only; `@ultimat3/policy` evaluates. |
| A gated route is never a cached one | `modes.ts` refuses `policy` on both `static` and `isr` (`X_ROUTE_MODE_INVALID`, `modes.test.ts`). `ssr` is the one gated mode. Both also RENDER as nobody: `@ultimat3/cli` wraps them in http's `withAnonymousRequest` (`runtime-render-shared-actor.test.ts`). |
| Responses | `RenderResult`; `@ultimat3/http` builds the `Response`. |
| Who owns `cache-control` | a mode states intent; `@ultimat3/http`'s `cache-headers` stage decides and may overrule. This package cannot see the actor and never tries. |
| Solid | no `solid-js` import anywhere in this package; `type-pins.tsx` satisfies `JSX.Element` structurally. `jsx.ts` builds inert nodes. Islands are compiled by `@ultimat3/cli`'s `solid-loader.ts` with `babel-preset-solid`. |
| Root element | `ROOT_ELEMENT_ID` (`render-html.ts`). |
| The tree walker | `render-walk.ts`: synchronous until a promise or hole (a slot); never an `async` frame per node; its output rope is flattened every `FLATTEN_EVERY` (1,024) fragments — `scripts/bench/render-html.bench.test.ts` holds < 16 MiB live at 50k rows. |
| The loaders | `module-loader.ts` installs them at **`server.ts`** module scope, once. `packages/cli/src/app-load.ts` imports `@ultimat3/render/server` for that side effect. |
| Path style tag | `client-path-style-tag.ts` — `<meta name="ultimate-path-style">`, read by core's `actionPath`. Principal-free, on every document; written ONLY for a non-default style, so a `'resource'` app's bytes do not move. `@ultimat3/cli`'s `headFor` hands it `@ultimat3/action`'s `actionPathStyle()` per render — this package has no edge to `action`. |
| Client sync tags | `client-sync-tags.ts` — `ultimate-sync`, `ultimate-build`, `ultimate-sync-worker`. Principal-free, on every document. |
| Client scope tag | `client-scope-tag.ts` — `<meta name="ultimate-scope">`, read by core's `pageClient()`. `documentCarriesScope(headers)` is the one rule: only a `private` document carries it; absent means "not rendered for anyone". The literal is duplicated in core until core exports a constant. |
| `<head>` baseline | `documentBaseline()` in `head.ts` — charset, viewport, `color-scheme` — merged FIRST so a route can override any of them. |
| Escaping | `html.ts` only — including `render-stream.ts`'s `holeMarker`, its default `errorFallback` and `revealChunk` (`JSON.stringify`), and `head.ts`'s `themeScript`. `escapeHtml` — text and attributes alike, five characters — is `@ultimat3/core`'s, imported by `html.ts` (never re-exported); `bun run flight-copies` refuses a second table (`X_HELPER_COPY`). |
| Script and style CONTENT | never raw: `escapeHtml`, `escapeRawTextContent` (`</` → `<\/`, `<!--` → `<\!--`), or `escapeJsonContent` for a `type` ending in `json`. Never HTML-escape a script body. |
| Which export is the page | `route-component.ts`: `Page` → a single `…Page` → a single capitalised function. |
| CSS-module scoping | `scopeClasses` rewrites class selectors in qualified-rule PRELUDES only (`inPreludes`) — never a declaration (`local(Inter.Regular)`), a comment or an at-rule prelude; a class is a whole CSS identifier, escapes included, and the map key is its unescaped name. The suffix hashes the basename + the COMPILED CSS, so two modules with one source and different partials never share a class name. |
| Stylesheets | compiled by `css-modules.ts`, grouped per surface, served by the CLI as one content-hashed file per surface (`@ultimat3/cli`'s `style-bundle.ts`) from `stylesFor`. `sass` is the only third-party dependency; every compile goes through `sass-cache.ts` (rule: `docs/history/render.md`). |
| CSS order | `stylesFor` sorts **globals before modules** (`isGlobalStylesheet`). `shared/` is carried by both graphs. |
| A package's sheets | carried by BOTH surfaces unless the package claims its directory: `claimStylesheets(import.meta.dir, 'app')` makes every sheet below it that surface's alone, still ordered with the library. `@ultimat3/admin` claims `app` — a `site/` document carried its dashboard CSS (axiom 6). A claim re-classifies sheets already registered and survives `clearStylesheets()`. |
| The global layer | the app's `shared/global.scss` `@use`s `@ultimat3/ui/global.scss`, side-effect-imported by `shared/global.ts` (this package may not import `ui`). `x verify` fails with `X_STYLES_GLOBAL_MISSING` when a surface's document defines none. |
| Colours | tokens and `data-theme` only. No hex in `head.ts` or any emitted script. |
| An island's `mount` | RETURNS its disposer: the router calls it on navigation, `mountIsland` on cleanup. Typed `void` or returning nothing is cli's `X_ISLAND_DISPOSER_MISSING` (`boundaries`). |
| `<head>` binding | `head.ts` stays injection-only; `head-seo.ts` is the ONE binding of `HeadRenderers` to `@ultimat3/seo`. |
| Client navigation | `navigation*.ts` — soft navigation over server-rendered documents, NOT a mode. controller `navigation.ts`, listeners `navigation-intercept.ts`, pure rules `navigation-rules.ts`; Chrome proof `packages/cli/e2e/client-navigation-*.e2e.test.ts`; never imports ui. `refresh()`: `navigation-refresh.ts`; `scheduleRefresh()`: `refresh-idle.ts` on `./client`, never reloads without the router. Full rule: `docs/history/render.md` |
| Modal on the click | `navigation-modal-frame.ts`: `modal.loading(url)` in `navigate`'s synchronous prefix opens the frame off `NAVIGATION_MODALS_META`, its skeleton as tall as the matched pattern's `reserve` (`reserveFor`, `declaresModal`'s first match); the answer's meta still decides. Closing aborts (`abandon`); the router `release()`s before its own dismissals; `settle()` in `finally`. Never `showModal()` where popovers exist, never a toggle on `<html>`/`<body>` ([why](../../docs/history/render.md#the-modal-that-opens-on-the-click)) |
| Router ↔ the page's lifecycle | `navigation-scroll.ts` owns `scrollRestoration = 'manual'` and RESTORES the entry's saved offset at start, before its first save (a reload, or Back after a full load). Full rule: `docs/history/render.md` |
| Router ↔ islands | ONE bootstrap: the swap re-runs the inline hydration runtime, whose `each` visits a root once per tab (`el.__v`). Never add a second mount path for the router. Dispose = call what `el.__x` resolved to. |
| Router head diff | only elements a SERVER document put in `<head>` (`documentHead`'s set) may be removed; a script-added one is the tab's. Scripts and stylesheets are never diffed. |
| Router: nothing is sent twice | every fetch `cache: 'no-cache'` (#693), `redirect: 'manual'`, a POST never re-sent; the cache answers only a reusable 2xx and is emptied by every write signal; an answer is bounded by `NAVIGATION_TIMEOUT_MS`, past it a network failure, a refresh's QUIET (`navigation-deadline.ts`) ([full rule](../../docs/history/render.md#router-nothing-is-sent-twice)) |
| `Hole` | `hole.ts` imports only `@ultimat3/core/render-node` and is a branded array like `IslandNode`; every walker tests `isHoleNode` before `Array.isArray`. `render-html.ts`'s `HoleSink` is per render (`renderToHtml(tree, { islands, holes })`); only the CLI's `stream` branch passes one. Sinkless: children inline, so `budgets` weighs a hole's island; under a hole nested holes are inline |
| `hydrateRuntime(directives, { async })` | async while a hole is open and no boot is in the document; `route-islands.ts`'s `streamScripts` decides. Body and hash unchanged. Proof: `packages/cli/e2e/stream-hole.e2e.test.ts`, which fails without it |
| Instrumentation | `render-instrument.ts`: `render.page`/`.hole`/`.isr.regenerate` spans + bus events, keyed on the route pattern |
| A hole's failure | `error` markup, the log line, `reportError(source: 'http')`, `X_TIMEOUT` for a deadline; nothing once the client cancelled |

Cross-package: `@ultimat3/pwa` consumes route descriptors as **data**, never by import.
Keep `RouteDescriptor` additive — removing a field breaks `sw.js` generation.

```
bun test                          # from packages/render
bun run typecheck
bun run --cwd ../.. verify        # the contract
```

Why each rule above is shaped the way it is: [`docs/history/render.md`](../../docs/history/render.md).

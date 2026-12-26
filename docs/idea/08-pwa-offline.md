# PWA & offline

`sw.js` is a build artifact. It is generated from the route table and **never hand-edited**. `X_SW_HAND_EDITED` is the reserved name for the checksum mismatch that would catch it — **reserved, not raised** `As of 2026-08`: `sw.js` carries no checksum, so a hand edit survives `x build` and is silently overwritten on the next one ([Error codes → Reserved codes](../../wiki/Error-Codes.md#reserved-codes)). A convention today, not a build error.

## Why generated

A service worker is a cache-policy compiler whose input is already declared on every route: render mode, offline strategy, and asset graph. Hand-writing it duplicates that information, and the duplicate drifts. Every notorious PWA bug — the page that serves last month's HTML, the chunk 404 after deploy, the user stuck on a version until they clear site data — is a service worker that disagreed with the app.

## Derived from the route

```ts
// route
export const config = defineRoute({
  render:     'isr',                  // static | isr | ssr | stream
  revalidate: { tags: [tag.post] },
  prerender:  () => db.posts.slugs(),
  offline:    'runtime',              // runtime | precache (every visitor fetches it) | network-only
  hydrate:    'visible',              // idle | visible | interaction | never
  budget:     { js: '40kb' },
  meta:       ({ post }) => ({ title: post.title, description: post.excerpt,
                               og: { image: post.cover }, ld: ld.Article(post) }),
});
```

### Precache set

| Included | Source |
|---|---|
| Every route with `offline: 'precache'`, once per routed locale | route table. One with params has no single address: each of its pages is kept at the first visit |
| The JS/CSS chunks those routes import | rendered documents, declared islands, the route's surface; every other one is kept at its first request |
| The placeholders `pwa.offline.image` and `pwa.offline.font` | `app.config.ts` |
| The offline fallback route | required (see below) |

Excluded always: `api/` responses and every personal route (a policy, a `stream`, a `no-store`/`private` cache). By default a personal page is `network-only` and stored nowhere (`As of 22.3.3`). `pwa.offline.personalPages: 'last-member'` keeps the latest member's own copy on the device, for the offline read alone, and is declared only with a sign-out that clears it: `clear-pages`, or `signOutHeaders()` ([the rule](../../wiki/PWA-And-Offline.md)). Total precache size is a **warning, not a budget**: past 5 MB `x build --target static` prints it, and it prints the number of files for every export with a generated `sw.js`. No `x verify` step fails on either.

### Runtime strategy from render mode

| `render` | `offline` to write (required, no default) | Strategy | Rationale |
|---|---|---|---|
| `static` | `runtime`; `precache` on a page that has to open unvisited: every visitor fetches it. The offline document is fetched ahead with either | network-first; the kept page is the offline copy (`As of 22.3.2` — cache-first served the old deploy's HTML until a hard reload) | the document names this build's hashed assets |
| `isr` | `runtime` | network-first (`As of 22.3.2`; was stale-while-revalidate) | the server's ISR cache is already the stale copy |
| `ssr` | `network-only` | network, offline fallback on failure | caching a per-request render is a correctness bug |
| `stream` | `runtime` | network-first for the document, cache-first for chunks | shell freshness matters; chunks are content-hashed |

Overriding `offline` is allowed. Contradictions are **not** rejected `As of 2026-08`: `offline: 'precache'` on an `ssr` route is accepted, and `X_SW_UNCACHEABLE` is a reserved name with no thrower. `X_ROUTE_OFFLINE_MISSING` refuses only an absent or unknown strategy; `X_SW_SCOPE_INVALID` covers only the scope half.

Mutations are never cached. Offline writes go through the tier-3 mutator queue ([`03-realtime.md`](./03-realtime.md)), not through Background Sync guesswork. **One outbox, and it is realtime's**, in the page's IndexedDB, keyed by principal. On a `sync` event the worker posts `OUTBOX_DRAIN_MESSAGE` (`'x-outbox-drain'`, from `@ultimat3/core`) to every open tab and sends nothing itself. With no tab open the queue waits on disk for the next page load. `As of 2026-09-22` (21.0.0) both halves are in the tree: the page's outbox listens for the message. Until 21.0.0 the worker POSTed `/_x/outbox/flush`, a route nothing ever mounted.

### Manifest, icons, splash

From `app.config.ts` plus **one** source icon (SVG or >=1024px PNG):

| Generated | Detail |
|---|---|
| `manifest.webmanifest` | **emitted**, `As of 2026-08-27` ([#362](https://github.com/developerz-ai/ultimate/issues/362)) — `name` from `pwa.name`, `theme_color`/`background_color` from `pwa.colors`, `icons` from the one source icon, and `short_name`, `scope`, `display`, `orientation`, `dir` from `generateWebManifest`'s own defaults. `As of 22.3.3` one manifest per routed locale (`/en/manifest.webmanifest`), each with its locale's `lang` and `start_url`, one shared `id`, and `description` / `categories` / `shortcuts` / `screenshots` from `pwa.*` ([PWA and offline](../../wiki/PWA-And-Offline.md)). `sw.js` and `x-sw-register.js` are emitted too, `As of 2026-08` ([#390](https://github.com/developerz-ai/ultimate/issues/390)); the remaining rows on this page are still designed, not shipped |
| Icons | 192/256/384/512 + maskable variants + `apple-touch-icon` |
| Favicons | `.ico` + SVG |
| iOS splash screens | full device matrix |
| Shortcuts | from routes marked `shortcut: true` |
| Screenshots | captured from the built `site/` landing page for install prompts |

No icon-generator service, no 30-file `public/` directory to maintain.

### Offline fallback is required in the type

```ts
// app.config.ts — omitting `offline.fallback` is a compile error
pwa: {
  offline: { fallback: '/offline' },   // required
}
```

`x new` scaffolds `/offline` in `site/` (0kb JS, works from cache, shows queued-mutation count). A PWA without a fallback shows the browser's dinosaur — which reads as "the app is broken", not "you are offline". Making it a required field means no app ships without one.

## Version skew is what actually breaks PWAs

Not caching strategy. **Skew**: a client running build `A` requesting an asset from build `B`.

```
user opens app (build A) → keeps tab open 3 days → you deploy 6 times
  → user clicks a route → lazy chunk from build A → 404 → white screen
```

The client is not broken and the server is not broken; they disagree about which version exists. Mitigations, all mandatory:

| # | Mechanism | Detail |
|---|---|---|
| 1 | **Immutable build ID per deploy** | content-hash of the build, stamped into `sw.js`, the HTML, every asset path, and `x.manifest.json`. Never a timestamp, never `latest` |
| 2 | **Client sends its build ID on every request** | `X-Ultimate-Build` header on RPC, query, and WS handshake. The server can answer "you are stale" instead of guessing |
| 3 | **N-deploy asset retention** | old builds' assets stay served for N deploys (default 10) or a minimum window (default 7d), whichever is longer. A build-A chunk resolves after six deploys |
| 4 | **`AppUpdateAvailable` signal, not a 404** | a Solid signal flips when the server reports a newer build. The app renders its own "Update available — reload" affordance. **No forced navigation, no lost form state, no dinosaur** |
| 5 | **Forced reload after a grace period** | **deleted, not designed, `As of 2026-08`.** It was "designed, not wired" for four majors; 9.0.0 removed the declarations rather than wiring them, because the two runtimes holding both build ids (`http` tier 2, `sync` tier 3) are below `pwa` (tier 4) and could never call in. Notification ships and is complete; forcing does not |
| 6 | **Skew is observable** | `/_x` and `x status --json` report the build-ID distribution of connected clients, so "how many users are three deploys behind" has an answer |
| 7 | **Build ID scopes the SW cache** | preview/branch builds get their own cache namespace and SW scope, so a preview can never poison prod caches ([`09-ai-first.md`](./09-ai-first.md)) |

Server behaviour on a stale build ID:

| Request type | Response |
|---|---|
| Asset still within retention | serve it |
| Asset outside retention | `410 Gone` + `X-Ultimate-Build-Current`, SW serves the fallback and flips `AppUpdateAvailable` |
| Action / query | executed if the contract is compatible; `X_BUILD_SKEW` with a `fix:` line if the input schema changed incompatibly |
| WS handshake | accepted, then an `update-available` frame → signal flips; the socket is not killed |

## Opt-in capabilities

Off by default. Each flag adds permission prompts, review burden, or platform surface, so none is implicit.

```ts
// app.config.ts: the two capabilities an app can switch on, both booleans
pwa: {
  enabled: true,
  offline: { fallback: '/offline' },
  backgroundSync: true,
  push: true, // emits nothing until a VAPID key exists; see Configuration
}
```

`badging`, `shareTarget` and `fileHandlers` are `CapabilityFlags` on `@ultimat3/pwa`'s
`generateServiceWorker`, **not** `app.config.ts` keys, `As of 2026-09-22`. `x build` passes only
`backgroundSync` and `push` through (`packages/cli/src/sw-artifacts.ts`). This block showed all five
as config objects (`{ enabled, queues }`, `{ enabled, vapid }`, …), and no such shape was ever
accepted.

| Flag | Generates | Cost of enabling |
|---|---|---|
| `push` | SW push handler, subscription endpoint action, a `job` for send fanout | notification permission prompt; needs VAPID keys |
| `backgroundSync` | a SW `sync` listener that posts `OUTBOX_DRAIN_MESSAGE` to every open tab, and the page registration with an `online` fallback where the Background Sync API is missing | replay must be idempotent. By design each queued write carries an idempotency key, so `action`'s idempotency store answers a replay rather than applying it twice. The queue is IndexedDB-backed, per principal |
| `badging` | badge update from a live query — **only alongside `push`** `As of 2026-08-20`: the badge call is emitted inside the push block, so `badging: true` on its own changes nothing while `capabilities.badging` still reports `true` | Chromium-only surface |
| `shareTarget` | manifest entry + a POST route | must handle untrusted payloads; the target route gets a required policy |
| `fileHandlers` | manifest entry + route | OS-level file association |
| ~~`periodicSync`~~ | **not built, and the declarations are deleted** `As of 2026-08-20`. There was never a `periodicsync` listener, never a `periodicSync.register` call, and no `CAPABILITIES` flag to gate one — `PERIODIC_SYNC_TAG` and `periodicMinIntervalMs` described a feature that did not exist | — |

All of them are `route`/`action`/`job` primitives underneath ([`02-primitives.md`](./02-primitives.md)) — a push send is a job, a share target is a route with a policy. No PWA-specific concept escapes into the app's mental model.

## Rules

- Never hand-edit `sw.js`. Change the route, rebuild.
- Never cache an authenticated response without an explicit `offline` field on the route.
- Never use a timestamp or `latest` as a build ID.
- Never force-reload a user without a grace period. The `--critical` exception is designed and not wired — see row 5.
- What is checked, by which command, and what is not built: [PWA and offline](../../wiki/PWA-And-Offline.md#what-is-checked-and-where).

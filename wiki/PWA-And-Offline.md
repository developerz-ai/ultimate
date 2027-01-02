# PWA and offline

> ## ✅ WIRED END TO END, `As of 2026-08`
>
> **`x dev`, the container and `x build --target static` all emit `manifest.webmanifest`, `sw.js`
> and `x-sw-register.js`**, plus the `<head>` that names all three. The manifest reader is
> [`packages/cli/src/pwa-artifacts.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/cli/src/pwa-artifacts.ts)
> and the worker's is
> [`packages/cli/src/sw-artifacts.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/cli/src/sw-artifacts.ts).
>
> This box said the opposite until 2026-08-27 — `generateServiceWorker`, `buildPrecacheManifest`,
> `offlineFallbackSource`, `backgroundSyncSource` and `pushSource` had **zero callers** outside
> `@ultimat3/pwa` itself, so `pwa.offline`, `pwa.backgroundSync`, `pwa.push` and every route's own
> `offline:` field were declarations with no build behind them ([#390](https://github.com/developerz-ai/ultimate/issues/390),
> [#362](https://github.com/developerz-ai/ultimate/issues/362)).
>
> **What unblocked it was the browser check, not the emitter.** A bad `sw.js` is **sticky** — a
> manifest a browser dislikes is ignored, a worker that caches wrong keeps serving wrong bytes until
> the user clears site data — so the rule was: no worker until something can drive a real one.
> `packages/cli/e2e/service-worker.e2e.test.ts` is that check. It registers the emitted file in a
> real Chrome, waits for it to take control, takes the network away, and asserts that a runtime
> route with nothing cached renders the **offline document**. It runs on every push.
>
> **`pwa.offline` is now a block, not a string** — `{ fallback, image, font, neverCache }`, and
> `fallback` is **required** once `enabled` is true. See [Upgrading](Upgrading) for the one-line
> edit; the old `offline: 'runtime'` was an app-wide default for a field `defineRoute` makes
> required on every route, so it defaulted nothing and was read by nobody.
>
> **`pwa.push` is wired too, `As of 26.1.0`** ([#710](https://github.com/developerz-ai/ultimate/issues/710)):
> a `pwa.vapid` key, a VAPID pair the boot resolves (or refuses), the worker's push handler, a
> subscription action pair and a notify channel — [Push](#push).

`sw.js` is a build artifact, generated from the route table and written by `x build`. Hand-editing one is **not** caught, and it does not survive either: `As of 2026-08` `sw.js` carries no checksum, so the next build overwrites the edit in silence — no warning, no diff, nothing in `--json`. `X_SW_HAND_EDITED` is a **reserved** name — nothing raises it, and `x errors explain X_SW_HAND_EDITED` refuses it ([Error codes → Not thrown yet](Error-Codes#not-thrown-yet)).

`As of 2026-08`. Stable API — semver from here ([Upgrading](Upgrading)).

## Why generated

A service worker is a cache-policy compiler whose input is already declared on every route: render mode, offline strategy, asset graph. Hand-writing it duplicates that information, and the duplicate drifts. Every notorious PWA bug — the page serving last month's HTML, the chunk 404 after deploy, the user stuck on a version until they clear site data — is a service worker that disagreed with the app.

The edit an agent should make is the route's `offline` field, and `x build` reads it, `As of 2026-08`. Hand-editing the emitted `sw.js` is still not caught, per the reserved-code note above.

## Derived from the route

```ts
import { tag } from '@ultimat3/cache';
import { defineRoute } from '@ultimat3/render';
import { ld } from '@ultimat3/seo';

declare module '@ultimat3/cache' {
  interface CacheTagRegistry {
    post: true;
    feed: true;
  }
}

interface Post {
  readonly title: string;
  readonly excerpt: string;
  readonly cover: string;
  readonly publishedAt: string;
  readonly author: string;
}
declare function listPostSlugs(): Promise<readonly string[]>;
declare function loadPost(slug: string): Promise<Post>;

export const config = defineRoute({
  render:     'isr',                  // static | isr | ssr | stream
  revalidate: { tags: [tag.post] },
  prerender:  () => listPostSlugs(),
  offline:    'runtime',              // runtime | precache (every visitor fetches it) | network-only
  hydrate:    'visible',              // idle | visible | interaction | never
  budget:     { js: '40kb' },
  load:       ({ params }) => loadPost(params['slug'] ?? ''),
  meta:       ({ data: post }) => ({
    title: post.title,
    description: post.excerpt,
    og: { image: post.cover },
    ld: [ld.Article({
      headline: post.title,
      datePublished: post.publishedAt,
      author: { name: post.author },
    })],
  }),
});
```

### Precache set

| Included | Source |
|---|---|
| Every route with `offline: 'precache'`, once per routed locale | route table. One with params has no single address: each of its pages is kept at the first visit |
| The island chunks those routes boot | rendered documents / declared islands, `As of 22.3.3` |
| The stylesheet of each surface with such a route, and the offline document's | the route's surface, `As of 2026-12-25`; every surface's before |
| The client router, where such a page or the offline document is on a surface that uses it (`navigation.client`) | the route's surface in a served app, `As of 2026-12-26`, a page with `navigation: 'document'` included; the rendered documents in a static export |
| The placeholders `pwa.offline.image` and `pwa.offline.font` | `app.config.ts` |
| The offline fallback route, once per routed locale | required (see below) |

**`precache` is a download for every visitor**, on the first visit, whether anybody opens the page or
not, and once per routed locale: 18 pages in two languages were 36 documents for a visitor who had
opened one. Write `offline: 'runtime'`: the page opens offline once somebody has opened it, the first
page of the visit included. Keep `'precache'` for a page that has to open unvisited; the
offline document is fetched ahead with either. `x g route --surface site` and `x new` write `'runtime'`, `As of 2026-12-25`; the pages you
have keep what they say. `x build --target static` prints the number of files fetched ahead
(`data.precached`) for an export with a generated `sw.js`.

**The worker answers a precached asset from the precache**, ahead of every route rule
(`packages/pwa/src/precached-asset-source.ts`): a content-addressed URL (an island chunk, a
`/styles/<hash>.css`) from the cache, the network only on a miss; any other precached asset from the
network, the precache answering offline. `Vary`, `As of 2026-12-26`: a content-addressed asset is
answered whatever it says, any other one offline as it says, `Origin` excepted: under a CORS policy
the server says `vary: origin`, and an island's module asks with an `Origin` the worker's own request
never had. Before `31.15.0` nothing read them: an offline document
rendered unstyled beside its own stylesheet, and a precached chunk was downloaded twice.

**Each build's pages cache keeps at most 50 documents** (`PAGES_CACHE_MAX`), the oldest WRITTEN out
first — a page visited again is written again and outlives pages visited once since. One write at a
time, so a trim never deletes the page a refresh just stored. Unbounded, `x-pages-<id>` grew until
the next deploy or the browser's quota, and a quota eviction takes the origin's whole storage.

Excluded always: `api/` responses and every personal route (a policy, a `stream`, a `no-store`/`private` cache) — even with `offline: 'precache'`, `As of 22.3.3`.

Total precache size is a **warning, not a budget**: past 5 MB (`DEFAULT_PRECACHE_WARN_BYTES`), `x build --target static` prints it (`data.serviceWorkerWarnings`). No `x verify` step fails on it.

### Runtime strategy from render mode

`MODE_STRATEGY` in `packages/pwa/src/strategies.ts`, read by `strategyFor()` and keyed on
`Record<RenderMode, StrategyName>` — a mode with no row and a row for a mode that does not exist
are both compile errors, `As of 2026-08`.

| `render` | Strategy | Rationale |
|---|---|---|
| `static` | `network-first` | the document names this deploy's hashed assets; the precached copy is the offline answer |
| `isr` | `network-first` | the server's ISR cache is already stale-while-revalidate; a second, older copy in the browser only delays a deploy |
| `ssr` | `network-first` | caching a per-request render is a correctness bug; the offline fallback answers on failure |
| `stream` | `network-first` | the shell names this deploy's chunks; the cached copy is the offline answer |

**Every render mode is network-first by default, `As of 22.3.2`.** A route that says `offline:
'network-only'` is answered by the network alone, and so is a personal one unless the app declares
`personalPages: 'last-member'` (both below); a per-route `strategy` overrides the mode. The table is for documents; a content-hashed asset has a
`cache-first` rule of its own, ahead of them (below). Until 22.3.2 `static` was
`cache-first` and `isr`/`stream` `stale-while-revalidate`, so an online navigation got the HTML the old
worker held, naming the old deploy's CSS and islands, until the visitor pressed Shift+F5.
`offline: 'precache'` still precaches the document: precache decides what answers offline, not what
answers while the network does.

**A page that is the same for everybody can answer from its copy first**, `As of 33.5`:
[`workerStrategy`](Routes-And-Render-Modes#workerstrategy--the-service-workers-copy-before-the-network)
on the route, `'cache-first'` or `'stale-while-revalidate'`. For an installed app's start page it is the
difference between opening at once on any network and waiting for the server.

| On such a page | What happens |
|---|---|
| a visit | the copy, at once, online or not |
| the browser's own request, sent while the worker starts (navigation preload) | not waited for. Its answer says whether there is a new release, which every open tab is told (`AppUpdateAvailable`); `stale-while-revalidate` keeps it for the next visit |
| the client router's `refresh()`, after a write or a release | the server's page, never the copy. Offline, the copy |
| a release | the new worker starts with copies of its own, so the page is the new one on the visit after |


**Navigation preload**, `As of 2026-09`: on `activate` the worker enables
`registration.navigationPreload`, so the browser sends a navigation's request while the worker is
still starting, and every strategy answers from `event.preloadResponse` before it would fetch. Worker
start-up is off the critical path of every navigation; a browser without the API, or a preload that
resolves empty, is the worker's own fetch as before. The preload is the browser's request and
carries no `X-Ultimate-Build`, so skew is read off the answer: another build's document posts
`AppUpdateAvailable` and the worker stops stamping its id — what a `409` did, in one round trip.

**The notice is posted once, so a banner asks as it mounts**, `As of 2026-12`. An island whose script
came late had no listener yet when the worker took over, and its page was never offered the reload.
Post `{ type: APP_UPDATE_MESSAGE }` to `navigator.serviceWorker.controller` after adding the `message`
listener; the worker answers that page with the same message, naming the build the server answered
with last. Compare `to` with the page's own build as before: a page that is current is told its own.

The banner's own script can be the one a deploy took away. The hydration runtime then marks the island
`data-x-failed="404"`, and nothing else on the page can speak: render the offer to reload inside the
banner's island, hidden, and let a stylesheet show it under `[data-x-failed='404']`.

**The install fill is throttled**, `As of 2026-09`: `PRECACHE_CONCURRENCY` (4) entries in flight,
never every entry at once — the fill runs on the first visit, on the connection the first click needs.
An entry whose answer carries another build's `X-Ultimate-Build` is not stored, `As of 2026-10-02`:
mid-rollout an old pod's document was the new worker's offline copy. An unstamped answer (a static
host) is stored.

**A skipped entry is asked for again after a later visit**, `As of 2026-12-24`. `install` runs once
per `sw.js`, so before, a visitor whose browser took the new worker mid-rollout had no offline page
until the next deploy. Now a visit this build answered (a navigation, or the client router's) fills
what is missing, after the page has its answer:

| Question | Answer |
|---|---|
| How often | at once, then after 5 minutes, 10, 20 and so on, at most once a day, whether the last try was refused or not answered at all. The wait survives a worker the browser stopped |
| What is asked for | the missing entries alone. A complete precache asks for nothing |
| Another build's answer | never stored, neither here nor when a precached page is visited: the copy of this build stays |
| No network: the page came off the device and nothing answered | spends no try |

**One page, one copy**, `As of 2026-12-24`. What the worker keeps a page under:

| Page | Kept under | So |
|---|---|---|
| `static` | its path | `/pricing`, `/pricing/` and `/pricing?utm_source=mail` are one copy, and each is answered offline by it |
| `isr`, `ssr`, `stream` | its path and its query, which it may read | `/blog?page=2` offline is page 2 or the offline page, never page 1 |

A precached page visited with a query it may read is kept with the visited pages, inside their 50.
Before, each address was a copy of its own in the precache, which has no limit: a hundred click ids
were a hundred copies, and a campaign link had no offline answer beside the page itself. The copy is
the one answered last, `As of 2026-12-26`, whichever body ended last and whatever its `Vary` names:
after a change of language, offline shows an address in the language it was last opened in
(`/en/precios` is an address of its own). A refresh the device has no room for leaves the copy it had.

**A rule matches the pathname the browser sends**, `As of 2026-10-02`: a literal segment is
percent-encoded the way `url.pathname` spells it (`/precios-españa`, `/a b` were never handled), and a
catch-all owns its bare prefix — `/docs/*path` matches `/docs`, which the static export writes.

**A new worker takes over at once**, `As of 22.3.2`: the install block calls `self.skipWaiting()`, so
a deploy's worker activates when its precache is filled rather than when every tab of the origin
has closed. It never reloads a page — the open tab keeps what it has, gets `AppUpdateAvailable`,
and its next navigation is answered with the new HTML. `x-sw-register.js` also calls
`registration.update()` when a hidden tab becomes visible again, at most once per five minutes, so
a tab left open for days finds the new worker before its next click. A browser still running a
22.3.1 worker converges with no user action: its next navigation fetches the new `sw.js`, which
skips waiting and claims the tab — that one navigation is still the old worker's cached copy, and
the one after it is fresh.

**`immutable` is for a content-hashed URL only**, `As of 22.3.2`. `/x-sw-register.js` (was
`max-age=3600`) and the `/icons/*` matrix (was `immutable`, under names that are sizes, not bytes)
answer `public, max-age=0, must-revalidate` with a strong ETag, and a 304 when unchanged — so a new
register script or a new `icon.png` reaches every client on its next load. `sw.js` stays
`private, max-age=0`; `manifest.webmanifest` and `/favicon.ico` keep their hour.

**There is no per-mode `offline` default** — `offline` is required by `defineRoute`'s type and again
at runtime (`X_ROUTE_OFFLINE_MISSING`). It is read *before* the mode: `offline: 'network-only'` is a
declaration that this URL is never answered from a cache, and `strategyFor` returns `network-only`
without consulting the table. A per-route `strategy` overrides both.

**`network-only` asks past the browser's own cache too**, `As of 2026-12-27`. The worker kept no copy,
but its request could be answered by the HTTP cache: an `isr` or public `ssr` page is sent with
`stale-while-revalidate`, so a page visited before opened without a connection. One thing stays the
browser's to decide: a page whose own `cache` gives it a `maxAgeSeconds` may be answered by the browser
for that long, online and offline. The browser sends the navigation's preload before the worker is asked,
and to pass it over would ask the server for every such page twice. No render mode sends a
`maxAgeSeconds` unless the route says so: leave it out of a `network-only` route.

Overriding `offline` is allowed. Contradictions are **not** rejected `As of 2026-08`: `offline: 'precache'` on a `render: 'ssr'` route is accepted, and `X_SW_UNCACHEABLE` is a reserved name nothing raises ([Error codes → Not thrown yet](Error-Codes#not-thrown-yet)). The scope half *is* enforced — `X_SW_SCOPE_INVALID`, when the service-worker scope cannot serve the routes it precaches. Until the coherence check ships, review the pairing yourself: a per-request render has no cacheable body, so `precache` on `ssr` means the shell is served stale.

**A page rendered for someone is never cached**, `As of 22.3.3` (a security fix). A route is
*personal* when it has a `policy`, is `render: 'stream'`, or declares `cache: 'no-store'` /
`{ mode: 'no-store' | 'private' }` (`RouteDescriptor.personal`). Its rule is `network-only` in every
locale and it is never precached, whatever its `offline` says; a per-route `strategy` is still the
override. And whatever the rule, the worker **stores no response** that is `cache-control: private`
or `no-store`, or carries `x-ultimate-scope`, in any cache. From 21.0.0 to 22.3.2 such a response
was kept in a per-member partition for offline, so after sign-out an offline navigation on a shared
device showed the previous member's data. Offline, a personal page is the offline document.

An offline-first app can take 21.0.0's mode back, explicitly: `pwa.offline.personalPages:
'last-member'` routes a personal page by its render mode again and keeps the most recent member's
own copy in a per-principal partition that only the offline path reads (never answered online,
never precached — one declaring `offline: 'precache'` lands in the partition too, `As of 2026-10-02`;
it got a `precache` rule and was never kept). Whose pages the device keeps is noted beside them, so it
holds after the browser has stopped and started the worker. Without that note, offline shows the
offline document in place of a private page. On a device that takes no note any more, a member whose
own note is there already keeps their pages once the worker has heard an answer for them; a member
whose note could not be written has none offline. Declare it only with a sign-out that clears it — `clear-pages` below, or
`signOutHeaders()`' `Clear-Site-Data`. `examples/dummy` does, for its offline feed.

What the first answer for another member does to the pages of the one before, `As of 2026-12-26`:

| Question | Answer |
|---|---|
| Which answer | any the worker hears: also a page it never stores (`offline: 'network-only'`), a `404` or a `500`, and one that breaks off on its way |
| Offline | none of them is shown from then on |
| On the disk | the worker deletes them. A deletion the browser refuses leaves the bytes there, read by no page, and is tried again with the member's next answer. One limit: where the storage refuses the note, the deletion of the old note and the deletion of the pages, all three as the member changes, and works again after the worker was restarted, offline shows the pages of the member before until the worker hears the next answer for another. Where that is not enough for a page: `offline: 'network-only'`, which is kept nowhere |
| The member before comes back | with a cache of their own that is new: a page of before is not shown, also where the browser refused to delete it |
| What the worker does not hear | a `POST`, a hard reload, and what a script fetches from `api/` or a path under `neverCache`. A navigation there is heard when the browser preloaded it. The pages before stay until the next page, so sign-out is what ends them for certain |

| Message | Sent by | Worker does |
|---|---|---|
| `{ type: 'clear-pages' }` | the page, on sign-out | deletes every build's pages cache (`x-pages-*`, and any 22.3.2 partition), then answers the posting window `{ type: 'pages-cleared' }` |

```ts
// sign-out, before navigating away — CLEAR_PAGES_MESSAGE from @ultimat3/pwa
navigator.serviceWorker?.controller?.postMessage({ type: 'clear-pages' });
```

The precache is untouched: marketing pages still answer offline. `Clear-Site-Data: "storage"` on
the sign-out response empties Cache Storage too, and is the belt to this message's braces.

**The English site is offline too**, `As of 22.3.3`. The server strips a non-default locale's prefix
before it matches (`/en/precios` is `/precios` in English), and the worker matches pathnames, so it
now gets every route once per routed locale — same strategy, same cache, its own precache revision.
An offline navigation under `/en/` gets `/en/offline` when that is precached, else the default one.

**A client-router visit is a navigation**, `As of 2026-10-05`. A `navigation.client` link fetches
its page (`x-ultimate-navigation: soft`), which is no browser navigation, so offline it got an empty
`503` and the tab landed on a `blob:` URL. The worker now answers it with the offline document; a
`prefetch` still gets the `503`, so the offline page is never cached as a later click's answer. So
does a `refresh()`: the page on screen stays, and is not replaced by the offline one unasked.

**Islands are precached only for precached pages**, `As of 22.3.3`. Every island chunk was precached,
so a first anonymous visit downloaded every island the app has (~1 MB on one adopter). Now a chunk
is precached only when a precached page (or the offline document) boots it — the static export reads
the rendered documents, the container each route's declared `island()`s. Every other chunk is cached
the first time a page asks for it.

**What the precache leaves out is kept at the first request**, `As of 2026-12-25`: a stylesheet
(`/styles/`), an island (`/islands/`) and a framework script (`/_x/assets/`) are `cache-first` runtime
rules, one copy each, because the URL is the content's hash. Without a rule the worker would not keep
them, and a page opened before would open offline without its style. A container builds its worker
before any page has rendered, so of these scripts it precaches the client router alone.

**The installing page is cached too**, `As of 2026-09-22` (21.0.0). The page that registers the worker loaded before the worker controlled it, so no strategy saw it, and an `offline: 'runtime'` route was unavailable offline until a second online visit. On `activate`, the worker now runs each open window's URL through its route's own strategy, the same rule every later visit follows. It is best effort: a failure costs the warm-up only. The stylesheet and the framework scripts that page names are kept with it, `As of 2026-12-25`: they arrived before the worker did too. So they are for a precached page, whose document is on the device already, and a precached file the install could not have is asked for again. An island's chunk is kept with it where the page preloads it (`rel="modulepreload"`). One the page only names in `data-x-entry` is kept when the page asks the worker for it, so on that first page not yet.

Mutations are never cached. **Offline writes go through the tier-3 mutator queue ([Realtime](Realtime)), not through Background Sync guesswork** — a durable queue with a declared `conflict` strategy per mutator, replayed on reconnect and rebased against server truth. Background Sync, when enabled, is only a wake-up trigger for that queue; it is never the queue. **One outbox, and it is realtime's**, in the page's IndexedDB, keyed by principal. On a `sync` event the worker posts `OUTBOX_DRAIN_MESSAGE` (`'x-outbox-drain'`, from `@ultimat3/core`) to every open tab and sends nothing itself. With no tab open the queue waits on disk for the next page load. `As of 2026-09-22` (21.0.0) both halves are in the tree: the page's outbox listens for the message. Until 21.0.0 the worker POSTed `/_x/outbox/flush`, a route nothing ever mounted.

### Manifest, icons, splash

From `app.config.ts` plus **one** source icon (SVG or >=1024px PNG). **Emitted at `/manifest.webmanifest` by `x dev`, by the container and into the static export**, `As of 2026-08` — `packages/cli/src/pwa-artifacts.ts` composes `pwa.name` and `pwa.colors` with `planIcons`' own list, so the manifest names exactly the icons `/icons/*` serves. `defineConfig` refuses `pwa.enabled: true` without a name and both schemes' colours, so `assertValid`'s two refusals now arrive at boot rather than at build:

| Generated | Detail |
|---|---|
| `manifest.webmanifest` | the DEFAULT locale's: `lang` is `defaultLocale` (was a hardcoded `en` until 22.3.3), `start_url` `pwa.startUrl` or `/`, `scope` `pwa.scope` or `/`, `id` `pwa.id` or `/`, theme + background from `pwa.colors` |
| `/<locale>/manifest.webmanifest` | one per other routed locale, `As of 22.3.3`: its own `lang`, its own `start_url` and `scope`: yours in that locale, `/en/panel` for a `startUrl` of `/panel` and `/en/` with none set. The SAME `id` (one installed app), its text and its shortcut URLs in that locale. Each document links its own locale's manifest |
| Icons | 48 to 512 px, maskable and monochrome variants + `apple-touch-icon`; those of a purpose in `pwa.icons` are yours instead |
| Favicons | `.ico` + SVG |
| `description`, `categories`, `shortcuts`, `screenshots` | from `pwa.*`, `As of 22.3.3` — below |

```ts
// app.config.ts — every member optional; text is a string or one per locale
pwa: {
  enabled: true, name: 'Acme', offline: { fallback: '/offline' }, colors: { … },
  id: '/',                                     // default: '/'
  startUrl: '/panel',                          // what the installed app opens; en gets /en/panel. Default: '/'
  scope: '/',                                  // the pages it shows in its own window. Default: '/'
  icons: [                                     // drawn by you, per purpose; any other is generated
    { src: '/assets/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/assets/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/assets/icon-round-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
  description: { 'es-co': '…', en: '…' },
  categories: ['business', 'productivity'],
  shortcuts: [{                                // url: the DEFAULT locale's path; en gets /en/panel
    name: { 'es-co': 'Panel', en: 'Dashboard' }, shortName?: …, description?: …,
    url: '/panel', icons?: [{ src: '/assets/…png', sizes: '96x96', type: 'image/png' }],
  }],
  screenshots: [{                              // src: one path, or one per locale
    src: { 'es-co': '/assets/…-es.png', en: '/assets/…-en.png' },
    sizes: '1280x800', type: 'image/png', formFactor: 'wide', label?: { … },
  }],
}
```

`defineConfig` refuses a relative `id`, `startUrl`, `scope`, icon `src`, shortcut `url` or screenshot `src`, and a
`startUrl` outside `scope`: a browser drops those in silence. A record missing a locale falls back to the default locale's entry.

**Your own icons**, `As of 33.5`. One square shrunk to every size suits most apps. Draw your own where it does
not: a launcher that cuts a circle wants the ground up to the edge and the mark well inside, one that cuts
nothing wants the corners drawn. `pwa.icons` replaces the generated icons **of the purposes it names**, whole,
and leaves the rest. The `any` icons must include 192x192 and 512x512, which browsers ask for before they offer
to install: a `pwa.icons` that leaves the manifest without them is `X_PWA_ICON_MISSING`. `apps/web/site/icon.png` is still what the
`apple-touch-icon` links are made from. `id` keeps an installed app the same app when `startUrl` changes.

An icon, screenshot or shortcut-icon `src` under `/assets/` is a file in `apps/web/site/assets/`, and the
manifest names its **content-hashed** URL (`/assets/pwa/wide-es-co.1a2b3c4d.png`), exactly as
`asset()` does in a page — the site serves an asset only there (`As of 22.4`). A missing file is
`X_ASSET_MISSING` at boot; any other `src` is published as written. The path is read as a browser reads it
(`/assets/./icon.png` is `icon.png`). One that no file of the build answers, of a kind the site does not serve
or with an old hash, is named all the same, and the log warns: `pwa.manifest.picture-unserved`, with the config
key and the path.

No icon-generator service, no 30-file `public/` directory to maintain. Theme and background colours come from semantic [theme](Theming) tokens, never a raw hex.

### Offline fallback is required in the type

```ts
// app.config.ts — omitting `offline.fallback` is a compile error
pwa: {
  offline: { fallback: '/offline' },   // required
}
```

`x new` scaffolds `/offline` in `site/` — 0kb JS, works from cache, shows the queued-mutation count. A PWA without a fallback shows the browser's dinosaur, which reads as "the app is broken", not "you are offline". Making it a required field means no app ships without one.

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
| 2 | **Client sends its build ID** | the service worker on every document it asks for (`X-Ultimate-Build`), the realtime client on every handshake. The typed client sends it only when the app passes `rpc({ buildId })`. The server can answer "you are stale" instead of guessing |
| 3 | **N-deploy asset retention** | `assets: { retain: { disk, builds } }` in `app.config.ts`: every web pod publishes its hashed files to that shared disk before it reports ready, and answers an earlier build's `/islands`, `/styles` and assets from it on a miss. Unset (the default), a pod serves only what it built. A **count of deploys, with no time component**. Proven in a browser `As of 2026-11`: a tab opened on build 0 survives six deploys that each change an island, and its first click boots build 0's chunk with a 200 and no 404 ([`six-deploys.e2e.test.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/cli/e2e/six-deploys.e2e.test.ts)); without `retain` the same click is a 404. `retentionPlan` was removed in 30.0.0: it kept nothing on its own, because no boot called it |
| 4 | **`AppUpdateAvailable` signal, not a 404** | a Solid signal flips when the server reports a newer build. The app renders its own "Update available — reload" affordance. **No forced navigation, no lost form state, no dinosaur** |
| 5 | **Forced reload after a grace period** | **Not a capability of this package.** Deleted in 9.0.0 — `updateSignal`/`updatePolicy` computed a deadline nothing acted on, and `pwa` (tier 4) sits above the two runtimes that hold both build ids. The service worker posts `{ type: 'AppUpdateAvailable', to }`; act on it yourself, or read `useConnection().updateAvailable` |
| 6 | **Skew is observable** | the `/_x` live panel reports the build-ID distribution of connected clients, so "how many users are three deploys behind" has an answer. Outside dev, `x status --url <origin> --json` reports the builds the serving processes answer with and every live worker's; the connected-clients distribution itself has no aggregate outside the sync node ([Known gaps](Known-Gaps#open-by-decision)) |
| 7 | **Build ID scopes the SW cache** | preview/branch builds get their own cache namespace and SW scope, so a preview can never poison prod caches |

Server behaviour on a stale build ID:

| Request type | Response |
|---|---|
| Asset still within retention | serve it |
| Asset outside retention | `404` with `cache-control: no-store`, so no CDN keeps the miss. Declare the window: [`assets.retain`](Deployment#hashed-assets-across-a-deploy--assetsretain) |
| Request with no `X-Ultimate-Build` | executed; an input the new build cannot read is its ordinary validation error |
| Request naming another build, a write included | `409` `X_BUILD_SKEW`, whether or not its input changed: the two ids are compared, never the contracts. The service worker asks for a refused document again without the id |
| WS handshake | accepted, then an `update-available` frame carrying the server's `buildId` → signal flips; the socket is **not** killed |

Every answer carries the server's own `X-Ultimate-Build`, a refusal included, so a client that was refused knows which build to become. Pass `rpc({ buildId })` only where a write from an earlier build must not run: with it, every tab open across a deploy has its writes refused until it reloads, and while the deploy rolls out so does a new tab whose write reaches an old pod.

## Opt-in capabilities

Off by default. Each flag adds permission prompts, review burden, or platform surface, so none is implicit.

```ts
// app.config.ts: the two capabilities an app can switch on, both booleans
pwa: {
  enabled: true,
  offline: { fallback: '/offline' },
  backgroundSync: true,
  push: true, // Web Push — requires vapid; the key pair is env (`x vapid create`), see below
  vapid: { subject: 'mailto:ops@example.com' },
}
```

`badging`, `shareTarget` and `fileHandlers` are `CapabilityFlags` on `@ultimat3/pwa`'s
`generateServiceWorker`, **not** `app.config.ts` keys, `As of 2026-09-22`. `x build` passes only
`backgroundSync` and `push` through (`packages/cli/src/sw-artifacts.ts`). This block showed all five
as config objects (`{ enabled, queues }`, `{ enabled, vapid }`, …), and no such shape was ever
accepted.

| Flag | Generates | Cost of enabling |
|---|---|---|
| `push` | the SW `push` and `notificationclick` handlers, `<meta name="x-push-key">` on every document, and the push runtime every role's boot installs — on a served boot (`x dev`, the container). A static export serves no subscribe action, so it emits no handler and files a `serviceWorkerWarnings` entry (`cli.build.pushUnwired`). A tap opens a same-origin URL only; any other opens the app root | notification permission prompt (from a click); a VAPID key pair (`x vapid create`) |
| `backgroundSync` | a SW `sync` listener that posts `OUTBOX_DRAIN_MESSAGE` to every open tab, and the page registration with an `online` fallback where the Background Sync API is missing | replay must be idempotent. By design each queued write carries an idempotency key, so `action`'s idempotency store answers a replay rather than applying it twice. The queue is IndexedDB-backed, per principal |
| `badging` | badge update from a live query — **only alongside `push`** `As of 2026-08-20`: the badge call is emitted inside the push block, so `badging: true` on its own changes nothing while `capabilities.badging` still reports `true` | Chromium-only surface |
| `shareTarget` | the `share_target` manifest member, from `generateWebManifest`'s `shareTarget` input — nothing else: no route, no policy, no worker code. `x build` passes neither the flag nor the input, so no app's manifest carries it, `As of 2026-10-02` | the app serves the target route itself and must treat its payload as untrusted |
| `fileHandlers` | manifest entry + route | OS-level file association |
| ~~`periodicSync`~~ | **not built, and the declarations are deleted** `As of 2026-08-20`. There was never a `periodicsync` listener, never a `periodicSync.register` call, and no `CAPABILITIES` flag to gate one — `PERIODIC_SYNC_TAG` and `periodicMinIntervalMs` described a feature that did not exist | — |

All of them are `route` / `action` / `job` primitives underneath ([The eight primitives](The-Eight-Primitives)) — a push send would be a job, a share target is a route the app serves. No PWA-specific concept escapes into the app's mental model.

### Push

**Web Push, end to end, with no dependency** — RFC 8291 message encryption and RFC 8292 (VAPID,
ES256) signing on WebCrypto. `As of 26.1.0`.

| Piece | What | Where |
|---|---|---|
| config | `pwa: { push: true, vapid: { subject: 'mailto:ops@example.com' } }` — a `subject` push services accept (`mailto:` or `https:`), required with `push`, refused without it | [Configuration](Configuration) |
| key pair | `ULTIMATE_VAPID_PUBLIC_KEY` + `ULTIMATE_VAPID_PRIVATE_KEY`, never config. `x vapid create` mints a P-256 pair and seals BOTH into `secrets.enc.json` in one write; `x vapid show` names the pair in force. Locally, neither set signs with a published development pair; a deployed boot refuses it, half a pair, or two halves that do not sign for each other (`X_PWA_VAPID_KEY_MISSING`, `X_PWA_VAPID_KEY_INVALID`) — at boot, before any service starts | [CLI reference](CLI-Reference-Ship#x-vapid) |
| subscriptions | `x_push_subscriptions`, a framework table every boot applies; keyed by endpoint and held by the actor who saved it, with the locale and zone it subscribed in and the session it subscribed under (`session_id`, nullable, added to an older table by the next migrate). A save naming an endpoint another actor holds is refused (`X_PWA_PUSH_ENDPOINT_HELD`, 409) — an endpoint is a capability URL, not proof of holding the browser; the holder re-saving is an update. The default store runs on the open transaction when it is on the boot's database, so a subscription saved in an action that rolls back is gone with it | `@ultimat3/pwa/schema` |
| subscribe | `pushSubscribe({ permission })` / `pushUnsubscribe({ permission })` — factories returning real actions an app exports from its own actions module: route, OpenAPI, typed client, contract tests, the one policy path. Stored against `ctx.actor.id` and the sign-in that made it (`sessionId`, from `ctx.actor.sessionId`); an agent is refused | `apps/web/app/<slice>/actions.ts` |
| a device ends with its sign-in | `installWebPush` registers on `@ultimat3/auth`'s `onSessionEvent`, `As of 2026-12`: `logout`, `revokeSession`, `revokeOtherSessions` (keeps the current one's), `revokeUserSessions`, `disableUser`, `revokeOrgSessions` (every member's), a password change, a member removed, and an expired or disabled session when its cookie is presented again each delete the devices of the sessions they end, before the sessions go — a failure fails the revocation, so a retry ends both. A cookie never presented after it expires ends nothing. `rotateSession` moves a device to the new id. A row with no `sessionId` (stored before the column, or by an actor with no session) belongs to no sign-in and goes on its holder's next sign-out of any session. `revokeSessionsCreatedBefore` removes the devices of the sessions it names; an app auth adapter without `listSessionsCreatedBefore` names none, and its devices stay until their holder's next sign-out. What ends every session of a person spares a device whose session was opened since (`As of 2027-01`): a sign-in in the moment a password changes or an authenticator is added keeps the device it registered, and so does one that came while a clean-up that had failed was tried again. A store that fails or hangs for longer than five seconds lets the session go without it and is asked again, for half a minute where it fails and a minute at a time where it never answers ([Auth](Auth)); a process killed meanwhile leaves the device on until its holder's next sign-out. A subscribe racing a sign-out in the same process is settled first, or takes its row back after the save; across two processes the window between the listener and the delete stays open. A store of the app's own without `removeForSession` / `moveSession` is served by reading (`listFor`) and then `remove` or `save` per row — not atomic with a re-subscribe racing it, and it must store `sessionId` or one sign-out takes every device; implement the two for one conditional statement each. An app applying the DDL itself applies `SQL_PUSH_SUBSCRIPTIONS_SESSION` after `SQL_PUSH_SUBSCRIPTIONS_TABLE` | `@ultimat3/pwa` |
| the button | `subscribeToPush({ save: client.subscribePush })` from `@ultimat3/pwa/client` (an import-free subpath an island can afford), on a click; answers `subscribed`, `denied`, `unsupported` or `unconfigured`. A save refused with `X_PWA_PUSH_ENDPOINT_HELD` (another person subscribed on this browser) unsubscribes the browser, subscribes anew and saves that, once | an island |
| send | `pushChannel({ pusher: webPush(), message })` in a notifier, or `pushToActor(id, notification)` directly. Up to eight concurrent sends per call, each in the subscription's own locale. `pushToActor` answers `{ delivered, removed, refused, removedEndpoints }` on success | [Notify](Notify#push) |
| the device | the emitted `push` handler shows `title`/`body`/`tag`/`actions` from the body; `notificationclick` focuses or opens the URL, same origin only | `sw.js` |

**Direct retries:** pass `onRetryEndpoints` in the fourth argument and replace your selection with
its readonly, endpoint-ordered list once the sends settle, even on cancellation. Pass that list as
`onlyEndpoints` on the next attempt for the same actor and notification, with a fresh signal. Omit
`onlyEndpoints` for all current subscriptions; `[]` selects none. Retryable deliveries, render
failures, unexpected send failures and unconfirmed cancelled deliveries appear in the list.
A POST interrupted or unanswered may already have been
accepted. Keep endpoint capability URLs in trusted application state. [Notify](Notify#push) still
retries the whole delivery.

**Cleanup:** dead and unsendable rows are deleted serially in endpoint order after started sends
settle. `removeExact` compares actor, keys and expiry as read, so a concurrent resubscription
survives. A store without it gets `remove(endpoint, actorId)`. `removedEndpoints` names every row
deleted; `removed` counts only 404/410 and expired rows actually deleted. A rethrown
`X_PWA_PUSH_FAILED` carries no report; reconcile related rows by listing outside the transaction.
Inside one transaction, push to several people in a stable order, or send from a job: two
transactions deleting each other's rows in opposite orders deadlock (`40P01`).

Push strings are catalog KEYS (`titleKey`, `bodyKey`), rendered server-side per subscription locale:
the sending server has no request to read a language off. One message is one 4096-byte record
(`X_PWA_PUSH_PAYLOAD_TOO_LARGE` past 3993 bytes of notification): send a path to the content, never
the content. `ttlSeconds` (default a day), `urgency` and `topic` (the push service's collapse key)
travel as RFC 8030 headers.

## What is checked, and where

`x verify` has **no PWA step** — its 21 steps are typecheck, lint, boundaries, filesize, package-shape, errors, unit, contract, live, job, exercise, e2e, eval, drift, contract-diff, budgets, seo, i18n, policy, manifest, roadmap. The two PWA checks that ship run in **`x doctor`** ([`packages/cli/src/cmd-doctor.ts:129`](https://github.com/developerz-ai/ultimate/blob/main/packages/cli/src/cmd-doctor.ts)), and report `@ultimat3/pwa`'s own codes rather than CLI twins of them.

| Check | Where | Fails on | `As of 2026-08` |
|---|---|---|---|
| Source icon present | `x doctor` | the 1024×1024 source PNG is missing, so install icons and OG images cannot be generated (`X_PWA_ICON_MISSING`) | **shipped** |
| Offline fallback route present | `x doctor` | no `site/` route serves the configured `pwa.offline.fallback`, so an offline navigation lands on the browser error page (`X_PWA_NO_OFFLINE_FALLBACK`). Judged against the route table (`describePages()`), never against a filename — it named `apps/web/app/offline.tsx`, which is not a route file at all, so the check was red for every app the framework ever produced and no invocation could clear it. `site/` only: `app/` allows `stream \| ssr`, only a `static` route is prerendered, and the worker precaches a rendered document — an `app/` fallback has none | **shipped** |
| SW scope | `@ultimat3/pwa` | the service-worker scope cannot serve the routes it precaches (`X_SW_SCOPE_INVALID`) | **shipped** |
| SW checksum | — | nothing computes one; `X_SW_HAND_EDITED` is reserved | **not built** |
| Strategy coherence | — | an `offline` value contradicting the route's `render` is accepted; `X_SW_UNCACHEABLE` is reserved | **not built** |
| Precache budget | `x build --target static` | warns past 5 MB and prints the number of files; no `x verify` step reads either | **a warning** |
| Retention config | `@ultimat3/core` | `defineConfig` refuses an `assets.retain` of the wrong shape or with `builds` under 1 (`X_CONFIG_INVALID`); the web role checks `disk` against the app's `defineStorage({ disks })` when it boots | **shipped** |
| Build ID present | `@ultimat3/pwa` | `generateServiceWorker` was handed an empty build id, so caches cannot be keyed and skew cannot be detected (`assertBuildId`) | **shipped** |
| Build ID *shape* | — | only emptiness is rejected. A timestamp or `latest` is accepted, and both defeat the immutable-namespace guarantee | **not built** |
| Offline fallback declared | `@ultimat3/pwa` | no `offline` block, or one with no `fallback` route — `generateServiceWorker` refuses with `X_PWA_NO_OFFLINE_FALLBACK` rather than building a worker that falls through to the browser error page | **shipped** |

`x test e2e` additionally asserts SW install, offline fallback rendering, and the version-skew reload path in a real browser. See [Testing](Testing).

## Rules

- Never hand-edit `sw.js`. Change the route, rebuild. **Convention, not a rule** — nothing checks it `As of 2026-08`.
- Never cache an authenticated response without an explicit `offline` field on the route.
- Never use a timestamp or `latest` as a build ID. **Convention, not a rule** — `assertBuildId` rejects only an empty one.
- Never force-reload a user without a grace period, except on a `--critical` deploy.
- Never cache a mutation. Offline writes are the tier-3 mutator queue's job.
- Never ship a PWA without an `offline.fallback` route — `generateServiceWorker` refuses (`X_PWA_NO_OFFLINE_FALLBACK`). A runtime refusal at build time, not a type error: `OfflineConfig` is passed as a `Partial`.

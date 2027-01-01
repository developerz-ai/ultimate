# 🖼 @ultimat3/render

The `route` primitive and the four render modes.

`bun add @ultimat3/render` · guide: [Routes And Render Modes](https://github.com/developerz-ai/ultimate/wiki/Routes-And-Render-Modes)

| Mode | Behavior | Use |
|---|---|---|
| `static` | built once, served as a file | marketing, docs |
| `isr` | static + background regen on tag/TTL | catalogs, profiles |
| `ssr` | per-request full render | fresh SEO pages |
| `stream` | static shell flushed instantly, holes streamed | **default for app pages** |

```ts
import { tag } from '@ultimat3/cache';
import { defineRoute } from '@ultimat3/render';
import { ld } from '@ultimat3/seo';

interface Post {
  readonly title: string;
  readonly excerpt: string;
  readonly cover: string;
  readonly publishedAt: string;
  readonly author: { readonly name: string };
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
  load:       ({ params }) => loadPost(params['slug'] ?? ''),   // once per render
  meta:       ({ data, url }) => ({ title: data.title, description: data.excerpt,
                                    og: { image: data.cover }, canonical: url,
                                    ld: [ld.Article({ headline: data.title, datePublished: data.publishedAt,
                                                      author: data.author })] }),
});

export function Page(props: { data: Post }) { /* the SAME object meta was given */ }
```

`prerender()` answers the pages to build: a bare string (a one-param route), a params object, or an
entry — `{ params, lastmod?, locales? }` (`PrerenderEntry`) — mixed freely. The build reads `params`
alone and renders every routed locale; `lastmod` (a `Date` or ISO 8601 with a zone) and `locales`
are what the page says of itself for the sitemap: its `<lastmod>`, and the locales it is listed and
cross-linked in. `enumeratePrerender()` answers params, `enumeratePrerenderEntries()` the entries.
A key outside the three, a `lastmod` that is neither a string nor a `Date`, or `locales` that is
not a list of names is `X_PRERENDER_FAILED`, naming the route file.

## `<Hole>`: a subtree that arrives after the first flush

`Hole` (from `@ultimat3/render`) marks what a `stream` page does not wait for. Its children are a
thunk or an async component, started after the shell left, in the request's context.

```tsx
import { Hole } from '@ultimat3/render';
import { Skeleton } from '@ultimat3/ui';
import type { JSX } from '@solidjs/web';

// Yours: the components and the read.
type View = (props: { rows?: readonly unknown[] }) => JSX.Element;
declare const Stats: View, StatsUnavailable: View;
declare const statsQuery: (input: object) => Promise<readonly unknown[]>;

const readStats = async () => <Stats rows={await statsQuery({})} />;

export function Page() {
  return <Hole fallback={<Skeleton lines={3} />} error={<StatsUnavailable />}>{readStats}</Hole>;
}
```

| Case | What happens |
|---|---|
| `stream` | `fallback` is in the first flush; holes fill in completion order; the document closes when the last one settles |
| `ssr`, `static`, `isr`, a test, `budgets` | one flush, so the hole is its children, inline. A hole's island is weighed; a throw is the render's |
| nested | inline inside the outer hole |
| a throw, or the 15 s deadline | `error`'s markup (default: hidden, empty), a log line, and `reportError(source: 'http')` |
| status, redirect | `load`'s: decided before the flush. Under the CLI a `setCookie()`/`setRedirect()` inside a hole is `X_STREAM_ALREADY_FLUSHED`, the hole's error markup |
| cancellation | each hole's `resolve` gets its own signal: aborted at its deadline (`X_TIMEOUT`) and on a disconnect; the CLI makes it the ambient `useContext().signal` |
| an idle socket | while a hole is open, `<!---->` every `keepAliveMs` (`DEFAULT_STREAM_KEEPALIVE_MS`, 1 s): a write resets Bun's `idleTimeout` |

`holeSink({ enter? })` from `@ultimat3/render/server` is the walk's sink (`renderToHtml(tree, { holes })`),
for a host assembling its own stream; `enter(signal, run)` is the host's scope for a hole's children.
`StreamHole` gains `error?` and `after?(outcome)` (asked on every reveal, failed ones too);
`hydrateRuntime(directives, { async: true })` is the runtime for a document still parsing.

## What a render tells the instrumentation bus

| Event | When | Payload |
|---|---|---|
| `render.page` | each `renderComponent` — every mode | `route` (the registered PATTERN, `/blog/:slug`; the file for an unregistered one) |
| `render.hole` | each streamed `<Hole>` fill | `route`, `hole` (its id) |
| `render.isr.regenerate` | each ISR generation, never each request that joined it | `route`, `path` |

Each is an internal span of the same name carrying `http.route`, and an event with `durationMs` and `error` on failure → [Observability](https://github.com/developerz-ai/ultimate/wiki/Observability).

## `load` is the one server-side data seam

Optional, and the only way a page gets data. It runs **once per render** and the result is handed
to both `meta` and the page component — the same object, never two resolutions, because a `<title>`
describing content the body does not contain is the failure this seam exists to prevent.

`meta` receives a context, not the bare data: `{ data, params, url, t }`. All four are needed for a
real `<head>` — the data for the content, `url` for the canonical, `t` because no user-facing
string may be hardcoded. A route that declares no `load` still gets `params` and `url` under the
same names it always had, so nothing that shipped has to change.

`As of 2026-07`, omitting `load` means the context IS the data: `meta` may read only what the
context supplies, and anything richer is a compile error naming the missing `load`.

```text
defineRoute({ /* … */ meta: ({ data }) => ({ title: data.post.title }) });
// Property 'load' is missing in type … but required in type '{ readonly load: RouteLoadFn<…> }'
```

A `text` fence, not a `ts` one, because it is the one example in this file that must **not**
compile — that is the whole claim. Without the rule the route compiled and rendered `undefined`
in a `<title>`.

A loader that throws is `X_ROUTE_LOAD_FAILED`, naming the path to fix — unless it threw an
`UltimateError` of its own, which passes through untouched: a policy denial or a missing row
already carries a better code and a better fix than any wrapper could. Membership is the framework's
brand, not a `code` property: an `ENOENT` is an `Error` with a string `code` too, and it gets
wrapped like any other loader failure.

A loader that wants the page to answer a **status** — a row the URL names and the table lacks —
returns its data through `withStatus(404, data)`. The same object comes back, so nothing about
`load`'s type, `meta`'s `data` or the page's props changes; every render mode reads the status off
it (`routeStatusOf`), and a 4xx or 5xx is `robots: noindex` by construction, applied by the
descriptor's `meta` after the route's own ran. Not a throw: a throw is the framework's error page,
outside the app's shell, and `As of 2026-09-07` that was the only way to a 404 — one adopter's
`/fleet/nope` rendered the right page and answered 200. A 3xx is `X_ROUTE_STATUS_INVALID`. A
redirect is `setRedirect(location, status)` from `@ultimat3/http`, called inside `load`: the page
path answers that 3xx before rendering a document, `private, no-store` unless the route declares a
`cache` (`As of 2026-09-24`, #525). The static export writes the document whatever the
loader said — a file has no status — and the build's measurer, which renders with `params: {}`,
never fails on a loader answering 404.

## `offline` and `meta` are required by the type

Not by a lint rule, not by a doc — by `RouteDefinition`. Axiom 3 lives in the type system:
a route that forgets its offline strategy or its `<head>` does not compile. `defineRoute`
re-checks both at runtime (`X_ROUTE_OFFLINE_MISSING`, `X_ROUTE_META_MISSING`) for JS callers
and generators.

`workerStrategy` (optional) answers the page from the copy the service worker keeps, before the
network: `'cache-first'` for a shell that changes only with a release, `'stale-while-revalidate'` to
renew it behind the answer. Refused on a page rendered for one visitor, whose copy would be answered
before the server is asked who is there (`X_ROUTE_MODE_INVALID`).

`hydrate` was the third, and is not, `As of 2026-08`. It is the one key the framework can work
out from the page's own declarations — see the island section — and requiring a value it already
knows is not enforcement, it is a second place to get one thing wrong.

## `defineRoute` returns a descriptor, not the object you passed

Two fields come back narrower than they went in, so nothing downstream branches on shape:

| Field | The declaration accepts | The descriptor always is |
|---|---|---|
| `meta` | `(ctx: RouteMetaContext) => RouteMeta \| Promise<RouteMeta>` | `(ctx) => Promise<RouteMeta>` |
| `budget` | omitted, or a `RouteBudget` | a `RouteBudget` — `{}` when undeclared |
| `hydrate` | omitted, or a `HydrateStrategy` | a `HydrateStrategy` — derived from the islands |
| `islands` | never written | the `IslandSpec`s this module declared, in order |

`meta` takes the **context**, never the bare data — the same `{ data, params, url, t }` the
declaration receives, all four required:

```ts
import type { RouteConfig, RouteMetaContext } from '@ultimat3/render';

type Post = { readonly id: string; readonly orgId: string; readonly title: string };

declare const config: RouteConfig<Post>;
declare const ctx: RouteMetaContext<Post>;   // { data, params, url, t }

const meta = await config.meta(ctx);   // always. sync or async declaration, one call
const js = config.budget.js ?? null;   // never config.budget?.js
```

No author is forced to write `async`, and a `meta` that throws synchronously comes back as
a rejection, so one `catch` covers both. The budget's *fields* stay optional:
`budget.js === undefined` still means "declared no JS budget", which is exactly what fails
a hydrating `site/` route below.

## Viewport fit and browser color scheme

Set either option in the object returned by `meta`. Both are emitted in the initial HTML `<head>`.

```ts
import { defineRoute } from '@ultimat3/render';

export const config = defineRoute({
  render: 'static',
  offline: 'runtime',
  meta: () => ({
    title: 'Gallery',
    description: 'An edge-to-edge gallery.',
    viewport: 'cover',
    colorScheme: 'dark',
  }),
});
```

`viewport: 'cover'` appends `viewport-fit=cover` to `width=device-width, initial-scale=1`.
Omit it to keep just the width and scale. Set `colorScheme` to `'light'` or `'dark'` for
browser-painted UI such as form controls and scrollbars. Omit it to keep `light dark`, regardless
of the viewport setting. It does not set the app's `theme.defaultMode` or its `theme-color`.

## `cache` on an `ssr` route

`defineRoute({ render: 'ssr', cache: 'no-store' | CacheHint })` replaces `ssrHeaders`' default
(`private, no-store` gated, `public, max-age=0, s-maxage=30, stale-while-revalidate=300` ungated).
`'no-store'` is `private, no-store`; a hint (`@ultimat3/http`'s `CacheHint`, minus `tags`) goes
through `cacheControl()`, and its `vary` joins the defaults. `As of 2026-09-24` (#525). The type is
`RouteCache`; `@ultimat3/http` is a dependency of this package for that type and for
`cacheControl` in the server half.

Every `ssr` document whose `cache-control` is not `no-store` carries `etag: "<contentHash(html)>"`
(strong; `compress` weakens it when it offers a coding), and the CLI answers a matching
`If-None-Match` with a 304. `As of 2026-11-12`.

## `post` — the page's URL also answers `POST`

`defineRoute({ render: 'ssr', …, post: 'unsubscribeOnboarding' })` binds `POST <this page's path>`
to the named action: its policy, idempotency and redirect, with the URL's query merged over the
posted fields (query wins). An RFC 8058 one-click `POST /correos/baja?t=…` with
`List-Unsubscribe=One-Click` reaches the action as `{ t, 'List-Unsubscribe': 'One-Click' }`, while
`GET` stays the confirm page. `@ultimat3/cli` mounts it in both boots; a name no action is
registered under is `X_ROUTE_POST_INVALID` at boot, as is `post` on a `static` page.

## `navigation` — how the client router treats a page

On a surface listed in `app.config.ts`'s `navigation.client` only (elsewhere it refuses the boot,
`X_ROUTE_NAVIGATION_INVALID`). Absent: swapped in on a click, never prefetched. Full rules:
[Client Navigation](../../wiki/Client-Navigation.md).

| `navigation` | The page |
|---|---|
| `'prefetch'` | may also be fetched on hover/focus — a GET that does nothing but render |
| `'document'` | always a real document load; carries no router |
| `'modal'` | `As of 26.1.0`. Shown OVER the page a visitor is on, in a native `<dialog>`, addressed by the hash (`/runs#/runs/new`); reload, Back/Forward and a pasted URL reopen it, a stale hash is just the page. A full load of its own URL is still the whole page — the server renders one document for both and names it a modal (`NAVIGATION_PRESENTATION_META`). Never prefetched |
| `{ modal: true, prefetch: 'intent' }` | `As of 29.1.0`. A `'modal'` whose GET only reads (a peek, a detail view): also fetched on hover/focus/touchstart, as `'prefetch'` is. Read it with `navigationModeOf` / `navigationPrefetches`, never by comparing against a string |
| `'modal'` with `modalReserve: '30rem'` | `As of 2026-11-30`. A `'modal'` whose loading frame has that minimum height (`1rem`–`80rem`, `isModalReserve`) until its document arrives. A reserve close to the loaded content reduces the height change. Also works with `navigation: { modal: true, prefetch: 'intent' }`; `{ modal: true }` alone is refused (`isRouteNavigation`). Read it from the route's `modalReserve` |

**A modal opens on the click** (`As of 29.1.0`). Every document of a surface with a modal route
names those routes (`<meta name="ultimate-modals">`, `modalRouteList` — most specific first, with
the pages that outrank one as `!<pattern>`) and the frame's words in its locale (`ui.close`,
`ui.loading`). A click on a link to one, `openModal(path)` or a hash addressing one opens the
dialog in the same task: `[data-x-modal-body][aria-busy="true"]` with a skeleton, and a close button
(`[data-x-modal-close]`, a `type="button"`, never a `<form>`). The answer fills it; closing it first aborts
the request and pushes nothing; an answer that is no modal takes it down and is handled as before.
The dialog is opened with `show()` + `showPopover()`, never `showModal()`, whose inert document
restyles every element beneath (124 ms of RecalcStyle on a 7,011-element page at 4x CPU, against
2.6 ms) — `aria-modal`, focus containment and Escape are the router's. Numbers and rules:
[Client Navigation](../../wiki/Client-Navigation.md#opening-on-the-click).

Declared on the route, never on a link: the route is the one place that covers every way of
reaching a page — a link, a redirect after a POST, a pasted hash.

From code — an island, an app script — `navigate(url, { replace? })`, `refresh()`,
`openModal(path)` and `closeModal()` go through the router when the page has one and fall back to
`location.assign`/`replace`/`reload` when it does not; they import the router's type only. An
island imports them from **`@ultimat3/render/client`**, never the barrel — see
[Two entry points](#two-entry-points). `navigate()` to a fragment of the page on screen (`#top`,
same path and query) is the browser's scroll, as a click on that link is: no fetch, no swap. [Navigating from code](../../wiki/Client-Navigation.md#navigating-from-code).

`refresh()` is the same page for the same visitor (`navigation-refresh.ts`): no view transition,
focus kept on the control the visitor was in (`markFocus`/`restoreFocus` in `navigation-dom.ts`: by
`id`, else `name` in its form, else `[data-row]` + tag + place), no announcement, a navigation in
flight never aborted for it, nothing under an open modal. `scheduleRefresh()` (`refresh-idle.ts`,
on `/client`) is "a channel said the page changed": one running, one owed, held while the tab is
hidden, a dialog or popover is open, a field has focus, text is selected, a navigation runs or
within `QUIET_MS` (1 s) of input; nothing after a lost session and nothing without the router.
[Client navigation](../../wiki/Client-Navigation.md#refresh-is-the-same-page).

## Mode invariants, checked at registration

| Mode | Invariant | Error if violated |
|---|---|---|
| `static` | no per-request state — no `policy`, no `revalidate` | `X_ROUTE_MODE_INVALID` |
| `isr` | needs a trigger: `revalidate.tags` or `revalidate.ttl`; **no `policy`** — one cached document per URL cannot answer two actors; every `revalidate.tags` entry must be a purgeable CDN key (no whitespace, no comma) | `X_ROUTE_MODE_INVALID` |
| `ssr` | cannot be prerendered | `X_ROUTE_MODE_INVALID` |
| any but `ssr` | declares no `cache` — `static`/`isr` headers are the mode, a `stream` is always `private, no-store` | `X_ROUTE_MODE_INVALID` |
| gated (`policy`) | its `cache` is never `public`/`immutable` — one actor's document in a shared cache | `X_ROUTE_MODE_INVALID` |

Plus surface rules: `site/` allows `static | isr | ssr`, `app/` allows `stream | ssr`, and a `site/` route that opts into hydration without a `budget.js`
is a build error.

## The route table is the single source of route truth

`registry.ts` maps file paths to URLs and `describePages()` projects the table into a
sorted, JSON-safe descriptor list. Every downstream generator reads that one table.

| File | URL |
|---|---|
| `site/page.tsx` | `/` |
| `site/pricing/page.tsx` | `/pricing` |
| `site/(marketing)/about/page.tsx` | `/about` |
| `site/blog/[slug]/page.tsx` | `/blog/:slug` |
| `site/docs/[...path]/page.tsx` | `/docs/*path` — `compilePattern` matches the bare `/docs` too, the path the static build writes for an empty rest |
| `app/dashboard/page.tsx` | `/dashboard` |

The URL is the **directory** path under the surface; the filename names the kind of file, never a
URL segment. One spelling — `page.tsx` under `site/` and `app/` — and `registerRoute` refuses anything else
with `X_ROUTE_FILE_INVALID`, a file under `api/` included: `api/` holds the actions and queries
`defineApi()` collects, and a wire format an action cannot speak is a plain HTTP route in the
`routes` runtime override. `index.tsx` is not
a page. Two spellings would make "is this file a route?" undecidable for the module scan, the
boundary walk, `sw.js` and the author reading the folder; one spelling also co-locates
`page.tsx` + `page.module.scss` + `page.test.ts`, and gives `[slug]/` its own stylesheet.

Consumers: `x.manifest.json`, the `/_x` routes panel, `sitemap.xml`, `sw.js`
(`@ultimat3/pwa` takes descriptors as data — tier 4 packages never import each other).

## `site/` cannot import `app/` — build error, resolved transitively

```
X_SURFACE_BOUNDARY: site/ imported app/
  cause: site/pricing/page.tsx → shared/ui/button.tsx → app/charts/sparkline.tsx
  fix:   x fix boundary site/pricing/page.tsx   (or move sparkline out of shared/ui)
```

The failure this prevents, in order:

1. Someone puts `<Button>` in `shared/ui/` — correct, both surfaces need buttons.
2. A dashboard needs a button with an inline trend line, so `<Sparkline>` joins the same
   file and pulls in the charting library.
3. `site/pricing` imports `<Button>`.
4. The highest-intent page in the product now ships chart.js. Nothing broke, nothing
   warned, LCP regressed 900ms, discovered a quarter later by a Lighthouse audit nobody
   scheduled.

The import that costs you is three hops from the file anyone reviewed, so
`checkSurfaceBoundary()` walks the whole value-import graph. `import type` edges are erased
at build time and therefore never carry the boundary. `shared/` is a leaf; `app/ → api/` is
types-only.

## One interactive component on a static page

`island()` — a marketing page with a contact modal, a docs page with a search box, a pricing page
with a plan toggle. The page stays `render: 'static'`; the modal is the only JavaScript on it.

```tsx
import { defineRoute, island } from '@ultimat3/render';

const ContactModal = island({ src: './contact-modal.island.tsx', props: ['subject'] });

export const config = defineRoute({
  render: 'static', offline: 'runtime',
  meta: ({ t }) => ({ title: t('pricing.title'), description: t('pricing.description') }),
});

export function Page() {
  return <main><h1>Pricing</h1>
    <ContactModal subject="pricing"><button>Contact us</button></ContactModal>
  </main>;
}
```

### Declaring the island is the whole declaration

That route says `render` and `meta` and nothing else, and it is the same route that used to spell
out three things. `hydrate` and `budget.js` are **derived from `island()`**, `As of 2026-08`:

| Omitted | Derived | Overridden by |
|---|---|---|
| `hydrate` | `'interaction'` when the module declared an island, `'never'` when it did not | stating `hydrate` — the only way to say `idle` or `visible` |
| `budget.js` | the surface baseline + 20kb (`site/` → `20kb`, `app/` → `34kb`) | stating `budget: { js }` |

Both were required and both were punished: an island on a route still at `'never'` is
`X_ISLAND_NOT_HYDRATED`, and a `site/` route off `'never'` with no `budget.js` is refused at
registration. Two failures for one omission the `island()` call above had already answered.

20kb because a Solid island cannot cost less. Measured through `buildIslands`, minified and
**uncompressed** — `budget.js` is raw bytes on disk, never a gzip or brotli size — against
production Solid, `As of 2026-08`:

| Island | Bytes |
|---|---|
| `render(() => <p>hello</p>, el)` — the floor, before an author writes a line | 12,588 |
| a signal, a button and reactive text | 13,663 |
| `settings.island.tsx`, the heaviest island this repo ships | 17,797 |
| one directive's hydration runtime at `hydrate: 'idle'`, what an `app/` island gets from `defaultHydrate` | 2,284 |
| the same at `'interaction'`, which is what an island route declaring no `hydrate` gets | 2,193 |

17,797 + 2,284 = **20,081** — the heaviest island this repo ships, plus the costlier of the two
runtimes an app pays without writing a number down. `idle` became the costlier on 2026-09-22, when
it learned to catch a press made before it mounted and replay it through the same `catchUp` as
`interaction`; what each has grown by since, and why, is in the test named below.
`DEFAULT_ISLAND_HYDRATE` is `'interaction'` ([`route.ts:34`](src/route.ts)) at 2,193.

The default is **20,480** (20kb), the next whole kilobyte above that number: 399 B of headroom,
and under 2× 20,081 — so a route that bundles the same
island twice is still refused. All three clauses are assertions in
[`island-budget.test.ts`](src/island-budget.test.ts)'s `DEFAULT_ISLAND_JS_BYTES` block, against the
measured table above; a default that stopped clearing the floor, or stopped being a ceiling, is red.

It was **4kb** until `As of 2026-08`, sized from `contact-sales.island.tsx` — 875 B of chunk, and
no `solid-js` import anywhere in it. Calibrating a JSX budget on the one island shape that does not
pay the JSX runtime put the default a factor of three below the floor of every island that does:
no `budget.js` under 4096 was reachable on any surface, because the allowance is measured ABOVE the
baseline and not against it. (Its second number was wrong too — one directive's hydration runtime
was 615 B at `idle` and 881 B at `interaction` when that default was set, never 1,019. The table
above is what it measures today.)

Still a ceiling and not a pass: exceeding it is `X_BUDGET_EXCEEDED`, naming the island. An island
that pulls a design system in — `@ultimat3/ui`'s `<Switch>` measures 36,335 B — writes its own
number down, which is the point of the field.

`island()` goes **above** `defineRoute`, where JavaScript already puts a `const` the page uses:
`defineRoute` drains the declarations made before it. Below it, the route resolves to `'never'` and
the render fails loudly with `X_ISLAND_NOT_HYDRATED`, whose fix names both repairs.

An island still declares no strategy of its own. One spelling for "this route hydrates" — the
route's — because two islands wanting different timings would leave `RouteDescriptor.hydrate`, which
`sw.js`, the web manifest and `x routes` all read, with no single true answer.

| The route says | The island says |
|---|---|
| `hydrate` — WHEN it wakes, once, for the whole route, and only when the default is wrong | `src` — WHICH module, and `props` — what it may receive |
| `budget.js` — how many bytes that is allowed to cost, when 20kb is not the number | `tag`, `events`, `rootMargin` — how the wrapper behaves |

### An island node is a JSX child

`island()` returns a component, and `<ContactModal />` is an ordinary element call. That took work:
an app types its JSX with `jsxImportSource: @solidjs/web`, whose `JSX.Element` is a type **alias** —
unaugmentable — and whose only object-shaped member is `ArrayElement`. `IslandNode` is therefore a
branded (empty) array, which is what makes it assignable. Until `As of 2026-08` it was a plain
object and every `<ContactModal />` in an app was **TS2786**, so the feature was reachable only
through `h(ContactModal, …)` — which is exactly what the framework's own tests used, and why
nobody saw it. `type-pins.tsx` holds the claim now: it writes the JSX an author writes, and `tsc`
reads it.

### Declared by specifier, never by import

`src` is a string. The page never imports the client module, so:

- **there is no import edge** for the bundler or `checkSurfaceBoundary()` to follow from
  `page.tsx` into the island — the static page's graph cannot grow the island's dependencies;
- **the component cannot close over anything.** A string does not capture a database handle,
  a request, an actor or a row. There is no scope to leak.

`.island.tsx` is the one spelling, for the reason `page.tsx` is: a file ships to the browser if
and only if its name says so, decidable by `grep` and by the bundler without opening it. Anything
else is `X_ISLAND_INVALID`, and the fix is the `git mv`.

### Props are the only channel, and they are checked

| Rule | Failure |
|---|---|
| every prop is declared in `props: [...]` | `X_ISLAND_PROPS_INVALID`, naming each undeclared key |
| every value is JSON — no function, `Date`, class instance, `bigint`, `undefined`, cycle | `X_ISLAND_PROPS_INVALID`, naming the path and the type |
| serialized props ≤ `ISLAND_PROPS_MAX_BYTES` (16,384 B) | `X_ISLAND_PROPS_INVALID`, naming the heaviest props with their bytes |

`<ContactModal {...post} />` fails and names `email`, `passwordHash` — every column the spread
would have shipped. The type refuses it first (`type-pins.tsx` pins that); the render refuses it
second, which for `static` and `isr` is build time. `children` are the server-rendered shell and
are never serialized.

`X_ISLAND_PROPS_INVALID` is a **declared 500** in `@ultimat3/http`'s status table `As of 2026-09-05`.
It is the author's fault and never the caller's, so 500 is the class — but until it had a row it
was an *unclassified* 500, and `problem+json` blanks the cause of one of those outside dev. A
34-row catalog over the cap took a page down with a document that said "the details are in this
process's logs" about an error whose whole value is the sentence naming the prop and its bytes.

### Large data rides over a query endpoint, after mount

The props bag is inlined **verbatim** in the document, as `<script type="application/json">`, on
every request — and `x verify`'s `budgets` step counts a JSON-typed script as data, not JS, so
`budget.js` never sees a byte of it. `ISLAND_PROPS_MAX_BYTES` is the only ceiling on that channel.
It is **16 KiB** `As of 2026-09-05` (it was 4 KiB, and a 34-model catalog at 8,812 B was a 500): a bag
comparable in size to the island's own code (`DEFAULT_ISLAND_JS_BYTES` derives 20 KiB for `site/`,
34 KiB for `app/`), ~3-4 KiB gzipped, under 100 ms on a 3G-class link. The constant's own comment
carries the arithmetic.

A list that is the same on every request is not a prop — it is a **dataset**, and under the cap
or over it the page is the wrong place for it: it renders into every document, is cached with
none of them, and is parsed before first paint. The props are what the island needs to draw its
first frame — an id, a count, and the URL of the read that answers the rest:

```ts
// page.tsx — the props are the id and the endpoint, never the rows
import { queryPath } from '@ultimat3/core';
import { island } from '@ultimat3/render';

const Dispatch = island({
  src: './dispatch.island.tsx',
  props: ['hostId', 'models', 'modelsEndpoint'],
});

export const DispatchFor = (host: { readonly id: string }) =>
  Dispatch({ hostId: host.id, models: [], modelsEndpoint: `${queryPath('modelList')}?limit=100` });
```

```tsx
// dispatch.island.tsx — one GET after mount, cached by the browser like any read
import { createSignal } from 'solid-js';
import { render } from '@solidjs/web';

type Model = { readonly id: string; readonly label: string };
type DispatchProps = {
  readonly hostId: string;
  readonly models: readonly Model[];
  readonly modelsEndpoint?: string;
};
const Picker = (props: { readonly models: readonly Model[] }) => <ul>{props.models.length}</ul>;

export function mount(el: HTMLElement, props: DispatchProps): () => void {
  const [models, setModels] = createSignal<readonly Model[]>(props.models);
  if (props.modelsEndpoint !== undefined) {
    fetch(props.modelsEndpoint, { credentials: 'same-origin' })
      .then((response) => response.json())
      .then((rows: readonly Model[]) => setModels(rows));
  }
  // The disposer, returned: the client router calls it on navigation (X_ISLAND_DISPOSER_MISSING).
  return render(() => <Picker models={models()} />, el);
}
```

`models: []` keeps the island's first frame honest (an empty picker, not a missing one) and
`queryPath` is the same derivation the typed `client()` uses, so the URL cannot drift from the
route. The `fix:` line of an over-cap `X_ISLAND_PROPS_INVALID` names exactly this edit, with the
heaviest prop's own name in it.

At **verify** time the overflow is a finding, not a runtime surprise: an `app/` page with an
island derives a budget, the `budgets` step's build renders every budgeted route to weigh it, and
a render that throws `X_ISLAND_PROPS_INVALID` is reported under that code — the island, the prop,
its bytes — rather than as an `X_BUDGET_UNMEASURED` whose fix is to go and read the build's list.
A prop that only exists per request (the row behind `[id]`) is still measured at the route's
pattern with empty params, so a static over-cap prop is caught, and a per-request one is caught
by the request that carries it.

### It counts against the route's budget

```ts
import { hydrateRuntime, islandCollector } from '@ultimat3/render';
import { renderToHtml } from '@ultimat3/render/server';

type CollectorInput = Parameters<typeof islandCollector>[0];
declare const file: CollectorInput['file'];
declare const resolve: NonNullable<CollectorInput['resolve']>;
declare const config: { readonly hydrate: CollectorInput['hydrate'] };
declare const page: Parameters<typeof renderToHtml>[0];
declare const document: { body: string };

const collector = islandCollector({ file, hydrate: config.hydrate, resolve });
const html = await renderToHtml(page, { islands: collector });
document.body += hydrateRuntime(collector.directives);   // the one thing left to remember
```

Declaring an island is what puts a `budget.js` on the route — `defaultIslandBudget(surface)`,
applied by `registerRoute`, so a page that declares one is charged without saying so. **Weighing it
is `x verify`'s `budgets` step**, which measures the emitted document against the manifest's
per-route budget and fails with `X_BUDGET_EXCEEDED`.

**Removed `As of 2026-08-23`** (breaking): `routeJsBytes`, `graphFor`, `checkBudget`, `checkBudgets`, `assertBudget` and
the `Island` / `BundleGraph` / `RouteBytes` / `BudgetReport` types. They were a second, graph-based
answer to the same question that nothing in the framework ever asked — the gate has always been the
CLI's. `parseByteBudget` (the `'40kb'` grammar) and `defaultIslandBudget` stay.

`entry.islands` is filled from `config.islands` at registration and from nothing else, so a declared
island is on the record even on a route no render has touched. It was `input.islands ?? []` and
nothing ever passed `islands`; `RegisterRouteInput` no longer carries the key, because the only
thing a caller could do with it was un-declare an island.

An island on a route that resolves to `hydrate: 'never'`, or rendered with no collector, is
`X_ISLAND_NOT_HYDRATED` — inert markup either way. With `hydrate` derived it means one of exactly
two things, and the `fix:` names **the one that is yours**: the route stated `'never'` next to an
island (remove it), or the `island()` call sits below the `defineRoute` that would have drained it
(move it up). The throw site tells them apart by asking whether that declaration is still waiting to
be drained. A `'never'` route is also left with no derived budget, deliberately — a ceiling there
would paper over the contradiction.

### "Booted" and "mounted" are different facts, and the DOM says which

| In the DOM | Means |
|---|---|
| `data-x-island`, `data-x-hydrate` | **declared** — emitted for every island, `'never'` included |
| `el.__x` set, neither marker | **importing** — the chunk was requested, `mount()` has not settled |
| `data-x-mounted=""` | **running** — `mount()` resolved |
| `data-x-failed="<message>"` | **failed** — `mount()` rejected or its chunk never arrived, and this is why |
| `data-x-failed="404"` | **failed** — the server refused the chunk with this status, so the value is not always a message |

`el.__x` is assigned when `import()` is *called*, so on its own it cannot tell a chunk still
downloading from one whose `mount()` threw — and the second is the half that gates a deploy. Both
markers are set by the runtime, never by `emitIslandAttributes`: the server does not know the
answer. A rejection still rethrows, so `el.__x` stays rejected and the `interaction` replay queue is
never flushed into an island that did not mount. A chunk that never arrived is asked for again by
the next press, or for `visible` when the island comes back into view, and the marker goes when it
mounts. The runtime asks by itself too, `As of 2026-12`: it looks at the chunk's address after one to
three seconds, and while nobody answers there, or a `5xx` does, it looks again after twice as long, up
to a pause of 16 to 48 s: one question a pause for each script, however many islands wait for it. So an
island whose script a restart cut off comes back when the server does. A `retry-after` is waited for. A
`4xx` is final after one more import, and the marker then holds the status, also after a later press: `[data-x-failed='404']` is an
island a deploy took away, which a stylesheet can answer with no script. A `mount()` that threw is not
run again.
`ISLAND_MOUNTED_ATTRIBUTE` and `ISLAND_FAILED_ATTRIBUTE` are exported so a reader (`x shot`, an app's own test) names them once.

`IDLE_HYDRATE_TIMEOUT_MS` (2000) is the `requestIdleCallback` deadline the `idle` runtime is built
from, exported for the same reason: anything waiting for hydration has to wait at least this long,
and a second copy of the number is a settle that shoots early and calls a healthy page broken.

**A held island** (`data-x-hold`, `As of 2026-10`) is one whose server markup must not paint before
it mounts — an offline reload's cached count under a queued write (#506). The collector's
`hold: (src) => boolean` names them (the host's call: `@ultimat3/cli` holds, on a document that
carries the page boot, the realtime islands that read the record store or the outbox — never one
that only follows a channel's events); the wrapper is `visibility:hidden` from its first byte, the
runtime boots it at once whatever the strategy, and reveals it when `mount()` settles either way or
at `ISLAND_HOLD_MS` (3000), whichever comes first — and at the same cap by CSS alone (`ISLAND_HOLD_REVEAL`, keyframes in `@ultimat3/ui`'s `global.scss`), so a page with no script still shows the markup — and at once, not at the cap, where the browser says scripting is off (`@media (scripting: none)` in the same sheet). Only a page holding an island pays for that part
of the runtime, and `HYDRATE_RUNTIME_BODIES` carries both variants.

## Two entry points

**Split 2026-08-22, and every claim in this section holds `As of 2026-08`.**

`@ultimat3/render` is the **client** half — the `route` primitive, the JSX factory, islands,
hydration, `<head>`, the route table. It bundles for the browser, and
`scripts/browser-barrel.test.ts` builds it that way and asserts it.

`@ultimat3/render/server` is the **build-time** half — the `.tsx`/`.scss` Bun loaders and the
render pipeline. It imports `sass` and `node:url`, so it never reaches a browser bundle.

The two are **disjoint**: no name is on both, and a file needing both imports both. That is the
price of the split and it is the point of it — a single barrel could not be bundled for the
browser at all, because `node:url`'s browser polyfill exports neither `fileURLToPath` nor
`pathToFileURL` and the build fails at link time. No `sideEffects` value fixes that (measured:
`false`, `[]` and an array naming only `errors.ts` all fail identically) — only not importing it
does.

**Importing `@ultimat3/render/server` installs the `.tsx`/`.scss` loaders**, once, as a module
side effect. Anything that loads an app's source — `x dev`, `x build`, `server.ts`, a test that
`await import()`s a `page.tsx` — reaches it before the module it loads.

`@ultimat3/render/client` is the **browser** entry — what an island or a page script calls:
`navigate`, `refresh`, `openModal`, `closeModal`, `NavigateToOptions`,
`NavigationModalPathInvalidError`, `NAVIGATE_EVENT`, `NAVIGATED_EVENT`, `NAVIGATION_ERROR_EVENT`,
`NAVIGATION_MODAL_ATTRIBUTE` (the `data-x-modal` the router marks its `<dialog>` with — style
`dialog[data-x-modal]` off the constant, never a restated string), `disposeIslands`,
`mountOver`, `IslandDraw`, `scheduleRefresh`.
The barrel bundles for the browser but its `sideEffects` keeps `errors.ts` — render's code table,
and core's and schema's titles tables behind it — in every chunk that reaches it; this entry's
graph is the navigation helpers plus `@ultimat3/core/page` (`client-bundle.test.ts`). `As of
2026-10-08`, an island whose body is `refresh()`: 9,323 B minified from the barrel, 216 B from
`/client`. The barrel keeps the same names, for compatibility.

```ts
import { navigate, refresh } from '@ultimat3/render/client';
```

**`disposeIslands(root, kept?)`** (`island-dispose.ts`, `As of 2026-10`) is the one protocol for
letting go of mounted islands: every island under `root` — `root` too, when it is an island's
wrapper — has what its `mount` returned called once its boot resolves, an island whose boot never
started is settled so it mounts nothing, and the count of boots settled is returned. Idempotent
per island: a second call over the same subtree runs no disposer twice and returns 0. The router
calls it on the body it swaps out and on a modal it closes. An island that replaces markup holding
other islands calls it on each element it drops (attached or already detached), instead of reading
the runtime's private `el.__x`:

```ts
import { disposeIslands } from '@ultimat3/render/client';

/** The nodes an island is about to take off the page for good. */
export function release(dropped: readonly Node[]): void {
  for (const node of dropped) if (node instanceof Element) disposeIslands(node);
}
```

**`mountOver(el, draw)`** (`island-mount.ts`) is how an island's `mount` replaces
its server markup: it clears `el`, calls `draw(el)` and answers the disposer `draw` returned. A
draw that THROWS puts the server's nodes back — the same nodes, in order, the half-rendered tree
taken out — and rethrows, so the runtime still marks the root `data-x-failed` and
`/x-client-errors.js` reports it once. Without it, a render throw leaves a blank box. Every
`x g island` / `x new` island is written as
`return mountOver(el, (root) => render(() => <Island {...props} />, root));`; an older app's
islands are found by the shipped guard `x g guard island-mount-clears` (`X_ISLAND_MOUNT_CLEARS`).
2,404 B minified. Framework-neutral: the draw is the caller's, so this package takes
no `solid-js`.

**What the visitor did before the mount goes into the live copy** (`As of 2026-12`): text, a pick, a
tick, focus and caret, an open popover, a `<details>` they are in, a scroll. The copy is found by
`id`, else by a `name` only it has, else by its place among its equals; none found, nothing is
restored, never another field.

| The visitor | The island hears |
|---|---|
| typed or picked | `input`, then one `change`: at once, or on leaving a field still focused |
| ticked | one `click` |
| touched nothing, or the browser restored an old value on Back or a reload | nothing; the island's own value stands |

The proof of an edit is a trusted `input` or `change`, marked on the field by the hydration runtime
from the moment it runs; text typed before that is lost.

Never carried: a password, a hidden or file input, a disabled or read-only field, a pick the island no
longer offers, a `contenteditable`.

## Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `AssetMissingError` | `X_ASSET_MISSING` | `src/errors.ts` |
| `IslandInvalidError` | `X_ISLAND_INVALID` | `src/errors.ts` |
| `NavigationModalPathInvalidError` | `X_NAVIGATION_MODAL_PATH_INVALID` | `src/navigation-errors.ts` (re-exported by `src/errors.ts`; also on `/client`) |
| `RouteDuplicateError` | `X_ROUTE_DUPLICATE` | `src/errors.ts` |
| `RouteModeInvalidError` | `X_ROUTE_MODE_INVALID` | `src/errors.ts` |

## Public API

`†` marks a name on `@ultimat3/render/server`; `‡` a name also on `@ultimat3/render/client`.

| Export | Owns |
|---|---|
| `defineRoute` | the `route` primitive |
| `withStatus`, `routeStatusOf` | the status a loader answers, carried on its data; 200 when nothing asked |
| `island`, `islandCollector` | one interactive component on a static page |
| `asset`, `setAssetResolver`, `assetPathProblem`, `AssetPath` | `asset('assets/x.avif')` → the content-hashed URL of a public site file; the table is the CLI's ([Static Assets](../../wiki/Static-Assets.md)) |
| `MODE_SPECS`, `assertModeShape`, `assertModeInvariants` | the mode invariant table |
| `registerRoute`, `describePages`, `routeFor`, `routePathFromFile` | the route table; `routeSnapshot()` / `restoreRoutes(snapshot)` put it back exactly (tests — `@ultimat3/testing`'s file boundary) |
| `registerMountedRoutes`, `RouteMount`, `RouteMountInput`, `MountedRouteInput` | routes a package mounts with no surface file: listed by `describePages()` with `mount: { by, permissions }`, absent from `routeEntries()` |
| `checkSurfaceBoundary`, `surfaceOf` | the hard boundary |
| `renderStatic`†, `enumeratePrerender`† | build-time render, content hashing |
| `isrController`†, `invalidateAndRevalidate`† | SWR + single-flight + tag triggers |
| `isrKey`†, `isrRequestUrl`†, `undeclaredQuery`†, `isrRouteFor`† | the one derivation of an `isr` store key — the path in `@ultimat3/http`'s `canonicalPath` spelling, so every spelling the router answers with a page is that page's one entry — the request URL narrowed to `revalidate.query`, and the route a key reads back as (a key no route owns is never stored) |
| `noStore`, `routeNoStoreOf` | a loader's "do not keep this answer" — a mark on the data, like `withStatus`; read by `isr` |
| `noStore(data, { keepStored: true })`, `routeKeepsStoredOf`, `NoStoreOptions` | the same for a page built while its source was down: the stored copy stays, answered stale, and later requests try again |
| `renderSsr`†, `streamResult`† | the per-request modes |
| `renderToHtml`†, `renderComponent`†, `stylesFor`† | the server JSX writer and the surface's css |
| `claimStylesheets`† | a package claims its own directory's stylesheets for ONE surface, so the other surface's documents never carry them |
| `installRenderLoader`†, `compileStylesheet`† | the `.tsx`/`.scss` loaders, installed on import |
| `setSassCacheDir`†, `sassCompilations`† | where the Sass compile cache lives (`.x/cache/sass` under cwd; a container's is the image's prebuilt store) and how many compiles this process ran instead of reading one |
| `emitIslandAttributes`, `hydrateRuntime`, `HYDRATE_RUNTIME_BODIES` | the four hydration strategies, and every body the runtime script can hold — a host hashes that list into `script-src`, because the runtime is emitted inline and no `render: 'static'` file can receive a nonce |
| `ISLAND_MOUNTED_ATTRIBUTE`, `ISLAND_FAILED_ATTRIBUTE`, `IDLE_HYDRATE_TIMEOUT_MS` | what hydration looks like from outside the page |
| `ISLAND_HOLD_ATTRIBUTE`, `ISLAND_HOLD_MS`, `ISLAND_HOLD_REVEAL` | a held island's marker, and the cap after which it shows its server markup regardless |
| `parseByteBudget`, `defaultIslandBudget` | the `'40kb'` budget grammar, and the ceiling a declared island earns |
| `renderHead`, `themeScript` | `<head>` merge + the one inlined script; it stamps `data-theme` and, beside it, the fallback itself as `data-theme-default` for `@ultimat3/ui`'s `clearTheme`/`watchOsTheme` |
| `zoneScript`, `zoneScriptBody` | `time.detect`'s inline script, `app/` documents only: writes `x_timezone_detected` from `Intl`'s zone, which `@ultimat3/http` ranks below every chosen zone. Under 200 B; tag and CSP hash from one body |
| `clientNavigationTags`, `linkVerdict`, `formVerdict`, `responseVerdict`, `reusable`, `mayPrefetch`, `NAVIGATION_*` (`NAVIGATION_ERROR_EVENT`‡), `NAVIGATE_EVENT`‡, `NAVIGATED_EVENT`‡ | the client router's document tags and its pure rules; the router itself is `@ultimat3/render/navigation`, built and served by the CLI |
| `navigate`‡, `refresh`‡, `openModal`‡, `closeModal`‡, `NavigateToOptions`‡, `NavigationModalPathInvalidError`‡ | navigating from code: the router when the page has one, the browser's own load when not. Import from `/client` in an island |
| `scheduleRefresh`‡ | a `refresh()` once the visitor is idle, coalesced; never a reload |
| `disposeIslands` (on `/client` only) | dispose the islands mounted under an element: what the router does on a swap, for an island that drops markup holding other islands |
| `mountOver`, `IslandDraw` (on `/client` only) | an island's `mount` that clears the server markup for the live render and restores it when the render throws |
| `modalAddress`, `modalLocation`, `addressOf`, `presentation`, `modalHistory`, `leaveModal`, `NAVIGATION_PRESENTATION_META`, `NAVIGATION_MODAL_ATTRIBUTE` | route-presented modals (`navigation: 'modal'`): the hash grammar, when an answer is a modal, and what leaving one does to history |
| `declaresModal`, `reserveFor`, `parseModalRoutes`, `modalRouteList`, `ModalRoutes`, `NAVIGATION_MODALS_META`, `NAVIGATION_MODAL_BODY_ATTRIBUTE`, `NAVIGATION_MODAL_CLOSE_ATTRIBUTE`, `NAVIGATION_MODAL_SKELETON_ATTRIBUTE` | the modal that opens on the click: the meta naming a surface's modal routes (composed by the server, read by the router) and the frame's attributes, styled by `@ultimat3/ui`; `reserveFor` reads the loading height a matched modal reserved |
| `WORKER_STRATEGIES`, `WorkerStrategy` | what `workerStrategy:` takes: `'cache-first'`, `'stale-while-revalidate'` |
| `isRouteNavigation`, `navigationModeOf`, `navigationPrefetches`, `isModalReserve`, `MODAL_RESERVE_MIN_REM`, `MODAL_RESERVE_MAX_REM`, `RouteNavigationDeclaration`, `RouteModalPrefetch`, `ModalReserve` | `navigation:` read back: the spellings, which mode, prefetched or not, the loading frame's reserved height |
| `@ultimat3/render/adapter` | the `isrStore` port (`IsrStore` and its entry shapes) and `AssetResolver`, the table `setAssetResolver` installs |
| `clientPathStyleTags`, `CLIENT_PATH_STYLE_META` | `<meta name="ultimate-path-style">` — the action path style the server serves, for the browser's typed client. No tag for `'resource'`, the default |

## Notes

- **ISR** serves stale instantly, regenerates single-flight (a burst renders once), and
  registers each rendered page in `@ultimat3/cache`'s invalidation graph as an
  `isr-route` dependent of its `revalidate.tags`. So
  `action({ cache: { invalidates: [tag.post] } })` reaches ISR in the same hop as memo,
  LRU, Redis and the CDN, and regenerates exactly the dependent pages — nobody lists
  pages by hand, so nobody forgets one. `controller.attach()` installs it as the
  framework's `Revalidator`, and the function it returns releases **both** halves — the
  dependents and the revalidator slot, the latter only while it is still this controller's.
  The default store (`memoryIsrStore`) is capped at `DEFAULT_ISR_MAX_ENTRIES` (1,000) pages
  AND `DEFAULT_ISR_MAX_BYTES` (256 MiB of `html.length`; `memoryIsrStore({ maxEntries, maxBytes })`),
  least recently USED evicted first — a hit moves a page to the back, a stale mark does not, and a
  page larger than the whole byte cap is not kept.
  `storageIsrStore({ disk, maxEntries?, maxBytes?, sweepEvery?, prefix? })` is the SHARED store:
  pages and tag-fence tokens as objects on any disk with `put`/`get`/`delete`/`list` (`IsrDisk` —
  `@ultimat3/storage`'s `StorageDriver` as it is), so every replica reads one copy. Each BUILD
  has its own, in a store of yours too: a page names its build's stylesheet and islands, which the
  next build does not serve. The build is the key's last parameter (`__x_build`; none for a
  controller with no `buildId`), a bust on any build reaches the copies of all, each as
  its route declares: marked stale, or under `'purge'` deleted; so do `markStale(path)`, which lists the
  store to find them, and `forgetAll()`. During a
  deploy the store holds each page once per build. No object's name is over 201 characters: a longer
  address goes on in a directory, under `long/`. A store that is DOWN, yours too, costs the copy and
  never the page: it is rendered for each request, `private, no-store`, and logged
  (`isr.store.failed`). Nobody waits longer than 2 s for a store's answer, and while it answers
  nothing it is not asked. One that hangs is left with 64 calls of the busts at most, 70 reads and 70 of
  what the renders ask, of the 256 connections a process has: beside those one listing, and the question
  whether it answers (every 5 s, after the first minute once a minute). 40 are begun before the store has
  answered one; a crowd past that waits for one answer, then begins. Once a store answers again it is used
  again, though the calls it lost never end: they are counted for five minutes, as long as a `fetch`
  lasts. That is what is begun after it stopped answering. What was under way when it stopped comes on top,
  and that is whatever visitors had asked for. Past 80 lost, one more stops the asking for 5 s, then it is
  two at a time until none is lost for 4 s: a store that never answers for some calls and answers for the
  rest was left with 228 reads (one in twenty, at 50 reads a second for ten minutes). A page that hangs is asked for again after 5 s, then once a minute. A bust is remembered by
  the process until the store has confirmed it, and told again once it answers the question: until then a
  page it covers is answered stale (not at all under `'purge'`), whatever the store says of it.
  `report.errors` names what was not confirmed when the call returned.
  A page a bust cannot mark stale is deleted. The memory is the process's: one that ends while the
  store is down takes it along, so give every `isr` route a `ttl` beside its tags. A write is
  checked, written and checked again (a disk has no compare-and-put); eviction is oldest write
  first. Every `IsrStore` method may answer a promise (`IsrAnswer<T>`); the controller awaits each,
  and `revalidateByTags` / `markStale` / `forgetAll` are async (`forgetAll`: every stored page and
  every render in flight forgotten, so the next request renders anew — `x dev`'s rebuild). One regeneration holds its page for at most
  `DEFAULT_ISR_REGENERATE_DEADLINE_MS` (30 s; `isrController({ regenerateDeadlineMs })`),
  so a render that never settles no longer pins the page for the life of the process. The render
  itself is under `renderKept(page, render, floorMs, waiting, route)`: that limit, or the request's own
  where it is longer, and never a visitor's signal, so a closed tab cancels no read of a kept page. Once
  everybody who waited has left, a process finishes four such pages of a ROUTE for the next visitor; past
  four the one begun last is cancelled (`X_ABORTED`, seen by nobody) and rendered when it is asked for
  again, unless somebody joined it since. So a crowd that asks for pages nobody has yet and hangs up
  does not hold the connections of who stayed. Refreshes behind a stale page are four a route too:
  past that the stale page is answered and the next visitor asks again. A page that ran out of its time
  goes behind the others of its route in both, so pages that hang keep none of them from being renewed.
  A copy the route still allows is answered at once, however old: `maxStale` is what bounds it, after a
  rollback too, when a build finds the pages it left. A stored
  path takes its TTL and tags from the most specific matching route (static > `:param` >
  `*catch-all`, per segment), never the first in table order. The route is matched on the path
  with its query and its routed locale prefix removed (`unlocalizedPath`), as the router matches
  it — the key keeps both, so `/en/blog/a` is its own entry under `/blog/:slug`'s TTL and tags.
- **`revalidate` decides three more things** (`As of 2026-10-10`; the tables are the wiki's
  Routes page). `onInvalidate: 'purge'` (needs `tags` and `ttl`) deletes a route's stored pages on
  a tag bust and evicts their renders in flight, where the default `'stale'` answers the old copy
  once more: the next request on this replica and on each one the broadcast reaches; a replica
  that misses it serves its copy until `ttl`. `maxStale` bounds how long past its `ttl` a copy is
  served (`0`: never; the default under `'purge'`). `query: ['page']` is the only part of the
  query string in the key and in the URL `load` is given (`isrRequestUrl`†); a route that declares
  none keys on none. With no declared origin the key carries the request's (`isrKey`†'s third
  argument, `__x_origin`), and with one `load` is given that origin. `isr` and `static` render as
  nobody: no actor, no inbound header, the default zone. Per-visitor means `ssr`. **Never stored:** a
  5xx (the last good page keeps answering, stale; a 1 s cooldown stops a render per request), a
  render whose `load` returned `noStore(data)` (the stored copy goes too, unless it said
  `{ keepStored: true }`: then it is read as a 5xx is), one invalidated while it ran, a throw, a redirect.
- **A store two processes write needs `IsrStore.tagFence`**† — `sample` / `bump` / an atomic
  `setIfCurrent` over a generation per tag entity — or a replica whose render began before a
  purge writes the page back. `memoryIsrStore` has it; a bust also asks the store which keys it
  holds under the tags, so a page another controller wrote is reached too.
- **A tag-revalidated ISR document carries its purge keys while it is shared-cacheable**,
  `As of 2026-10-02` — `@ultimat3/http`'s `cache-headers` stage rewrites the response to `private`
  for a signed-in visitor and strips both headers: `Surrogate-Key`
  (space-joined) and `Cache-Tag` (comma-joined) from `@ultimat3/cache`'s `surrogateKeys()` over
  the route's `revalidate.tags` — `revalidate: { tags: [tag.post] }` answers `post e:post` — on a
  miss, a hit and a served-stale response alike. That is what lets the same `invalidates` purge
  the document at the CDN; before it, the edge held every ISR page for its whole `s-maxage`. A
  served-stale response is never leased to a shared cache (`public, max-age=0, s-maxage=0`, no
  `stale-while-revalidate`): nothing purges the edge again when the regeneration lands, so a lease
  would undo the purge for the route's whole `ttl`. A TTL-only route carries neither header. A tag a CDN would split (whitespace, a comma) is refused
  when the route registers — `X_ROUTE_MODE_INVALID`, naming the file — for file routes and
  mounted routes both.
- **`stream`** flushes the shell first, then reveals holes in completion order with a
  ~200-byte inline script. A client that disconnects mid-stream cancels it: `StreamHole.resolve`
  is handed an `AbortSignal` so the work stops, and nothing more is enqueued. Solid's compiled templates and signals mean the shell costs zero
  hydration work, so streaming buys TTFB *and* TBT here, not just TTFB.
- **`hydrate: 'interaction'`** replays the event that woke the island; without replay the
  first click on a cold island is silently lost. It replays onto a node the mount left standing —
  the original target when the mount kept it, otherwise whatever `elementFromPoint` now answers for
  a pointer event, otherwise the island root. An island's `mount` opens with `el.textContent = ''`,
  so the pressed node is usually gone by the time the replay runs, and dispatching at it reached
  nothing: `hydrate: 'interaction'` is usable with a replacing island, and was not until
  `As of 2026-08-25`.
- **`hydrate: 'never'`** emits no attributes beyond the marker and no runtime — the `site/`
  0kb default is mechanical, not aspirational. A page that renders an island anyway is
  `X_ISLAND_NOT_HYDRATED`, not a silently dead button.
- **A gated page is `ssr`**, never a client-rendered shell. `spa` and `httpRouter` were
  deleted `As of 2026-08-20`: `renderSpa` never read the route's component and no build ever produced the
  `chunks` it preloaded, so every `spa` route served an empty `<div id="x-root">`, and the router
  that shell would have needed had no caller in the framework or in either tracked app. A page
  whose body belongs in the browser declares `island({ src })` — one interactivity model, one
  bundler entry point, one budget measured against real bytes.
- `@ultimat3/http`'s `html()` / `stream()` turn a `RenderResult` into a `Response`; render
  never constructs one.

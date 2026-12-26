# Rendering & SEO

Render mode is a per-route property. SEO is enforced by the build, not described in a guide.

## Four render modes

| Mode | Behavior | Use |
|---|---|---|
| `static` | built once, served as a file | marketing, docs |
| `isr` | static + background regen on tag/TTL | catalogs, profiles |
| `ssr` | per-request full render | fresh SEO pages |
| `stream` | static shell flushed instantly, holes streamed | **default for app pages** |

Declared on the route, alongside everything else the router needs to know:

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

| Surface | Default | Allowed |
|---|---|---|
| `site/` | `static` | `static`, `isr`, `ssr` |
| `app/` | `stream` | `stream`, `ssr` |
| `api/` | n/a | no rendering at all |

## Why `stream` is the app default

An authed page needs fresh data and fast first paint. `ssr` gives freshness and a slow TTFB (the whole page waits for the slowest query). A client-rendered shell is instant and has a spinner farm and no HTML for anything, which is why `spa`, the fifth mode, was deleted in 6.0.0. `stream` gives both halves: shell now, data as it resolves.

```tsx
export function Page() {
  return (
    <Layout>
      <Header />                                {/* in the first flush */}
      <Hole fallback={<StatsSkeleton />} error={<StatsUnavailable />}>
        {readStats}                             {/* streamed when the query resolves */}
      </Hole>
      <Hole fallback={<FeedSkeleton />}>
        {readFeed}                              {/* independent hole, independent flush */}
      </Hole>
    </Layout>
  );
}
```

Solid's fine-grained reactivity is what makes this cheap:

| Property | Consequence |
|---|---|
| No VDOM | streamed HTML is patched into place; nothing re-renders to reconcile |
| Signals, not component re-execution | a resolved hole updates the exact DOM nodes bound to it |
| **No hydration pass over the shell** | the static shell costs 0 hydration work — a `<Hole>` hydrates only its own island, only when its `hydrate` timing fires |
| Compile-time templates | the shell's JS is markup-shaped, not a component tree to replay |

In a VDOM framework a streaming shell still pays for hydrating the whole tree, which is why streaming there buys TTFB but not TBT. Here it buys both.

`hydrate` controls when an island wakes: `idle` (default in `app/`), `visible` (below the fold), `interaction` (menus, modals), `never` (static islands). A blown `budget.js` is a build failure, so islands cannot quietly accumulate.

## SEO is handled, not documented

| Concern | Enforcement |
|---|---|
| `meta.title` or `meta.description` missing on an indexable route | `X_SEO_META_MISSING`, naming the file and the exact edit (`packages/seo/src/validate.ts:61-83`) |
| `meta` absent from `defineRoute()` at all | `X_ROUTE_META_MISSING` — render refuses the declaration before seo ever sees it |
| Title over 60 chars, description over 160 | `X_SEO_META_TOO_LONG`, with the measured length. **A maximum only** — no minimum is checked, so a 12-character description passes |
| Duplicate title/description across routes | `X_SEO_DUPLICATE_META` — duplicate meta is a ranking bug, not a style issue |
| A `canonical` that does not resolve to its own route | `X_SEO_CANONICAL_MISMATCH`, static paths only; a dynamic route's canonical is produced per item at render time |
| Missing `alt` on an `<Image>` | a **type** error — `alt: string` is required (`packages/ui/src/components/Image.tsx:27`). `alt=""` is the deliberate opt-out for a decorative image |

Two checks this page claimed and the framework does not run, `As of 2026-08`: a required `og.image`
on a shareable route, and broken-internal-link resolution against the route table. Neither exists in
any package or gate step. They are conventions a reviewer applies, not build errors — per axiom 3,
that means they do not exist.
| Canonical URL | emitted for every route from the route table; never hand-written |
| `robots` / `noindex` | a route-level field, so "we shipped staging to Google" is impossible without editing the route |

The rule from [`00-thesis.md`](./00-thesis.md): a convention that isn't a build error doesn't exist. SEO is the archetype — every SEO regression in history was a documented convention someone forgot.

### Typed JSON-LD

```ts
meta: ({ post }) => ({ /* ... */ ld: ld.Article(post) })
```

`ld.*` helpers are typed against schema.org shapes: `ld.Article`, `ld.Product`, `ld.Organization`, `ld.BreadcrumbList`, `ld.FAQPage`, `ld.SoftwareApplication`, `ld.Event`, `ld.Recipe`. A required property missing is a **type error**, not a Rich Results Test failure discovered next week. Output is a single `<script type="application/ld+json">`, deduped per page.

### Generated from the route table

| Artifact | Derived from | Notes |
|---|---|---|
| `sitemap.xml` | all indexable routes + `prerender()` results | `lastmod` from the entity's `updatedAt`; auto-split at 50k URLs into a sitemap index |
| `robots.txt` | route `robots` fields + `app.config.ts` | sitemap reference included |
| `llms.txt` | `site/` route titles + descriptions | machine-readable site summary for agents; served and exported beside the sitemap, `seo.llms: false` opts out |
| `404` / `500` | required routes | missing one is a build error |

Nothing here is a plugin. Deleting a route removes it from the sitemap in the same build. A feed is not on the list: the app serves its own over `buildFeed()`, one item list in three formats ([Routes and render modes](../../wiki/Routes-And-Render-Modes.md#a-feed-is-the-apps-buildfeed)).

### i18n

| Feature | Behavior |
|---|---|
| Locale routing | `/`, `/es/`, `/de/` from the configured locale list — no per-route wiring |
| `hreflang` | full reciprocal set emitted per route, including `x-default` |
| Per-locale static output | each locale is prerendered separately; no client-side locale swap on `site/` |
| Missing key | renders `⟦key⟧` in dev, **fails `x verify`** in CI |
| Numbers / dates / money | `Intl.*` with an explicit IANA `timeZone` and ISO currency; never a hand-rolled format |
| Localized metadata | `meta` receives `locale`; a locale missing a description is the same build error |

### Image pipeline

The canonical image capability contract — the wiki references this table rather than restating it.

```tsx
<Image src={post.cover} alt={post.title} sizes="(max-width: 700px) 100vw, 700px" priority />
```

| Step | Output |
|---|---|
| Variants | AVIF + WebP + original fallback, at the widths implied by `sizes` |
| `srcset` / `sizes` | generated; a raw `<img>` in `site/` is a build error |
| Dimensions | read at build time and **inlined** as width/height → **CLS 0** |
| Placeholder | blur hash inlined as a data URI, swapped on decode |
| Loading | `lazy` by default, `priority` → eager + `<link rel="preload">` for the LCP image |
| Where | build-time for `site/`, on-demand + cached for user uploads (`Bun.s3` + the cache tiers) |
| Runtime | `@ultimat3/core`'s own pipeline — PNG/JPEG decode, resize, encode, zero dependencies. No `sharp`, no vendor image CDN ([axiom 7](./00-thesis.md)) |
| AVIF / WebP | measured from the header so dimensions still inline, never synthesised. A variant in those formats comes from an `ImageTransformDriver` |

### Budgets in `x verify`

```
x verify
  ✓ typecheck            ✓ import boundaries      ✓ migration drift
  ✓ lint                 ✓ tests (6 types)        ✓ contract diff
  ✗ budgets
      site/pricing   js 61kb > 40kb   (chart.js via shared/ui/button.tsx)
```

| Check | Status | Source of truth |
|---|---|---|
| Per-route JS bytes | enforced | `budget.js` on the route; measured minified, uncompressed JS bytes from the emitted document and its bundle graph |
| Headless Lighthouse, median of N runs | never-built proposal | no browser-metric enforcement in `x verify` |
| Lighthouse SEO + a11y minimums of 100 / 95 | never-built proposal | not enforced thresholds or configurable Lighthouse defaults |
| `budget.lcp` / `budget.cls` / `budget.tbt` | superseded, removed declarations | accepted and ignored before removal; never measured, not former working Lighthouse checks |
| Budget raises | explicit, measured and justified | when real function costs bytes, raise the declared budget by the measured amount with the number and reason in the same diff (`bun run budget-raises`) |

See [Configuration: budgets](../../wiki/Configuration.md#budgets) for JS measurement and removed
budget fields, and [Configuration: SEO](../../wiki/Configuration.md#site-and-seo) for the absence of a
`seo.lighthouse` gate — not the absence of SEO configuration.

Failures name the *cause* (the transitive import that added the bytes), because "bundle too big" without a chain is not an instruction.

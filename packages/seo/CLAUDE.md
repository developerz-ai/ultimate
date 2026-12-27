# @ultimat3/seo — agent notes

Tier 1. May import `@ultimat3/core`, `@ultimat3/schema`, `@ultimat3/i18n`. Nothing above tier 1, no external deps.

## Boundary

| Owns | Does not own |
|---|---|
| metadata model, JSON-LD, sitemap/robots/feeds, image contract | rendering, routing, the route table itself (it consumes `RouteRecord`), **performance budgets** |

## Hard rules

- **Enforced, not documented — and `As of 2026-08` the gate half of this package is not yet
  enforcing anything.** Every check here has an `assert*` that throws a coded `SeoError` beside a
  `--json`-shaped report; a check that only returns a boolean does not exist. That is a rule about
  the SHAPE of a check, and it must not be read as a claim that CI fails on one. What is actually
  reached from outside this package is `renderMeta` (through `@ultimat3/render`'s `seoRenderers`),
  `ld.*` (an app's own `meta`), `buildFeed`, and the image contract (`parseImageQuery` /
  `builtinImageDriver` / `responsiveImage`, through `@ultimat3/cli`'s `runtime-assets.ts`).
  `validateMeta`/`assertMeta`, `buildSitemap`, `buildRobots`, `isIndexable` and
  `indexableRoutes`/`expandRoute` have **no caller anywhere** — no step of `x verify` runs them.
  Wiring them is a `HostCheck` on an existing step in `packages/cli/src/cmd-verify.ts`; until that
  lands, do not restate the CI claim here, in `README.md` or in the wiki.
- **Performance budgets are not this package's, `As of 2026-08`.** `checkBudgets`/`assertBudgets`/
  `parseBytes`/`DEFAULT_BUDGET`/`BUDGET_UNITS`, `RouteBudget`, `RouteRecord.budget` and
  `X_SEO_BUDGET_EXCEEDED` are deleted: the whole surface was callerless, and `parseBytes` reported a
  malformed size string *as a budget violation*. The live gate is `@ultimat3/cli`'s `checkBudgets`
  over the route manifest and the build's own stats, throwing `@ultimat3/render`'s
  `X_BUDGET_EXCEEDED`. seo is tier 1 and cannot see a build's bytes, so it was never the package
  that could answer. `errors.test.ts` pins the code set, so re-adding one is a failing test.
- **A length bound with no enforcer does not ship.** `DESCRIPTION_MIN_LENGTH` (50) sat in
  `meta.ts` under the comment "validate.ts enforces it", was re-exported from `index.ts`, and no
  validator anywhere read it — a 10-character description passed the gate the constant claimed to
  fail. Deleted `As of 2026-08`, comment included; `validateMeta` enforces maxima only. Adding a
  minimum back means adding the check AND a new `X_SEO_*` code in the same change.
  `meta.test.ts` pins the exported `*_LENGTH` set, so a bound with no enforcer is a failing test.
- **The `<img src>` fallback is the LARGEST usable width, chosen with `Math.max`.**
  `usableWidths` preserves the CALLER's order, so `widths[widths.length - 1]` was the largest only
  because `DEFAULT_WIDTHS` happens to ascend — `widths: [1200, 640]` handed every browser without
  `srcset` support the 640 variant of a 1200-wide image. Never re-derive it from position, and
  never sort inside `usableWidths`: the `srcset` order is the caller's to choose.
- **`x-default` names a URL the sitemap CONTAINS, or it is not emitted.** `buildSitemap` pushed
  the unprefixed `path` for every route with `locales` set — and with no `defaultLocale`,
  `localize` prefixes every locale, so the whole hreflang cluster pointed at a URL the sitemap
  never lists. A dangling `x-default` is the shape a search engine drops the entire cluster for,
  which costs the alternates that WERE right. `defaultLocaleUrl` answers `undefined` unless the
  default locale's own URL is among the ones this route emits — the same explicit-fallback shape
  `meta.ts`'s `hreflangSet` takes. Never re-derive it from `path`.
- **No `sections`, no byte changes.** The unsectioned sitemap is pinned by hash in
  `sitemap-sections.test.ts`. Sorting, a child's own index `<lastmod>` and `<name>-<n>` naming
  belong to the sectioned path only; a fix that must reach both paths re-pins the hash on purpose.
- **A page's `lastmod` never reads the ambient zone, and a future one is clamped.**
  `sitemapDatetime` refuses a zoneless time before `Date.parse` can read it in the process's zone.
  Refusing a future date would fail a whole enumeration for one skewed row; clamping to `now` is
  the true upper bound. "Now" is `BuildSitemapOptions.clock`, read once per build — the feed's
  seam. A route's `lastmod` string is the caller's and is written as given.
- **The hreflang cluster, `x-default` and the `<loc>`s read ONE trimmed list** — the page's
  `locales`, minus what `disallow` blocks. Never trim one of the three alone.
- **Errors name the file, not the URL.** `RouteRecord.file` is in every cause and every fix; an agent must be able to open the source without guessing.
- **Fail closed, and core reads the key.** `isIndexable()` is `environment === 'production'` and
  nothing else — `staging`, a laptop, a typo and an unset variable all disallow. `ULTIMATE_ENV` has
  exactly one reader and it is `@ultimat3/core`'s (`Environment`, `tryResolveEnvironment`); this
  package owns only what an *unnameable* environment means, which is core's `DEFAULT_ENVIRONMENT`
  and never a throw — nothing in a web container's boot path resolves the environment
  unconditionally, so a `robots.txt` render is routinely the first reader and it must answer.
  Never invert that default and never re-read the key here.
- **Required schema.org fields are required in the input type.** Runtime `required()` only catches empty strings from a CMS; the type is the primary gate.
- **No ambient defaults for meta.** A missing description is an error, never a fallback string.
- **`applyTitleTemplate` is TOTAL; `validateMeta` is where a broken template is refused.**
  `'Ultimate'.replace('%s', title)` on a template with no slot is a no-op that returned the BRAND,
  so every route's `<title>` became the brand and the page's own title was discarded — visible only
  as a duplicate-title issue, weeks later. The renderer runs per request, so it falls back to the
  title rather than throwing; the refusal is `titleTemplateSlotMissing`, `X_SEO_META_MISSING`,
  naming the file. Same split as every other check here: the renderer degrades, the gate refuses.
- **Head tags are CONSTRUCTED here and serialised nowhere here.** `renderMeta` returns data;
  `HeadTag.text` is raw, and `@ultimat3/render`'s `renderHead` picks the escape from the element
  (raw text for code, the total `\uXXXX` JSON rule for a `type` ending in `json`). `meta.ts` had a
  `renderHeadTags` that emitted HTML with a weaker escape — `</` neutralised, `<!--<script>` not —
  and **nothing called it**; deleted `As of 2026-08`. Never add it back, and never escape `text`
  at construction: it would double-escape at tier 4, and the two rules would drift apart. seo
  cannot import render's escapers either — seo is tier 1, render is tier 4. `xml.ts` stays the
  package's one escaper for the XML and attribute surfaces it really does emit (sitemap, feeds,
  robots, `<picture>`), whose rules are the opposite of a raw-text element's.
- **One producer of the JSON-LD tags, and it is `renderMeta`.** `ld.*` builds nodes; `renderMeta`
  emits `meta.ld` as one `<script type="application/ld+json">` **per node**. `ld.ts` also carried a
  `renderLd(nodes)` that collapsed the same nodes into ONE script with a `@graph` — a second
  serialisation of one input, exported, callerless, and the reason `@ultimat3/render`'s
  `head-seo.ts` had to write down that it binds no `renderLd` half on purpose. Deleted
  `As of 2026-08`. Never add it back: an app that found it on the public surface and called it from
  `meta` emitted its graph twice, which is exactly the duplicate that comment was defending against.
- **`responsiveImage` never mints what its own reader or the default driver refuses.**
  `usableWidths` caps at `min(intrinsic, MAX_IMAGE_WIDTH)` and keeps whole positive widths only
  (`?w=10000` was `X_IMAGE_QUERY_INVALID`). `DEFAULT_FORMATS` is `FORMAT_ORDER` filtered through
  core's `canEncode` — `webp` — because a browser does not fall back from a `<source>` that
  errors; AVIF is opt-in (`formats: FORMAT_ORDER`) for an app whose driver encodes it.
  `image-driver.test.ts` runs every default format through `builtinImageDriver`.
- **`seo.robots.disallow` goes into EVERY group**, and a `*` group is appended when none is
  declared: a crawler obeys only the group naming it. De-duplicated per group. `groups` is
  `app.config.ts`'s `seo.robots.groups` as is (`RobotsGroup` = core's `SeoRobotsGroup`).
- **The brand test in `applyTitleTemplate` is a WORD match** (`containsWord`, Unicode letters and
  digits), never `includes`: `Ultimately fast` still gets its brand.
- **`ogLocaleTag` is `Intl.Locale` language + region** — `zh_TW`, never `zh_Hant_TW`.
- **A feed document names ITS address** (`selfUrl(channel, format)`), never `channel.feedUrl` read
  directly: one address in three documents sent an Atom reader to the RSS file. It is the address of
  all three, so an app that publishes more than one hands `feedUrls: { rss, atom, json }` as well. No route
  option makes a feed; the app serves what `buildFeed()` answers.
- **Feed authors**: Atom takes `<author>` (name, email, uri), `<rights>`, `<icon>`. An RSS item
  author is `<author>email (name)</author>` or, with no email, `<dc:creator>`. An item `image` is
  Atom `<link rel="enclosure">` and RSS `<media:content>` — never RSS `<enclosure>`, which
  requires a byte length. `xmlns:dc`/`xmlns:media` are declared only when used.
- **`usableWidths` refuses an intrinsic width that is not a size** — core's `finiteCount`
  (`X_INVARIANT`) on the floored value, so `NaN`, `Infinity`, `0` and negatives never reach a URL.
- **`builtinImageDriver({ read })` takes its reader.** `TransformRequest.src` is a string, and
  whether that string is a path, a storage key or a URL is the app's fact, not seo's — never add
  a filesystem fallback. Pixels come from `@ultimat3/core`'s pipeline; seo owns no second scaler,
  and the driver reports the size it probed off the output, never the size that was requested.
- **A table keyed on a caller string is read with `Object.hasOwn`, never a bare index.**
  `MIME_TYPES[format]` in `images.ts` walked the prototype, so `formats: ['constructor']` rendered
  `<source type="function Object() { [native code] }">` — into the one attribute a browser reads to
  decide whether to fetch the candidate at all. `mimeTypeFor` is the own-key read; the fallback is
  still `image/<format>`.
- **One spelling of the transform query keys.** `IMAGE_QUERY_KEYS` in `images.ts` is the only
  place `w`/`f`/`q` are spelled; `defaultUrlFor` writes them and `parseImageQuery` is the only
  reader — never hand-roll either half against a literal. A present-but-unusable `w` or `q`
  (`?w=0`, `?q=150`, empty, negative, fractional, or so many digits that `parseInt` returns
  `Infinity`) throws `X_IMAGE_QUERY_INVALID` instead of
  falling back to the untransformed original — that silent fallback is the layout shift this
  whole contract exists to prevent. `parseImageQuery` never validates `f` against real format
  names; that refusal stays `image-driver.ts`'s `X_IMAGE_UNSUPPORTED`, so one bad URL never
  carries two codes.
- **`xml.ts` drops what XML 1.0 cannot represent, `As of 2026-08-23`.** The C0 controls other than
  tab, LF and CR, plus U+FFFE and U+FFFF, are removed in `escapeXml` (core's `escapeHtml` table
  after the strip — `'` is `&#39;`, valid XML and HTML alike) and `cdata` — so `xmlElement`, `attributes`, every sitemap and every feed inherit it. Dropped and not
  escaped, because there is no escape: `&#1;` is illegal in XML 1.0 for exactly the reason the raw
  byte is. It has to happen in the escaper rather than at each call site, because ONE such byte in
  ONE `FeedItem` title makes the whole document not well-formed and a reader answers with "invalid
  XML" instead of the 49 items it could have parsed — and a scraped title, a paste out of a word
  processor and a `\x00` a `text` column stored without complaint each produce one. Never widen the
  class to the surrogate range: an astral character is a legal PAIR, and half of one is worse than
  the byte the rule exists for.
- **A feed date never throws and never lies.** `feed-dates.ts` is the only place a feed timestamp
  is parsed or formatted; `buildFeed` resolves every date once, so no builder ever sees a string it
  has to parse. An item date that will not parse is **absent** — the element is omitted (Atom's
  required `<updated>` falls back to the feed's) — never `Invalid Date`, never today standing in
  for it, and never a `RangeError` out of a route a reader is polling. Scan a feed with a loop, not
  `Math.max(...times)`: a spread is one argument per item and the engine's limit is the caller's
  stack depth, not the feed's size. "Now" arrives through `BuildFeedOptions.clock`; nothing in
  `rss.ts` reads a clock of its own.
- **A document that is not indexed carries no social card — unless the route asks for one.**
  `renderMeta` emits `og:*`, `article:*` and `twitter:*` unless `meta.robots?.index === false`, and
  a route declaring `socialCard: true` gets the card anyway: exactly the card an indexable
  document gets, declared values winning and the derived ones coming with it. That field is the
  ONE switch — the robots line is never touched by it, so the route stays noindex, and a route
  without it keeps today's suppression. The tags were unconditional, so every admin screen, every
  4xx/5xx (`defineRoute` marks them `noindex`) and every draft published its title and description
  to whoever pasted the URL into a chat. `follow: false` alone withdraws nothing.
  `meta-social.test.ts`.
- Only `site/` routes are SEO-checked — `app/` is behind auth and crawlers never authenticate.

- **`./adapter` (`adapter.ts`) is the `images` port** (`ImageTransformDriver`, `TransformRequest`,
  `TransformedImage`, `BuiltinImageDriverOptions`) plus `notImplementedDriver`, the stub a driver
  throws, which is on `./adapter` ONLY (v31); no installer — `@ultimat3/cli` reads `runtime.ts`'s
  `images` where it mounts `/media/*`. The types stay on `.` too.

## Files

| Path | Responsibility |
|---|---|
| `routes.ts` | the `RouteRecord` shape + `indexableRoutes` / `expandRoute` |
| `meta.ts` | model + `renderMeta()`; the only place head tags are constructed, and no place they are serialised |
| `validate.ts` | the gate; `MetaIssue` is the serialisable projection of a `SeoError` |
| `xml.ts` | all escaping, a path's into a URL included (`absoluteUrl`). `linkUrl` is for a link an AUTHOR wrote (a feed's, `og:image`): `//cdn…` is another host there. The canonical, `og:url` and alternates go through `pageAddress`: another host too, unless the requested path could spell one (`//`, `%2F`), since a route may echo it. In `meta`, `//pricing` holds no host and is a path (`authoredUrl`). Never hand-roll an escape in another module |
| `rss.ts` | `buildFeed()` — the three feed formats; owns markup, never a date |
| `feed-dates.ts` | all timestamp parsing and formatting for feeds. Never `Date.parse` in another module |
| `images.ts` | what the markup promises: `srcset` widths, `<picture>` order, inlined dimensions — plus `IMAGE_QUERY_KEYS` and `parseImageQuery`, the contract that reads a minted URL back. Decodes nothing |
| `image-driver.ts` | the bytes behind that promise: `ImageTransformDriver` + `builtinImageDriver({ read })` over core's pipeline — encodes png/jpeg/webp |
| `static-export.ts` | the static build's seam (`globalThis`-slotted, like render's asset table): variant URLs as export files, `og.capture` as a 1200 x 630 `og:image`. Absent in a served process — never read a build fact here |

## Commands

```
bun test ./packages/seo/
bun run --filter @ultimat3/seo typecheck
```

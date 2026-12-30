# @ultimat3/i18n — agent notes

**Tier 1.** May import `@ultimat3/core`, `@ultimat3/schema`. Nothing else, no external deps.
Imported by every package that renders a string.

## Boundary

| File | Single responsibility |
|---|---|
| `translator.ts` | lookup + delegate interpolation, and `TranslationKey`. No locale logic. |
| `catalog.ts` | nested → flat, merge, validate. No lookup. |
| `catalog-files.ts` | a split locale's namespace files joined into one catalog and partitioned back. Pure: the CLI reads the files. |
| `define-catalogs.ts` | the app's one registration call. Boot only, composes the four below. |
| `interpolate.ts` | `{var}` + CLDR plural selection. No catalog access (takes a `has` predicate). |
| `locales.ts` | supported set, normalize, negotiate, RTL. No catalogs. A tag's implied script is `Intl.Locale#maximize`'s, never a table, and is tried last |
| `context.ts` | request locale via ALS, the registry + the base layer under it, the ambient `t` and `useI18n`. |
| `framework.ts` | the framework's own strings, installed as the base layer at module scope. |
| `app-catalogs.ts` | an app's declared locales, read by importing its catalog module — `loadAppCatalogs` (`undefined` when undeclared) and `appLocaleSet` (`UNDECLARED_LOCALES` then). The ONE reader: a CLI step never reads `localeConfig()`/`routedLocales()` after `loadApp`; it reads `LoadedApp.locales`. Tooling only: the `./app-catalogs` entry, never `index.ts` (it is in every island). |
| `registration.ts` | are the catalogs an app SHIPS in the registry it READS? No file access. |
| `extract.ts` | static scan + audit for `x verify`. |
| `catalogs/<locale>.json` | data, not code: `en` the source, `ro`, `es`, `pt-BR` its translations. The framework's own stay flat; an APP's may be split (`catalog-files.ts`). |
| `recording-translator.ts` | a translator that records what it could not answer: `TranslationMiss` |

## Rules

- An app registers catalogs with `defineCatalogs({ default, locales })`. One call, at boot.
  `registerCatalog` / `configureLocales` are its internals — an app calling them is a second path.
- Reading: `t('ns.key')` for one string, `useI18n<AppCatalog>()` where the keys must be typed.
  There is no `currentTranslator`; `useI18n` replaced it.
- **`configureLocales` is process-global and MERGES, so `resetLocaleConfig()` is the only way back.**
  `defineCatalogs()` calls it at an app's module scope; a module evaluates once per `bun test` process,
  so one file that loads an app narrowed `supported` for every file after it and `Accept-Language: de-DE`
  negotiated `en` in a file that never mentioned locales. No partial call can widen the set back. The
  test harness restores it at each file boundary (`@ultimat3/testing`'s `registry-snapshot.ts`).
- A miss renders `⟦key⟧`. Never add a fallback locale chain — it hides gaps.
- **`FRAMEWORK_CATALOG` is the base layer**, installed by `framework.ts` at module scope —
  importing `@ultimat3/i18n` is what registers it, so no app can forget it and `resetCatalogs()`
  puts it back. It was `registerFrameworkCatalog()`, whose ONE caller was `defineCatalogs`, so an
  app whose catalog module nothing imported served `⟦errors.notFound.title⟧` on its 404 page and
  `⟦ui.*⟧` in every design-system control, with `x verify` green (issue #249). **Each catalog under
  the language it is written in** (`FRAMEWORK_CATALOGS`: `en`, `ro`, `es`, `pt-BR`): `baseFor` in
  `context.ts` lays an app locale on every layer in its language AND script, the nearest tag last
  (`pt`, `pt-PT` on `pt-BR`, `es-MX` on `es`; `zh-Hant` never on `zh-Hans`). Never English under another language: it ran per locale
  until 2026-08, so an `es`-only app served `Page not found` with `isMiss` reading FALSE — the
  fallback chain the line above refuses. Only `DEFAULT_LOCALE` is seated alone; another shipped
  language lands only under a locale the app registered, so it never enters `registeredLocales()`.
  A new framework string goes into all four catalogs (`framework-locales.test.ts`).
- **The base layer merges UNDER whatever `registerCatalog` seated, never over it**, so an app's
  override of a framework key survives every later install and the install is idempotent by
  construction rather than by a module flag `resetCatalogs()` would go stale against. `context.ts`
  keeps the app's strings apart (`own`) and rebuilds a locale from its layers (`seat`): merged into
  what stood there, a farther layer hid a nearer one that came later. A test that registers a base
  layer puts the layers back with `holdBaseCatalogs()`; `resetCatalogs()` keeps them.
  `registerBaseCatalog` is **framework packages only** — `@ultimat3/mail` calls it for `mail.*`,
  which had the identical defect and the identical fix. It is not a second app path: everything
  installed there loses to `registerCatalog` on the same key, so the strongest thing an app could
  achieve by calling it is strings its own `defineCatalogs()` overrides. That the rule is
  documented and not a build error is the one hole in this file; closing it is a `boundaries` rule
  refusing the specifier outside `packages/*/src`.
- **A catalog on disk is not a registered catalog.** `catalogRegistrationGaps`
  answers the runtime question per locale — `X_CATALOG_UNREGISTERED` —
  and `x verify`'s `i18n` step is what asks it of an app. An app reads strings through its OWN
  module (`useT()` from `packages/i18n/src/index.ts`), never `t` from `@ultimat3/i18n`, so that
  registration is a consequence of rendering rather than something a boot has to remember.
- **`t()` ALWAYS interpolates, `As of 2026-10`.** It skipped `interpolate` when `vars` was omitted,
  so `t('a')` on `Hello {name}` put the raw placeholder on the page where `t('a', {})` put the loud
  `⟦name⟧`, and `{{` stayed escaped. One message, one render. A caller that wants the TEMPLATE
  (plural forms for a client island) calls `t.raw(key)`. **Breaking.**
- **`defineCatalogs` runs `assertLocale` over every tag BEFORE the register loop.**
  `configureLocales` validated them after it, so `X_LOCALE_INVALID` arrived with the bad tag
  already in `registeredLocales()`. That code is `@ultimat3/core`'s, raised by its `assertLocale` —
  never add it to this package's `I18N_ERROR_CODES` (`src/errors.ts`) (a second claim is `X_ERROR_CODE_DUPLICATE`).
- **A `q` that is not a plain decimal is 0**, so the range is dropped. A digits-only capture meant
  `en;q=abc` never matched and kept the default quality of 1.
- Only an **own** property of `vars` is a variable — `interpolate` guards with `Object.hasOwn`.
  A plain object inherits `constructor`, `toString`, `valueOf` and `__proto__`, so a bare
  `vars[name]` rendered a function's source into the page for a template nobody wrote a variable
  for. Same reach `catalog.ts` shuts off by nesting into null-prototype nodes; never reintroduce
  either. The `interpolate` fast path must test **both** braces: `}}` un-escapes with no `{` in
  sight, and a `{`-only check gave one escape two meanings.
- **A catalog is read through `Object.hasOwn`, never a raw index, and every catalog this package
  builds is `Object.create(null)`** — `flattenCatalog`, `mergeCatalogs` and `nestCatalog` all are.
  On a `{}` catalog `catalog['valueOf']` resolved to the INHERITED function, so `t('valueOf')`
  threw inside `interpolate`, `t('constructor')` returned a function through a signature typed
  `string`, and `isMiss(t('__proto__'))` threw on an object — all three reachable wherever a key
  travels as data (`t(row.labelKey)`). Both halves are load-bearing: the guard in `translator.ts`
  makes it true of a catalog this package did not build, the null prototype makes `__proto__` an
  ordinary key instead of one the setter silently swallows. Never reintroduce either.
- **Both module-level caches are bounded and canonically keyed, through `@ultimat3/core`'s
  `cachedFormatter` / `canonicalLocale`** — `context.ts`'s `translators` and `interpolate.ts`'s
  `rulesCache`. `translatorFor` and `pluralCategory` are exported raw and `@ultimat3/mail` passes
  an unnormalised value, so the key is a REQUEST value: keyed raw into an unbounded `Map`, 5,000
  distinct-but-valid tags retained +108 MB after `Bun.gc(true)`, against +11 MB bounded. The bound
  and the canonical key are two halves of ONE rule — `en-us` and `en-US` must not each buy an
  entry, or the cap counts spellings instead of locales. Never re-key either map on the raw tag;
  `context.test.ts`'s `the translator cache` and `interpolate.test.ts`'s `the plural-rules cache`
  are what notice.
- **A tag `canonicalLocale` REFUSES shares one key, and `translatorFor` resolves the catalog
  through that key.** Two holes in the rule above, both reachable from a header. `?? locale` put a
  malformed tag back in as its own key, so a bounded cache was still one a client could flush —
  they collapse onto `INVALID_LOCALE_KEY` (`rulesCache`: onto `en`, which is what they render as
  anyway), and a REGISTERED tag ICU will not canonicalise is the one exception, keying on itself.
  And `registry.has(locale) ? locale : key` read the registry under two spellings but never the
  registered one: `registerCatalog('en-US', …)` then `translatorFor('en-us')` matched neither, so it
  cached an EMPTY translator under `en-us` and the later `translatorFor('en-US')` was served it.
  `registeredUnder` is what makes the catalog independent of which spelling arrived first — resolve
  BEFORE `cachedFormatter`, never inside the branch that already missed.
- Plural selection is `Intl.PluralRules`. Never `count === 1`. Variants are underscore suffixes on
  the leaf — a CLDR category (`_zero _one _two _few _many _other`), or `n` / `n_plural` as the
  two-form shortcut; pair `n_one` with `n_other`, never with `n_plural`. Never a nested
  `{ one, other }` branch — the runtime probes the variant leaf (`n_other`), and `TranslationKey`
  admits the stem `n` on exactly that basis.
- `Translator<TCatalog = Catalog>` must keep defaulting to `string` keys: `@ultimat3/ui` and
  `@ultimat3/mail` take a bare `Translator`. `has()` and `raw()` stay `string` — they are probes.
- Nothing here formats a number, date or money. That is `@ultimat3/money` / `@ultimat3/time`.
- **The ambient locale IS `Ctx.locale`**, core's own declared field — this package writes no context
  field of its own and publishes no writer. `ctxOf({ locale })` and
  `withChildContext({ locale })` are the only ways in, `currentLocale()` the only way out.
  `attachLocale`/`localeOf` existed until 1.3.0 with zero callers; `@ultimat3/time` had the same
  pair over a field name (`ctx['timeZone']`) that disagreed with core's `tz`, which is what made
  every server-rendered date UTC. Never reintroduce either half.
- Adding a framework string: `catalogs/en.json`, feature-namespaced, the same key in `ro.json`, `es.json` and `pt-BR.json`, then use `t('ns.key')`.
- **`catalogs/en.json` is gated in both directions**, on `x verify`'s `boundaries` step via
  `scripts/i18n-catalog.ts`. A `t('literal')` in `packages/*/src` with no entry is
  `X_CATALOG_MISSING_KEYS`; an entry nothing in framework source names, in a namespace the
  framework already renders (`admin.*`, `dev.*`, `ui.*`), is `X_CATALOG_KEY_UNREACHABLE`. The
  namespaces the framework only *ships* for an app (`common.*`, `auth.*`, `errors.*`,
  `pagination.*`, `validation.*`, `money.*`, `time.*`) are exempt from the second half and derived, not
  listed. `money.refused.*` is the one the framework renders itself, by a key it builds
  (`packages/admin/src/money-text.ts`), which no scan can follow: `packages/money/src/amount-refusal.test.ts`
  holds it, a sentence for each reason in every catalog. `ui.*` is pinned exactly by `packages/ui/src/i18n-keys.test.ts`, because every ui string
  resolves as `ui.t(UI_KEYS.x)` and no static scan can follow that.
- A name is a **leaf or a branch, never both** — `parseNestedCatalog` refuses a dot inside a key,
  so `admin.detail.not-found` and `admin.detail.not-found.fix` cannot coexist. Both keys shipped
  and neither was in the catalog; the leaf is now `…not-found.cause`.
- `extract.ts` names no framework API. A new key-bearing shape goes in `cli/src/i18n-app-key-shapes.ts` as a callee or a `properties` entry, never in `DEFAULT_CALLEES`: the framework's own scan (`scripts/lib/i18n-scan.ts`) shares this function and its `mail.*` keys live outside `catalogs/en.json`.
- **`selectMessageKey` (`interpolate.ts`) is the one key selection.** `t()` and `recordingTranslator` both call it; a new selecting var goes there, or a mail refuses a key `t()` can answer. Every key `has()` answers true for renders: a missing family var still reaches `_select_other`/`_ordinal_other`.
- `auditCatalogs`'s `required` is `used` plus the `reference` locale's stems. `used` stays what source names; `unused` still compares against `used` alone.

## Commands

```
bun test ./packages/i18n/
bun run --filter @ultimat3/i18n typecheck
```

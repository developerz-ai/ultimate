# 🌍 @ultimat3/i18n

**Golden rule: no user-facing string is written twice, and a missing one is loud.**
Every string goes through `t()`. A key with no translation renders `⟦key⟧` — never blank,
never the English fallback, never silence. Numbers, dates and money are **not** i18n
strings: format those with `Intl` via [@ultimat3/money](../money) and [@ultimat3/time](../time).

`bun add @ultimat3/i18n` · guide: [I18n](https://github.com/developerz-ai/ultimate/wiki/I18n)

| Concern | Owner | Rule |
|---|---|---|
| Registration | `define-catalogs.ts` | `defineCatalogs()` — one call, at boot, per app |
| Lookup + interpolation | `translator.ts` | `t(key, vars?)`, miss → `⟦key⟧` |
| Catalog shape | `catalog.ts` | nested authoring → flat dot-keys |
| Split catalogs | `catalog-files.ts` | a locale's namespace files joined, each key in one file |
| Placeholders + plurals | `interpolate.ts` | `{var}`, CLDR categories via `Intl.PluralRules` |
| Locale resolution | `locales.ts` | supported set, `normalizeLocale`, `negotiateLocale`: exact tag, spelled script, language, then the script the tag implies (`zh-CN` → `zh-Hans`) |
| Request locale | `context.ts` | resolved once, read from ALS — never passed by hand |
| Enforcement | `extract.ts` | `x verify` fails on a missing key in a shipped locale |

## Declare the catalogs, once

`defineCatalogs` is the only way an app registers strings. Never call `registerCatalog` by hand.

```ts
// the app's own packages/i18n/src/index.ts — its whole i18n module
import { defineCatalogs, type TranslationKey, type Translator, useI18n } from '@ultimat3/i18n';

// In an app these two lines are the catalog files `x i18n check` audits:
//   import en from '../catalogs/en.json';
//   import es from '../catalogs/es.json';
const en = {
  nav: { home: 'Home' },
  posts: { likes: '{count} like', likes_plural: '{count} likes' },
};
const es = {
  nav: { home: 'Inicio' },
  posts: { likes: '{count} me gusta', likes_plural: '{count} me gusta' },
};

export const catalogs = defineCatalogs({ default: 'en', locales: { en, es } });

export type AppCatalog = typeof en;
export type AppKey = TranslationKey<AppCatalog>; // 'nav.home' | 'posts.likes' | …
export const useT = (): Translator<AppCatalog> => useI18n<AppCatalog>();
```

| One call | Because |
|---|---|
| validates + flattens every locale before registering any | a malformed catalog fails the boot whole, never half |
| stands each locale on the framework catalog in its language, the app's strings second | later wins, so app strings override framework strings |
| `configureLocales({ supported, fallback })` | the locale set is declared once, not twice |
| returns `{ default, locales, catalogs, keys() }` | the app's key space, for tests and tooling |

A `default` outside `locales` is `X_LOCALE_UNSUPPORTED` — and a compile error before that.

## Read a string

```ts
import { negotiateLocale, t } from '@ultimat3/i18n';

declare const request: Request;

// per-request: the HTTP layer resolves the locale once
const locale = negotiateLocale(request.headers.get('accept-language')); // 'de'

// anywhere downstream — no locale argument, ever
t('pagination.showing', { from: 1, to: 20, total: 137 });
t('pagination.result', { count: 1 });   // "1 result"
t('pagination.result', { count: 9 });   // "9 results"
t('nav.settings');                      // "⟦nav.settings⟧" — fix it or ship it broken, visibly
t('pagination.result');                 // "⟦count⟧ result" — vars or none, the template is always
                                        // interpolated; t.raw(key) is the template itself
```

| Call | Returns | Use for |
|---|---|---|
| `t(key, vars?)` | `string` | one string, framework or app, untyped keys |
| `useI18n<AppCatalog>()` | `Translator<AppCatalog>` | a component rendering several — unknown key is a build error |
| `translatorFor(locale)` | `Translator` | an explicit locale: mail, a worker tick, a preview |

`Translator` with no type argument keeps taking any `string`, which is what `@ultimat3/ui` and
`@ultimat3/mail` are built against. `has()` and `raw()` stay permissive on purpose — a probe for
a key that may not exist is what they are for.

## Plurals are CLDR, not `n === 1`

Author two forms with `key` / `key_plural`, or all forms a locale needs with
`key_<category>` where category is `zero | one | two | few | many | other`.

```json
{ "files": { "n_one": "{count} plik", "n_few": "{count} pliki", "n_many": "{count} plików" } }
```

`t('files.n', { count: 3 })` → `3 pliki`, `{ count: 5 }` → `5 plików`. Selection runs
through `Intl.PluralRules`, so Polish, Russian and Arabic work without a special case.

Suffixes are underscores on the leaf, never a nested `{ one, other }` branch: the runtime probes
`files.n_few`, and `TranslationKey` admits the stem `files.n` for exactly the same reason.

## Catalogs

Author nested and feature-namespaced; `defineCatalogs` flattens to dot-keys and rejects a
non-string leaf with `X_CATALOG_INVALID`. Registration order is framework then app — later
wins, which is how an app overrides `errors.notFound.title` without forking the framework.

`src/catalogs/en.json` ships the framework's own strings: `errors.*`, `auth.*`,
`pagination.*`, `admin.*`, `validation.*`, `money.refused.*`, `common.*`, `time.cron.*`, `ui.*` — and
`ro.json`, `es.json`, `pt-BR.json` the same keys translated (`FRAMEWORK_CATALOGS`).

**Each is registered under the language it is written in** — the golden rule applies to framework
strings too. An app's `ro`, `pt`, `pt-PT` or `es-MX` catalog stands on the shipped Romanian, Portuguese or
Spanish one, its own strings on top. A language the framework does not ship (`de`) renders
`⟦errors.notFound.title⟧` for a key the app has not translated, never `Page not found`: filling
every locale with the English catalog is a fallback chain, it reads as `isMiss === false`, and
`auditCatalogs()` cannot see it because `CatalogSet.catalogs` carries app strings only.

### Split catalogs

**A locale is one file or one directory of namespace files, never both.** `As of 2026-11`.

| Form | Holds | Index imports |
|---|---|---|
| flat | `catalogs/en.json`: every namespace | `import en from '../catalogs/en.json'` |
| split | `catalogs/en/<namespace>.json`: that namespace's subtree; `site/home.json` is `site.home.*` | `import { catalog as en } from '../catalogs/en'` — the generated barrel `catalogs/en/index.ts` |

`bunx x i18n split [<locale>]` migrates, losslessly and idempotently. This package reads no file:
the CLI hands each one over parsed, and these are the pure halves.

| Export | Does |
|---|---|
| `joinCatalogFiles(files)` | `{ path, name, value }[]` → one `Catalog`; a key two files define, or a leaf one file defines that another nests under, is `X_CATALOG_KEY_DUPLICATE` naming both |
| `partitionCatalog(catalog, names?)` | the inverse: file name → its keys, each key in the existing file of its longest prefix, else its namespace's own; a top-level key is `X_CATALOG_INVALID` |
| `catalogFilePrefix(name)` · `catalogFileName(prefix)` | `site/home.json` ↔ `site.home` |
| `catalogLayoutMixed(locale)` | `X_CATALOG_LAYOUT_MIXED`, raised by the CLI for `en.json` beside `en/` |

## A catalog slice for an island

A translator is a function and cannot be an island's prop. `catalogSubset(t, keys)` resolves the
templates `keys` name — every plural variant and every `_select_`/`_ordinal_` family member
included (found through `t.keys()`) — into `{ locale, catalog }`, plain JSON;
the island builds `subsetTranslator(subset)` over it: the same lookup, interpolation, CLDR plural
pick and loud `⟦key⟧` miss as the server's. Both are on `@ultimat3/i18n/subset`, an entry that
installs no framework catalog (the barrel does), so an island chunk can import it.
`@ultimat3/ui`'s `uiCatalog(t)` is the design system's own slice.

## In a browser-only app (Vite, Tauri)

No server, no request context, no `node:` shim. Both entries evaluate in a browser bundle with
every `node:` builtin emptied, and translate over a catalog the app already holds
(`browser-safe.test.ts`):

| The app holds | Write |
|---|---|
| its nested catalog JSON | `catalogTranslator(loadCatalog(en), 'en')` from `@ultimat3/i18n` |
| a flat `{ locale, catalog }` slice | `subsetTranslator(subset)` from `@ultimat3/i18n/subset` — no framework catalog installed |

Same lookup, interpolation, CLDR plural pick and loud `⟦key⟧` miss as the server's `t()`. There is
no third entry: these are the one translator, `catalogTranslator`, reached two ways for two shapes.

## Reading an app's declared locales (tooling)

`@ultimat3/i18n/app-catalogs` — server-only, its own entry so no island bundle carries it:

| Export | What |
|---|---|
| `APP_CATALOGS_PATH` | `'packages/i18n/src/index.ts'`, where `x new` writes the app's `defineCatalogs()` |
| `loadAppCatalogs(root)` | imports that module and answers `{ locales, defaultLocale }` (default first), or `undefined` when no `defineCatalogs()` was declared — never the ambient `localeConfig()` read blind. An exported set answers for itself, whatever the locale config says by then. A module that throws rejects with its own error |
| `appLocaleSet(root)` | the same answer, with `UNDECLARED_LOCALES` for an app that declared nothing — what every consumer that needs *a* locale asks |
| `UNDECLARED_LOCALES` | `{ locales: ['en'], defaultLocale: 'en' }`, frozen: the one answer for an app with no catalogs, so the PWA manifest, the service worker, the prerender and every `x` command agree |
| `AppLocaleSet` | the type of both answers |

The one reader the CLI (`loadApp`'s `locales`, the pwa manifest and service worker, the static export, `x shot`, `x g`, `x i18n`) and `@ultimat3/testing`'s e2e preload share. `@ultimat3/testing` asks `loadAppCatalogs` deliberately: an app that declared nothing pins no browser language rather than a guessed one.

`DEFAULT_LOCALE`, `directionOf` and `isRtl` are `@ultimat3/core`'s since 25.0.0 — import them from there. `Direction` stays a type re-export, because `currentDirection()` returns it.

## Enforcement

`recordingTranslator(t)` wraps a translator and records each `TranslationMiss` (`{ key, slot? }`) for
a surface that refuses rather than shows `⟦key⟧`; `selectMessageKey()` is the one key selection it
and `t()` share.

`extractKeys()` scans source for `t('...')` calls, plus any other `callees` and key-bearing
`properties` (`{ name, whenFileContains? }`: a literal value is a usage, anything else `dynamic`)
the caller declares; this package names no API but its own. `auditCatalogs()` reports keys used,
keys missing per locale (`reference` makes each key that locale defines owed by the rest, by
plural stem, in `required`), and keys defined but never used — `x i18n check` and the `x verify`
gate read that report.

```
X_CATALOG_MISSING_KEYS: catalog is incomplete
  cause: packages/i18n/catalogs/es.json is missing 2 key(s) source names or the reference locale defines: admin.nav.jobs, common.save
  fix:   x i18n sync es
```

## Errors

| Code | When |
|---|---|
| `X_LOCALE_UNSUPPORTED` | a tag outside the supported set was asserted, or a `defineCatalogs` default that is not one of its locales |
| `X_LOCALE_INVALID` | `defineCatalogs` or `configureLocales` was given a tag that is not well-formed BCP 47 (`en_US`). **`@ultimat3/core`'s code**, raised by its `assertLocale` — not this package's `I18nError` |
| `X_CATALOG_MISSING_KEYS` | a shipped locale lacks a key the source uses |
| `X_CATALOG_INVALID` | non-string leaf, bad key segment, or a dotted/nested collision |
| `X_CATALOG_LAYOUT_MIXED` | a locale has both `catalogs/<locale>.json` and `catalogs/<locale>/` |
| `X_CATALOG_KEY_DUPLICATE` | two namespace files of one split locale define one key |

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `I18nError` | `X_LOCALE_UNSUPPORTED`, `X_CATALOG_MISSING_KEYS`, `X_CATALOG_INVALID`, `X_CATALOG_UNREGISTERED`, `X_CATALOG_LAYOUT_MIXED`, `X_CATALOG_KEY_DUPLICATE` | `src/errors.ts` |

## Why it exists

Retrofitting i18n means touching every string in the app. Structuring for many locales on
day one costs nothing; the loud-miss rule is what keeps it honest once there are two.

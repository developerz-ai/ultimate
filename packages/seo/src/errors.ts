// @ultimat3/seo error codes. Every one names the exact route file and the exact edit, because an
// SEO rule that cannot say which route broke it is a rule nobody acts on. What they are NOT, `As
// of 2026-08`, is a build gate: no step of `x verify` calls the asserts that throw them (see
// `README.md`), so they fail the app that calls one itself and nothing else.

import {
  NotImplementedError,
  registerErrorCodes,
  renderFixLiteral,
  UltimateError,
} from '@ultimat3/core';
// errors.ts <-> images.ts: images.ts throws imageQueryInvalid() and this file spells its fix
// using images.ts's IMAGE_QUERY_KEYS. Safe like core's errors.ts <-> error-codes.ts cycle:
// nothing at this module's top level reads the import, only the factory body below does, and by
// the time that runs both modules have finished loading.
import { IMAGE_QUERY_KEYS } from './images';

export const SEO_ERROR_CODES = {
  metaMissing: 'X_SEO_META_MISSING',
  duplicateMeta: 'X_SEO_DUPLICATE_META',
  metaTooLong: 'X_SEO_META_TOO_LONG',
  canonicalMismatch: 'X_SEO_CANONICAL_MISMATCH',
  ldInvalid: 'X_LD_INVALID',
  sitemapTooLarge: 'X_SITEMAP_TOO_LARGE',
  imageQueryInvalid: 'X_IMAGE_QUERY_INVALID',
  linkInvalid: 'X_SEO_LINK_INVALID',
  sitemapEntryInvalid: 'X_SITEMAP_ENTRY_INVALID',
  llmsDescriptionMissing: 'X_SEO_LLMS_DESCRIPTION_MISSING',
  ogImageConflict: 'X_SEO_OG_IMAGE_CONFLICT',
  refreshInvalid: 'X_SEO_REFRESH_INVALID',
} as const;

export type SeoErrorCode = (typeof SEO_ERROR_CODES)[keyof typeof SEO_ERROR_CODES];

/**
 * Every code here is seo's own, so the registration is unconditional and atomic — a collision must
 * surface as X_ERROR_CODE_DUPLICATE, never as a first-writer-wins title. A performance budget is
 * deliberately not among them: `@ultimat3/render` owns `X_BUDGET_EXCEEDED` and `@ultimat3/cli`'s
 * `checkBudgets` is the gate that throws it, so seo naming the same condition was a second code
 * for one fault whose only thrower was its own test. `errors.test.ts` pins the set.
 * `X_NOT_IMPLEMENTED` is core's, and so is its one constructor: `notImplementedDriver` below builds
 * core's `NotImplementedError`, never a `SeoError` carrying the code. `X_IMAGE_UNSUPPORTED` is
 * core's codec's, untitled here.
 */
registerErrorCodes(
  {
    X_SEO_META_MISSING: { title: 'a site/ route is missing required metadata' },
    X_SEO_DUPLICATE_META: { title: 'two routes share a title or description' },
    X_SEO_META_TOO_LONG: { title: 'title or description exceeds what search results render' },
    X_SEO_CANONICAL_MISMATCH: { title: 'canonical URL does not match the route path' },
    X_LD_INVALID: { title: 'JSON-LD node is missing a required schema.org field' },
    X_SITEMAP_TOO_LARGE: { title: 'sitemap exceeds the 50,000-entry protocol limit' },
    X_IMAGE_QUERY_INVALID: { title: 'an image transform query parameter is present but unusable' },
    X_SEO_LINK_INVALID: { title: 'a route meta link is unsafe or would fetch nothing' },
    X_SITEMAP_ENTRY_INVALID: {
      title: 'a sitemap entry carries a lastmod or a locale the sitemap cannot write',
    },
    X_SEO_LLMS_DESCRIPTION_MISSING: { title: 'a page listed in llms.txt has no description' },
    X_SEO_OG_IMAGE_CONFLICT: { title: 'a route meta og declares both image and capture' },
    X_SEO_REFRESH_INVALID: { title: 'a route meta refresh is not a delay and a same-origin path' },
  },
  { owner: 'framework' },
);

export interface SeoErrorInit {
  readonly code: SeoErrorCode;
  readonly cause: string;
  readonly fix: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export class SeoError extends UltimateError {
  override readonly name: string = 'SeoError';

  constructor(init: SeoErrorInit) {
    super({
      code: init.code,
      cause: init.cause,
      fix: init.fix,
      meta: init.meta,
    });
  }
}

/** A `site/` route without a title or description. Names the file, not the URL. */
export function metaMissing(file: string, path: string, field: string): SeoError {
  return new SeoError({
    code: SEO_ERROR_CODES.metaMissing,
    cause: `${file} (route "${path}") has no meta.${field}`,
    fix: `meta: { ${field}: '…' }   // in defineRoute() in ${file}`,
    meta: { file, path, field },
  });
}

/**
 * A `titleTemplate` that cannot place the title. Reported under `X_SEO_META_MISSING` because that
 * is what it produces — every page's `<title>` is the brand and the route's own title is gone —
 * and the reader lands on the page about missing metadata, which is where the answer is.
 */
export function titleTemplateSlotMissing(file: string, path: string): SeoError {
  return new SeoError({
    code: SEO_ERROR_CODES.metaMissing,
    cause: `${file} (route "${path}") declares a titleTemplate with no %s slot, so the page title is discarded and every route renders the brand alone`,
    fix: `meta: { titleTemplate: '%s — Ultimate' }   // the %s slot, in ${file} — or delete titleTemplate and let meta.title stand alone`,
    meta: { file, path, field: 'titleTemplate' },
  });
}

export function duplicateMeta(field: string, value: string, files: readonly string[]): SeoError {
  return new SeoError({
    code: SEO_ERROR_CODES.duplicateMeta,
    cause: `${files.length} routes share the same ${field} ${JSON.stringify(value)}: ${files.join(', ')}`,
    fix: `meta: { ${field}: '<unique to this route>' }   // in each of those routes' defineRoute()`,
    meta: { field, value, files },
  });
}

export function metaTooLong(file: string, field: string, length: number, max: number): SeoError {
  return new SeoError({
    code: SEO_ERROR_CODES.metaTooLong,
    cause: `${file} has a ${length}-character ${field}; search results truncate past ${max}`,
    fix: `meta: { ${field}: '<at most ${max} characters>' }   // shortened, in ${file}`,
    meta: { file, field, length, max },
  });
}

export function canonicalMismatch(file: string, canonical: string, expected: string): SeoError {
  return new SeoError({
    code: SEO_ERROR_CODES.canonicalMismatch,
    cause: `${file} declares canonical ${canonical} but the route resolves to ${expected}`,
    fix: `meta: { canonical: ${renderFixLiteral(expected, "'<the route URL>'")} }   // in ${file} — or delete it and let the route supply it`,
    meta: { file, canonical, expected },
  });
}

/**
 * A `meta.links` entry that cannot ship: an href that is not a path or an http(s) URL, a preload
 * with no `as`, a font preload with no `crossorigin`. `file` is known to the build gate and not to
 * a render — the renderer's message names the link, which the route's source contains verbatim.
 */
export function linkInvalid(link: string, problem: string, file?: string): SeoError {
  const where = file === undefined ? 'the route' : file;
  return new SeoError({
    code: SEO_ERROR_CODES.linkInvalid,
    cause: `${where} declares meta ${link}, which ${problem}`,
    fix: `meta: { links: [{ rel: 'preload', href: '/assets/…', as: 'font', crossorigin: 'anonymous' }] }   // in defineRoute() in ${where}: a path or an http(s) href, as on every preload, crossorigin on a font preload`,
    meta: { link, problem, ...(file === undefined ? {} : { file }) },
  });
}

/** A `meta.refresh` that is not a whole-second delay and, if it names one, a path on this origin. */
export function refreshInvalid(refresh: string, problem: string): SeoError {
  return new SeoError({
    code: SEO_ERROR_CODES.refreshInvalid,
    cause: `the route declares meta refresh ${refresh}, which ${problem}`,
    fix: "meta: { refresh: { seconds: 2, url: '/checkout/return' } }   // in the route's defineRoute(): a whole number of seconds from 0 to 86400, and a url that is a path on this origin, or none to reload the page itself",
    meta: { refresh, problem },
  });
}

/**
 * `meta.og` naming both a hosted `image` and a `capture`: the type forbids it, a cast or a JS
 * caller does not, and the two renders would disagree (the export publishes the capture, a served
 * page names no `og:image`). `file` as for `linkInvalid`.
 */
export function ogImageConflict(file?: string): SeoError {
  const where = file === undefined ? 'the route' : file;
  return new SeoError({
    code: SEO_ERROR_CODES.ogImageConflict,
    cause: `${where} declares meta.og with both image and capture`,
    fix: `og: { image: '/card.png' }   # or og: { capture: '/og/<page>' }, never both, in defineRoute({ meta }) in ${where}`,
    meta: file === undefined ? {} : { file },
  });
}

export function ldInvalid(type: string, field: string, hint: string): SeoError {
  return new SeoError({
    code: SEO_ERROR_CODES.ldInvalid,
    cause: `ld.${type}() received an empty or missing "${field}" (${hint})`,
    fix: `{ ${field}: '…' }   // non-empty, in the ld.${type}() call — schema.org requires it`,
    meta: { type, field },
  });
}

export function sitemapTooLarge(count: number, max: number): SeoError {
  return new SeoError({
    code: SEO_ERROR_CODES.sitemapTooLarge,
    cause: `sitemap index would hold ${count} sitemaps; the protocol limit is ${max}`,
    fix: 'meta: { robots: { index: false } }   // on each non-indexable route — or shard the site across hostnames',
    meta: { count, max },
  });
}

/**
 * A page a sitemap was asked to list with a `lastmod` or a locale it cannot write. `file` is the
 * route's source — where the `prerender()` that answered the entry lives.
 */
export function sitemapEntryInvalid(file: string, path: string, problem: string): SeoError {
  return new SeoError({
    code: SEO_ERROR_CODES.sitemapEntryInvalid,
    cause: `${file} lists "${path}" in the sitemap with ${problem}`,
    fix: `x verify --json   # after prerender() in ${file} answers lastmod as a Date or an ISO 8601 string with a zone (row.updatedAt), and locales naming only locales the app routes`,
    meta: { file, path, problem },
  });
}

/**
 * `parseImageQuery`'s only refusal: a `?w=`/`?q=`/`?f=` value present but not usable — serving
 * the untransformed original against a URL that asked for a size would be the layout shift this
 * contract exists to prevent, so an unusable value throws instead of falling back silently. A
 * format string naming no *real* encoder is a different failure (`image-driver.ts`'s
 * `X_IMAGE_UNSUPPORTED`); this code never covers it.
 *
 * The `fix` is written as an inline ternary, not a helper call, so the `errors` gate step can
 * still read each branch as a literal — a `fix` computed behind a function call has nothing for
 * a static scan to check, and the gate would silently wave the whole thing through.
 */
export function imageQueryInvalid(param: string, value: string, reason: string): SeoError {
  return new SeoError({
    code: SEO_ERROR_CODES.imageQueryInvalid,
    cause: `?${param}=${value} is not usable: ${reason}`,
    fix:
      param === IMAGE_QUERY_KEYS.quality
        ? `request ?${IMAGE_QUERY_KEYS.quality}=75 — a whole number from 1 to 100`
        : param === IMAGE_QUERY_KEYS.format
          ? `request ?${IMAGE_QUERY_KEYS.format}=webp — a non-empty format name`
          : `request ?${IMAGE_QUERY_KEYS.width}=640 with a positive integer width`,
    meta: { param, value, reason },
  });
}

/**
 * The vocabulary a **user-supplied** `ImageTransformDriver` uses to report a capability it
 * does not implement — a CDN driver with no blur endpoint, say. `builtinImageDriver` needs it
 * for nothing; it implements both entry points. Exported so a partial driver fails with a code
 * and a fix instead of returning an unoptimised original and calling that a transform.
 *
 * `at` is the driver's own module path — pass `import.meta.path`. It is required because
 * `driver` is a display name, and a fix an agent cannot open is not a fix.
 */
export function notImplementedDriver(
  driver: string,
  capability: string,
  at: string,
): NotImplementedError {
  return new NotImplementedError({
    cause: `the ${driver} image driver does not implement ${capability} yet`,
    fix: `builtinImageDriver({ read })   // swap the driver for this one (png and jpeg, no dependencies) — or implement ${capability} in ${at}; then x build --json`,
    meta: { driver, capability, at },
  });
}

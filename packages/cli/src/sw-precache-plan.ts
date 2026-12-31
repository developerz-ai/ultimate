// What the service worker is told about: every navigable route spelled once per routed locale, and
// the precache narrowed to what a precached page is drawn with. Split from `sw-artifacts.ts`, which
// composes the worker; this file decides its inputs.

import { localeSegment, localizePath } from '@ultimat3/core';
import { httpRouter, matchRoute } from '@ultimat3/http';
import type { PrecacheAsset, PwaRoute } from '@ultimat3/pwa';
import { strategyFor } from '@ultimat3/pwa';
import type { RouteDescriptor } from '@ultimat3/render';
import { parseHashedAssetUrl } from '@ultimat3/render/server';
import type { IslandBundle } from './island-bundle';
import type { NavigationDocumentHead } from './page-navigation';
import type { StyleBundle } from './style-bundle';

/**
 * One rendered document, as the precache manifest needs it.
 *
 * `revision` is `contentHash(html)` — `@ultimat3/render`'s own, the function that already stamps
 * an ETag — and never the build id. `precache.ts`' header states the rule and nothing kept it:
 * `pwaRoutes` projected four of `PwaRoute`'s eight fields, so every route entry read
 * `{"url":"/","revision":"build-aaa","bytes":0}` and two deploys of a byte-identical site
 * re-fetched every precached document. The zero was the second half — `DEFAULT_PRECACHE_WARN_BYTES`
 * is a 5 MB budget over a total that could not count one byte of HTML.
 */
export interface RenderedDocument {
  readonly revision: string;
  readonly bytes: number;
  /**
   * The same-origin scripts and island entries the document names (`measureDocumentJs`'s
   * `entries`), so a precached page's islands are precached with it and no other page's are.
   */
  readonly assets?: readonly string[];
}

/** The app's routed locales, default first — `@ultimat3/i18n`'s `routedLocales()` and fallback. */
export interface RoutedLocales {
  readonly routed: readonly string[];
  readonly fallback: string;
}

type NavigableRoute = RouteDescriptor & { readonly surface: 'site' | 'app' };

/** `api/` and `shared/` are no document a browser navigates to. */
const navigable = (route: RouteDescriptor): route is NavigableRoute =>
  route.surface === 'site' || route.surface === 'app';

const spell = (path: string, locale: string, locales: RoutedLocales): string =>
  localizePath(path, locale, locales.routed, locales.fallback);

/**
 * The route table, as the service worker sees it — once per routed locale. The server strips a
 * `/en/` prefix before it matches (`@ultimat3/http`'s `locale-prefix.ts`), and the worker matches
 * pathnames: with one spelling per route, no `/en/…` URL had a rule, so the English site was never
 * cached and never offline (one adopter, 22.3.2). Only the fields a browser can act on cross,
 * plus — for a spelling this build rendered — the content hash and byte count of its document.
 */
export function pwaRoutes(
  routes: readonly RouteDescriptor[],
  documents: ReadonlyMap<string, RenderedDocument>,
  locales: RoutedLocales,
): readonly PwaRoute[] {
  return routes.filter(navigable).flatMap((route) =>
    locales.routed.map((locale): PwaRoute => {
      const path = spell(route.path, locale, locales);
      // A `Map`, so a route path that happens to spell a prototype member cannot answer with one.
      const document = documents.get(path);
      return {
        path,
        surface: route.surface,
        mode: route.mode,
        offline: route.offline,
        dynamic: route.dynamic,
        personal: route.personal,
        ...(route.workerStrategy === undefined ? {} : { strategy: route.workerStrategy }),
        // Absent rather than invented for a route no build rendered — an `ssr` page, or one this
        // pass could not produce. `buildPrecacheManifest` then falls back to the build id.
        ...(document === undefined ? {} : { revision: document.revision, bytes: document.bytes }),
      };
    }),
  );
}

/** `['en']` for an `es-co` app routing `es-co` and `en` — the prefixes the default locale has not. */
export const localePrefixes = (locales: RoutedLocales): readonly string[] =>
  locales.routed
    .map(localeSegment)
    .filter((segment) => segment !== localeSegment(locales.fallback));

/**
 * The route table with a row for the offline document's own address, as the route that serves it
 * says it is drawn. That route is the server's answer (`matchRoute`), which goes by the pattern: with
 * `/docs` for a fallback and `/docs/*path` in the table, comparing the two texts found no route, and
 * the document was fetched ahead without its stylesheet and in the default locale alone.
 *
 * `generateServiceWorker` precaches the address itself, once: with `runtime` on the route, `/en/offline`
 * waited for a visit nobody makes, and offline that visitor got the default locale's page.
 */
export function withOfflineRoute(
  routes: readonly RouteDescriptor[],
  fallback: string,
): readonly RouteDescriptor[] {
  const pages = routes.filter(navigable);
  const table = httpRouter(
    pages.map(({ path, file }) => ({
      method: 'GET',
      path,
      meta: { name: file, auth: 'public' },
      handler: () => new Response(null),
    })),
  );
  const match = matchRoute(table, 'GET', fallback);
  const served = match.ok ? pages.find((route) => route.path === match.route.path) : undefined;
  if (served === undefined) return routes;
  const offline = served.offline === 'runtime' ? 'precache' : served.offline;
  const own: RouteDescriptor = { ...served, path: fallback, dynamic: false, offline };
  return [...routes.filter((route) => route.path !== fallback), own];
}

const precached = (route: PwaRoute): boolean =>
  route.offline === 'precache' && route.dynamic !== true && strategyFor(route) !== 'network-only';

export interface PrecacheAssetInput {
  /** The table `withOfflineRoute` answers: the offline document's address has a row in it. */
  readonly routes: readonly RouteDescriptor[];
  readonly documents: ReadonlyMap<string, RenderedDocument>;
  readonly locales: RoutedLocales;
  readonly islands: IslandBundle;
  readonly styles: StyleBundle;
  /** Every framework script the build has. One rides the precache when a document names it. */
  readonly scripts: readonly { readonly url: string; readonly bytes: number }[];
  /** The client router and the surfaces that use it. Absent: a rendered document names it, or none. */
  readonly navigation?: Pick<NavigationDocumentHead, 'surfaces' | 'scriptUrl'> | undefined;
  /** The offline document's path: what it is drawn with rides whatever its own route says. */
  readonly fallback: string;
  /**
   * `pwa.offline.image` / `pwa.offline.font`: the worker answers a failed image or font request
   * from the PRECACHE only, so a placeholder nothing precached is a branch that matches nothing.
   * `buildId` is the revision of one whose bytes this build cannot hash — the offline document's.
   */
  readonly placeholders?: { readonly urls: readonly string[]; readonly buildId: string };
}

/**
 * What the PRECACHED pages and the offline document are drawn with: the island chunks they boot,
 * the stylesheet of their surface, the framework scripts they name. Never the whole build: every
 * island was precached once, so a first anonymous visit to a marketing page downloaded the admin,
 * KYC and payment islands too (43 chunks, ~1 MB on one adopter, 22.3.2), and every surface's
 * stylesheet was until 2026-12-25 (three of 170 to 230 kB for a visitor who read one public page). The
 * rest are cached the first time a page asks for one: each URL here is under a runtime asset prefix
 * (`RUNTIME_ASSETS`, `sw-artifacts.ts`), and one that is not would be lost to an offline page.
 *
 * Two readers of "which islands", and an island either one names is wanted. Every build resolves
 * each precached route's declared island `src` against its own file — `island()` is
 * route-module-local by construction. The static export has rendered the documents as well, and
 * adds the chunk URLs each one names; `x dev` and the container emit the worker at boot, before any
 * page has rendered, and have the declared ones alone.
 *
 * A stylesheet needs neither: `stylesheetOf` links a document its surface's sheet, in both. Nor
 * does the client router, which a surface uses or does not (`navigation`); one page that opted out
 * (`navigation: 'document'`) is not asked about. The page boot and the sync worker have the documents
 * alone: they are on personal pages only, which are never precached.
 *
 * Sorted by url, because `buildPrecacheManifest` sorts its own entries but the ASSET list is what
 * decides which of two equal urls wins, and `sw.js` must be byte-identical for identical input.
 */
export function precacheAssets(input: PrecacheAssetInput): readonly PrecacheAsset[] {
  const wanted = new Set<string>();
  const paths = new Set(
    pwaRoutes(input.routes, input.documents, input.locales)
      .filter(precached)
      .map((route) => route.path),
  );
  for (const locale of input.locales.routed)
    paths.add(spell(input.fallback, locale, input.locales));
  for (const path of paths) {
    for (const url of input.documents.get(path)?.assets ?? []) wanted.add(url);
  }
  for (const route of input.routes.filter(navigable)) {
    const isFallback = route.path === input.fallback;
    if (!isFallback && !precached(route)) continue;
    const stylesheet = input.styles.hrefFor(route.surface);
    if (stylesheet !== undefined) wanted.add(stylesheet);
    if (input.navigation?.surfaces.has(route.surface)) wanted.add(input.navigation.scriptUrl);
    const resolve = input.islands.resolverFor(route.file);
    for (const src of route.islandSources) {
      try {
        wanted.add(resolve(src));
      } catch {
        // A src the bundle cannot resolve fails the RENDER that names it, with its own finding;
        // here it only means there is no chunk to precache.
      }
    }
  }
  // A wanted entry brings the shared chunks it imports: offline, an entry whose chunk was never
  // cached is an island that fails to boot on the one page that promised to work without a network.
  for (const chunk of input.islands.chunks) {
    if (wanted.has(chunk.url)) for (const url of chunk.imports) wanted.add(url);
  }
  const chunks: PrecacheAsset[] = [
    ...input.islands.chunks.filter((chunk) => wanted.has(chunk.url)),
    ...input.islands.shared.filter((chunk) => wanted.has(chunk.url)),
    ...input.styles.chunks.filter((chunk) => wanted.has(chunk.url)),
    ...input.scripts.filter((script) => wanted.has(script.url)),
  ].map((chunk) => ({ url: chunk.url, revision: chunk.url, bytes: chunk.bytes }));
  return [...chunks, ...placeholderAssets(input, new Set(chunks.map((chunk) => chunk.url)))].sort(
    (a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0),
  );
}

/**
 * The placeholders on the offline document's terms (`buildPrecacheManifest`'s `fallback` entry):
 * never refused here — this pass cannot see the site assets, and the worker installs entry by
 * entry, so a URL that 404s costs that entry and the branch falls through to the 503 — and
 * stamped with the build id unless the URL is content-addressed, which is its own revision. Bytes
 * unknown count 0, as the offline document's do. A chunk already listed keeps its own entry.
 */
function placeholderAssets(
  input: PrecacheAssetInput,
  listed: ReadonlySet<string>,
): PrecacheAsset[] {
  const out = new Map<string, PrecacheAsset>();
  const placeholders = input.placeholders;
  if (placeholders === undefined) return [];
  for (const url of placeholders.urls) {
    if (listed.has(url) || out.has(url)) continue;
    const hashed = parseHashedAssetUrl(url) !== undefined;
    out.set(url, { url, revision: hashed ? url : placeholders.buildId, bytes: 0 });
  }
  return [...out.values()];
}

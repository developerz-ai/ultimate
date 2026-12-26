// `sw.js` and its registration script, built from the route table and the island bundle — the one
// caller of `@ultimat3/pwa`'s `generateServiceWorker`, which had none outside its own package
// until #390. Beside `pwa-artifacts.ts` and not inside it: that file needs a root and a config
// file, this one needs a booted app and a finished build.

import { escapeHtml } from '@ultimat3/core';
import type { PrecacheManifest, VapidConfig } from '@ultimat3/pwa';
import { generateServiceWorker, PUSH_KEY_META } from '@ultimat3/pwa';
import type { RouteDescriptor } from '@ultimat3/render';
import type { IslandBundle } from './island-bundle';
import { ISLAND_BASE_PATH } from './island-bundle';
import { msg } from './messages';
import type { NavigationDocumentHead } from './page-navigation';
import type { PwaArtifacts } from './pwa-artifacts';
import type { StyleBundle } from './style-bundle';
import { STYLE_BASE_PATH } from './style-bundle';
import type { RenderedDocument } from './sw-precache-plan';
import { localePrefixes, precacheAssets, pwaRoutes } from './sw-precache-plan';
import { FRAMEWORK_ASSET_BASE_PATH } from './worker-bundle';

export type { RenderedDocument, RoutedLocales } from './sw-precache-plan';

/** Root scope, so `/sw.js` and nothing under a directory — `assertScope` refuses the rest. */
export const SERVICE_WORKER_PATH = '/sw.js';
export const SW_SCOPE = '/';

/**
 * Where every asset the precache may leave out is served from, each URL named by its content. The
 * worker keeps one at a page's first request for it: without its prefix here it is never kept, and
 * a page opened before opens offline without its style.
 */
const RUNTIME_ASSETS: readonly string[] = [
  ISLAND_BASE_PATH,
  STYLE_BASE_PATH,
  FRAMEWORK_ASSET_BASE_PATH,
].map((base) => `${base}/`);

/**
 * The registration is an EXTERNAL script, never inline, and that is a CSP fact rather than a
 * preference: `startWeb` computes a `script-src` sha256 for each inline script it serves, so an
 * unhashed one is blocked in the container while passing report-only under `x dev` — which is
 * exactly how the hydration runtime shipped broken once already.
 */
export const SW_REGISTER_PATH = '/x-sw-register.js';

/** How long a returning tab waits between two `sw.js` update checks — five minutes. */
export const SW_UPDATE_INTERVAL_MS = 300_000;

export interface ServiceWorkerArtifacts {
  /** `sw.js`, deterministic for identical input. */
  readonly source: string;
  /** `x-sw-register.js`, the lines that install it and look for its successor. */
  readonly register: string;
  /** The `<script src>` tag, appended to `PwaArtifacts.head` by every surface that serves it. */
  readonly head: string;
  readonly precache: PrecacheManifest;
  /** Precache budget findings — reported by `x build`, so the ceiling is not a designed thing. */
  readonly warnings: readonly string[];
}

export interface ServiceWorkerInput {
  /**
   * What `loadPwaArtifacts` read out of `app.config.ts`. The whole object rather than three loose
   * fields, because a second reader of that file is a second answer to what the app declared.
   */
  readonly pwa: PwaArtifacts;
  readonly buildId: string;
  readonly routes: readonly RouteDescriptor[];
  readonly islands: IslandBundle;
  /**
   * The surface stylesheets every document links. The sheet of a surface with a precached page, or
   * with the offline document, rides the precache; a page with no CSS is one nobody can read. Any
   * other is kept when a page first asks for it (`RUNTIME_ASSETS`).
   */
  readonly styles: StyleBundle;
  /**
   * What the build RENDERED, keyed by the route path it was rendered for. Optional because only a
   * static export has documents to hash: `x dev` and the container emit the worker at boot, where
   * no page has been built yet, and `buildPrecacheManifest` falls back to the build id for a route
   * this map does not name.
   */
  readonly documents?: ReadonlyMap<string, RenderedDocument>;
  /**
   * The page's framework scripts — realtime's page boot and sync worker (`pageSync(…).scripts`), and
   * the client router when a surface opted in (`pageNavigation(…).script`). Precached where a
   * precached document names one, kept at the first request otherwise: an offline reload that cannot
   * load the boot restores no record and shows the old count.
   */
  readonly scripts?: readonly { readonly url: string; readonly bytes: number }[];
  /**
   * `pageNavigation(…).head`, from a boot that has rendered no document: the router rides the
   * precache where a precached page is on a surface that uses it. A static export leaves it out, and
   * its documents name the router themselves.
   */
  readonly navigation?: NavigationDocumentHead | undefined;
  /**
   * The installed Web Push runtime's public key and subject (`@ultimat3/pwa`'s `installedVapid()`),
   * which the boot put there from `pwa.push` and the VAPID pair — or absent where no runtime runs:
   * a static export serves no subscribe action, so its worker carries no push handler.
   */
  readonly vapid?: VapidConfig | undefined;
}

/**
 * The registration, and every line of it earns its bytes. `load` because registration competes with
 * the page's own first paint for the same network. `scope: '/'` stated rather than inferred, so a
 * change to where the file is served is a build-time refusal (`assertScope`) instead of a worker
 * that silently controls a subdirectory. The `catch` because a registration that throws in a
 * browser with service workers disabled — an incognito profile, an enterprise policy — must not
 * take an otherwise working page down with it.
 *
 * `registration.update()` when a hidden tab comes back, at most once per `SW_UPDATE_INTERVAL_MS`
 * (22.3.2). A browser checks for a new `sw.js` on a NAVIGATION; a tab left open for days makes
 * none, so the new worker was found only on the click that was already answered by the old one. The
 * throttle keeps an alt-tabbing reader from re-downloading the worker on every focus, and the
 * swallowed rejection is the offline case. It never posts `skip-waiting` and never reloads: the
 * worker skips waiting itself (`@ultimat3/pwa`'s install block), and a reload under a reader who is
 * typing is the one thing an update must not do — the next navigation gets the new HTML.
 *
 * EXPORTED because a static export has to put these bytes on disk BEFORE it renders, not after.
 * The file is named by every document and weighed by `measureDocumentJs`, and it used to be
 * written last, beside `sw.js` — so the measurement read a file that did not exist yet on a clean
 * output directory, and the PREVIOUS build's copy on a reused one. `sw.js` still comes last, for
 * the reason its own comment gives (its precache manifest is built from the rendered documents'
 * content hashes); this half depends on nothing but constants, so it can and must come first.
 */
export const serviceWorkerRegistration = (): string =>
  `if ('serviceWorker' in navigator) {
  addEventListener('load', function () {
    navigator.serviceWorker
      .register(${JSON.stringify(SERVICE_WORKER_PATH)}, { scope: ${JSON.stringify(SW_SCOPE)} })
      .then(function (registration) {
        var checked = Date.now();
        document.addEventListener('visibilitychange', function () {
          if (document.visibilityState !== 'visible') return;
          if (Date.now() - checked < ${SW_UPDATE_INTERVAL_MS}) return;
          checked = Date.now();
          registration.update().catch(function () {});
        });
      })
      .catch(function (error) { console.warn('service worker registration failed', error); });
  });
}
`;

/**
 * Build the worker, or answer `undefined` for an app that declared no PWA.
 *
 * A bad `sw.js` is sticky in a way a manifest is not: a manifest a browser dislikes is ignored, a
 * worker that installs and caches wrong keeps serving wrong bytes until the user clears site data.
 * That is why this landed only once a real browser could be driven —
 * `packages/cli/e2e/service-worker.e2e.test.ts` installs the emitted worker in Chrome, takes the
 * network away and asserts the fallback renders.
 *
 * `pwa.enabled` is the one switch, and it is already spent: `loadPwaArtifacts` answers `undefined`
 * for an app that declared no PWA, so a caller only reaches this with an installable one.
 * `defineConfig` refuses `enabled: true` without an absolute `offline.fallback`, and a
 * hand-written config that lacks one reads as `null` here — so `requireOfflineFallback` inside
 * `generateServiceWorker` can never be the thing that fails, and the app gets no worker rather
 * than a worker caching a path nobody declared.
 */
export function serviceWorkerArtifacts(
  input: ServiceWorkerInput,
): ServiceWorkerArtifacts | undefined {
  const pwa = input.pwa;
  const head = serviceWorkerHead(pwa);
  const fallback = pwa.offline.fallback;
  // One predicate DECIDES — `serviceWorkerHead`, so a document can never name a script this
  // function then declines to emit — and the `null` check is what NARROWS `fallback` below:
  // TypeScript cannot learn a `string` from the other's answer, and a cast would hide the day the
  // two stop agreeing.
  if (head === undefined || fallback === null) return undefined;
  const documents = input.documents ?? new Map<string, RenderedDocument>();
  // The offline document is the one entry `buildPrecacheManifest` adds ITSELF, as
  // `reason: 'fallback'`, ahead of every route — and `add()` keeps the first entry per url, so its
  // revision is the one that decides. Without this pair it was the build id whatever the build
  // knew, which re-downloaded the single page an offline navigation depends on on every deploy.
  // Absent when this pass did not render the fallback (no route serves it — `x doctor` reports
  // that as `X_PWA_NO_OFFLINE_FALLBACK`), and then `@ultimat3/pwa` falls back to the build id.
  const fallbackDocument = documents.get(fallback);
  // The set the manifests were built from (`PwaArtifacts.locales`), never the ambient locale
  // config: one answer, so a locale an installed manifest names is always one the worker prefixes.
  const locales = pwa.locales;
  // `generateServiceWorker` precaches `fallback` itself, at that one address: with `runtime` on the
  // route, `/en/offline` waited for a visit nobody makes, and offline that visitor got the default
  // locale's page.
  const routes = input.routes.map((route) =>
    route.path === fallback && route.offline === 'runtime'
      ? { ...route, offline: 'precache' as const }
      : route,
  );
  const output = generateServiceWorker(
    pwaRoutes(routes, documents, locales),
    {
      scope: SW_SCOPE,
      runtimeAssets: RUNTIME_ASSETS,
      localePrefixes: localePrefixes(locales),
      swPath: SERVICE_WORKER_PATH,
      ...(fallbackDocument === undefined
        ? {}
        : {
            offlineFallbackRevision: fallbackDocument.revision,
            offlineFallbackBytes: fallbackDocument.bytes,
          }),
      offline: {
        fallback,
        ...(pwa.offline.image === null ? {} : { image: pwa.offline.image }),
        ...(pwa.offline.font === null ? {} : { font: pwa.offline.font }),
        neverCache: pwa.offline.neverCache,
        personalPages: pwa.offline.personalPages,
      },
      capabilities: { backgroundSync: pwa.backgroundSync, push: pwa.push },
      ...(pwa.push && input.vapid !== undefined ? { vapid: input.vapid } : {}),
      assets: precacheAssets({
        routes,
        documents,
        locales,
        islands: input.islands,
        styles: input.styles,
        scripts: input.scripts ?? [],
        navigation: input.navigation,
        fallback,
        placeholders: {
          urls: [pwa.offline.image, pwa.offline.font].filter((url): url is string => url !== null),
          buildId: input.buildId,
        },
      }),
    },
    input.buildId,
  );
  return {
    source: output.source,
    register: serviceWorkerRegistration(),
    head: head + pushKeyMeta(pwa, input.vapid),
    precache: output.precache,
    // `output.warnings` IS `output.precache.warnings` — the generator returns the manifest's list
    // verbatim — so it is read once, not twice. The push line is this module's own, and it is the
    // one thing the generator cannot say: `generateServiceWorker` emits a push handler only when a
    // VAPID key comes with the capability, and drops it in SILENCE otherwise — which, since the
    // boot installs the runtime whenever `pwa.push` is on, is a build with no runtime behind it.
    warnings: [...output.warnings, ...pushWarning(pwa, input.vapid)],
  };
}

/**
 * The one `<script src>` a document needs, or `undefined` for an app that gets no worker.
 *
 * Separate from `serviceWorkerArtifacts` because the two are wanted at different moments: a static
 * export has to put this tag in every document it renders, and the WORKER cannot be emitted until
 * those documents exist — its precache manifest is built from their content hashes. One predicate
 * for both (`offline.fallback === null` is `generateServiceWorker`'s refusal, spent early), so a
 * document can never name a script the export does not carry.
 *
 * `async`, not `defer`: module scripts run in one order with the deferred ones, so on a slow line
 * every island waited a round trip for a file that does nothing before `load`. An async script in
 * the document still holds that event back, so its listener is never too late.
 */
export const serviceWorkerHead = (pwa: PwaArtifacts): string | undefined =>
  pwa.offline.fallback === null ? undefined : `<script src="${SW_REGISTER_PATH}" async></script>`;

/**
 * `pwa.push: true` in a build no Web Push runtime stands behind. A served boot installs one whenever
 * the flag is on (`runtime-push.ts`, and it refuses to boot without the keys), so this fires for a
 * static export alone — which serves no subscribe action, so a push handler there would be a
 * capability the deploy cannot use. Said, never dropped in silence.
 */
const pushWarning = (pwa: PwaArtifacts, vapid: VapidConfig | undefined): readonly string[] =>
  pwa.push && vapid === undefined ? [msg('cli.build.pushUnwired')] : [];

/**
 * `<meta name="x-push-key">`: the public key `@ultimat3/pwa/client`'s `subscribeToPush` hands the
 * browser. In the document rather than fetched, so subscribing is one click and no round trip, and
 * a key rotation reaches every page on its next render. Public by definition; escaped regardless.
 */
const pushKeyMeta = (pwa: PwaArtifacts, vapid: VapidConfig | undefined): string =>
  pwa.push && vapid !== undefined
    ? `<meta name="${PUSH_KEY_META}" content="${escapeHtml(vapid.publicKey)}">`
    : '';

// The route table `x dev` serves, in mount order: the dashboard, the API, the assets a document
// names, the island and sync-worker scripts, and the app's pages last. Split from `cmd-dev.ts` at its
// 500-line ceiling; `serve.ts` composes the production table from the same builders.

import type { RealtimeConfig } from '@ultimat3/core';
import type { RateLimitStore, Route } from '@ultimat3/http';
import { appLocaleSet } from '@ultimat3/i18n/app-catalogs';
import { installedVapid } from '@ultimat3/pwa';
import { describePages } from '@ultimat3/render';
import type { IsrController } from '@ultimat3/render/server';
import type { ImageTransformDriver } from '@ultimat3/seo';
import type { Storage } from '@ultimat3/storage';
import { apiMountRoutes, apiRoutes, pagePostRoutes } from './api-routes';
import { loadAppConfig } from './app-config-load';
import { mountAppMcp } from './app-mcp';
import { clientErrorsSurface } from './client-errors-routes';
import { clientScriptHeads, clientVitalsSurface } from './client-vitals-route';
import type { DevDashboardInput } from './dev-dashboard';
import { devDashboardRoutes } from './dev-dashboard';
import { devMigrateRoutes } from './dev-db-migrate';
import { failedPageRoutes } from './dev-overlay';
import type { DevRefresh } from './dev-refresh';
import { errorPageStyleBodies } from './error-page-csp';
import type { IslandBundle } from './island-bundle';
import { islandHarnessRoutes } from './island-harness-route';
import { islandRoutes } from './island-routes';
import { loadIslandStates } from './island-states-load';
import type { Finding } from './output';
import { loadNavigation, pageNavigation } from './page-navigation';
import type { PageSpeculation } from './page-speculation';
import { loadSpeculation, otherLocaleSegments, pageSpeculation } from './page-speculation';
import { pageSync } from './page-sync';
import { loadPwaArtifacts } from './pwa-artifacts';
import { adminMountRoutes } from './runtime-admin';
import { assetRoutes } from './runtime-assets';
import { appRoutes } from './runtime-render';
import { servedStorage, storageRoutes } from './runtime-storage';
import { seoRoutes } from './seo-routes';
import { loadSiteSettings, publicOrigin } from './site-config';
import { styleBundle } from './style-bundle';
import { styleRoutes } from './style-routes';
import { serviceWorkerArtifacts } from './sw-artifacts';
import { serviceWorkerRoutes } from './sw-routes';
import type { ThemeBoot } from './theme-boot';
import { loadThemeMode, themeBoot } from './theme-boot';
import { loadThemeBrand } from './theme-brand';
import { type ZoneBoot, zoneBoot } from './zone-boot';

export interface DevRouteTableInput {
  readonly root: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly buildId: string;
  readonly storage: Storage;
  readonly dashboard: DevDashboardInput;
  /** The boot's load findings: a page among them answers its own instead of a 404. */
  readonly loadFindings?: readonly Finding[] | undefined;
  /** A getter: the watcher tick rebuilds the islands, and a captured bundle would serve the first. */
  readonly islands: () => IslandBundle;
  /** `app.config.ts`'s `realtime`, as the boot obeyed it: off, no document names a sync node. */
  readonly realtime: Pick<RealtimeConfig, 'enabled' | 'maxQueued'>;
  /** The web role's limiter store — what a bearer mount counts per-token allowances on. */
  readonly rateLimitStore?: RateLimitStore | undefined;
  /** `apps/<app>/runtime.ts`'s plain `routes`, mounted as the container mounts them. */
  readonly appRoutes?: readonly Route[] | undefined;
  /**
   * The ISR controller the page routes render through — `x dev`'s own, because a reload has to
   * empty it: a stored render outlives the module that produced it.
   */
  readonly isr?: IsrController | undefined;
  /**
   * `apps/<app>/runtime.ts`'s `images` driver, handed to `/media` exactly as the container hands it
   * (`serve-web.ts`): dropped here, dev answered every variant from the builtin pipeline and a
   * CDN-backed transform was first exercised in production.
   */
  readonly images?: ImageTransformDriver | undefined;
  /** What refreshes an open tab after a save: its two routes, and its tag in every page's head. */
  readonly refresh?: DevRefresh | undefined;
}

export interface DevRouteTable {
  readonly routes: readonly Route[];
  /** The theme boot, whose `cspSource` the web role admits. */
  readonly theme: ThemeBoot;
  /** The speculation rules, admitted the same way — `undefined` when no document carries any. */
  readonly speculation: PageSpeculation | undefined;
  /** The zone script (`time.detect`), admitted the same way — `undefined` when the app left it off. */
  readonly zone: ZoneBoot | undefined;
  /**
   * Every inline `<style>` body these routes put in a document: the app's error pages' — what
   * `startRoles({ inlineStyles })` hashes into `style-src`. The brand rides the stylesheet.
   */
  readonly inlineStyles: readonly string[];
  /** Where the app's default MCP endpoint was mounted, or `null`. */
  readonly mcpPath: string | null;
  /** Every mounted MCP endpoint's path, default first — one per population the app serves. */
  readonly mcpPaths: readonly string[];
}

export async function devRouteTable(input: DevRouteTableInput): Promise<DevRouteTable> {
  // Resolved once, before the first route. `undefined` for an app that is not installable: nothing
  // is mounted, and the 0kb baseline is not spent on a `<link>` to a file that does not exist.
  const pwa = await loadPwaArtifacts(input.root);
  const theme = themeBoot(await loadThemeMode(input.root));
  // Read at boot, like the theme mode: a save to the theme module is applied on the next `x dev`.
  // Onto every surface stylesheet, before the first `styleBundle()` below.
  await loadThemeBrand(input.root);
  // `site.origin` and `seo.robots.disallow`: the absolute URLs every document and the sitemap carry.
  const site = await loadSiteSettings(input.root);
  const origin = publicOrigin(input.env, site);
  // The app's own favicon is NOT resolved here: the document resolves it, per render, from the
  // app root below. The route table is built once and the watcher rebuilds only the manifest and
  // the islands, so a head minted at boot would name the icon's bytes as they were and go stale
  // on the first save.
  // The same call `serve.ts` makes, so the two boots cannot serve different sync targets.
  const sync = await pageSync(input.root, input.env, input.buildId, input.realtime);
  // The client router, when a surface opted in (`navigation.client`) — the same call in both boots.
  const declared = await loadNavigation(input.root);
  const navigation = await pageNavigation(input.root, declared, input.buildId);
  // The browser's own prefetch, from the table as it stands at boot: a page added by a later save
  // joins the rules on the next `x dev` — its links are a full load until then, never a wrong one.
  const speculation = pageSpeculation({
    config: await loadSpeculation(input.root),
    client: declared.surfaces,
    localeSegments: otherLocaleSegments(await appLocaleSet(input.root)),
  });
  const inlineStyles = await errorPageStyleBodies(input.root);
  // Built once at boot and NOT rebuilt with the islands on a watcher tick: a service worker that
  // changes under a page it controls is the update path, and one per keystroke exercises it per save.
  const serviceWorker =
    pwa === undefined
      ? undefined
      : serviceWorkerArtifacts({
          pwa,
          buildId: input.buildId,
          routes: describePages(),
          islands: input.islands(),
          styles: styleBundle(),
          scripts: [
            ...sync.precached(input.islands().queuesWrites),
            ...(navigation.script === undefined ? [] : [navigation.script]),
          ],
          navigation: navigation.head,
          // The runtime `startServices` installed when `pwa.push` is on: the worker's push
          // handler and the page's `x-push-key` come from the pair this process signs with.
          vapid: installedVapid(),
        });

  // The app's own MCP endpoint, discovered from `apps/<app>/mcp.ts` and mounted through the SAME
  // call `runRole` makes — `POST /mcp` answered 404 in every process the framework booted until
  // one of them asked. Warned once here when `expose` is true and nothing can be mounted.
  const mcpMount = await mountAppMcp(input.root);
  // `serve-boot.ts`'s answer: the app's declared disks when it has any, read per request.
  const served = servedStorage(input.storage);
  // `clientErrors.enabled` or nothing: off, the route is a 404 and no document names the script.
  const appConfig = await loadAppConfig(input.root);
  const reporting = appConfig?.clientErrors;
  const zone = zoneBoot(appConfig?.time);
  const clientErrors = clientErrorsSurface(reporting, input.buildId);
  // Real-user timings: their own switch (`clientErrors.vitals.enabled`), the same door.
  const vitals = clientVitalsSurface(reporting?.vitals);
  // Asked per document, unlike the theme's own tag: this one names the generation a page came from.
  const themeHead = (): string => theme.head + (input.refresh?.tag() ?? '');
  const page = (route: Route): Route => input.refresh?.page(route) ?? route;
  const routes: readonly Route[] = [
    ...devDashboardRoutes(input.dashboard),
    ...(input.refresh?.routes ?? []),
    // `x db migrate` beside this process: applied here, by the one holder of the embedded database.
    ...devMigrateRoutes({
      root: input.root,
      env: input.env,
      devUrl: () => input.dashboard.status().url,
    }),
    // The same API table the container serves: a read that answers here and 404s in production
    // is exactly the drift one composition exists to prevent.
    ...apiRoutes(),
    ...apiMountRoutes(input.rateLimitStore),
    ...mcpMount.routes,
    ...(input.appRoutes ?? []),
    // The image pipeline's only HTTP surface: the icons the web manifest declares, and the
    // variants every `srcset` promises. Mounted before the app's own routes so a page route can
    // never shadow `/icons` or `/media`.
    ...assetRoutes({
      root: input.root,
      storage: served,
      ...(input.images === undefined ? {} : { images: input.images }),
      ...(pwa === undefined ? {} : { pwa }),
    }),
    ...storageRoutes({ storage: served }),
    ...(clientErrors?.routes ?? []),
    ...(vitals?.routes ?? []),
    // The chunks the documents below name. Mounted before the app's routes for the reason
    // `/icons` and `/media` are: a page route must not be able to shadow an asset URL.
    ...islandRoutes(() => input.islands()),
    // And the stylesheet every one of those documents links. Read through the getter for the
    // reason the islands are: a rebuilt island registers CSS, which mints a new URL, and a table
    // captured at boot would answer 404 for the href the document now carries.
    ...styleRoutes(() => styleBundle()),
    // `robots.txt` and `sitemap.xml`, the same two files the static export writes (`site-seo.ts`).
    ...seoRoutes({ env: input.env, site, root: input.root }),
    // `x shot --island`'s harness, in the `/_x` dev namespace so no app route can shadow it. It
    // lives here rather than in a second server because everything it needs is in THIS process:
    // the built chunks, the app's stylesheet registry, and the one embedded Postgres a checkout
    // may have. The states are read per REQUEST — an author editing a state and re-running the
    // command must not need a restart to see it.
    ...islandHarnessRoutes({
      islands: () => input.islands(),
      states: () => loadIslandStates(input.root),
      devUrl: () => input.dashboard.status().url,
    }),
    ...(serviceWorker === undefined ? [] : serviceWorkerRoutes(serviceWorker)),
    ...sync.routes,
    ...navigation.routes,
    ...pagePostRoutes(),
    // The URLs of the pages that did not load, each answering why. Before the pages that did, so a
    // catch-all sibling (`[page]/page.tsx`) does not answer for them.
    ...failedPageRoutes(input.loadFindings ?? []),
    // The app's generated admin, when it declared one (`defineAdmin`): every screen under its base
    // path, served through the same document builder as the pages below. Nothing for an app with
    // no admin — the registry is asked, the package is not imported.
    ...adminMountRoutes({
      buildId: input.buildId,
      get themeHead() {
        return themeHead();
      },
      ...(origin === undefined ? {} : { origin }),
    }).map(page),
    ...appRoutes({
      buildId: input.buildId,
      // The app root: the document resolves the app's own favicon from it, per render.
      root: input.root,
      ...(input.isr === undefined ? {} : { isr: input.isr }),
      resolveIsland: (file) => input.islands().resolverFor(file),
      realtimeIslands: () => input.islands().realtime,
      queuesWrites: () => input.islands().queuesWrites,
      ...(sync.head === undefined ? {} : { sync: sync.head }),
      persisted: sync.persisted,
      ...(navigation.head === undefined ? {} : { navigation: navigation.head }),
      get themeHead() {
        return themeHead();
      },
      ...(speculation === undefined ? {} : { speculationHead: speculation.head }),
      ...(origin === undefined ? {} : { origin }),
      ...(pwa === undefined
        ? {}
        : { pwaHead: (locale: string) => pwa.headFor(locale) + (serviceWorker?.head ?? '') }),
      ...clientScriptHeads(clientErrors, vitals, zone),
    }).map(page),
  ];

  return {
    routes,
    theme,
    speculation,
    zone,
    inlineStyles,
    mcpPath: mcpMount.path,
    mcpPaths: mcpMount.paths,
  };
}

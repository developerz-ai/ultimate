// `pageNavigation` is the one composition the three document writers (`x dev`, the container, the
// static export) take the client router from; `appRoutes` is where a document names it and where
// each page's route meta tells `@ultimat3/http`'s gate which router requests it may answer. What
// is pinned, failures first: a page that did not opt into prefetch never RUNS for one (its `load`
// counts zero), a `navigation: 'document'` page never runs for a soft visit, a page rendered for
// another principal is refused before `load`, a misplaced `navigation` key refuses the boot — and
// a surface that did not opt in pays nothing.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-dir or recursive-delete API.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
// why: Bun exposes no temp-directory path of its own.
import { tmpdir } from 'node:os';
// why: Bun exposes no path API — nothing native joins a path.
import { join } from 'node:path';
// why: Bun has no file-URL-to-path API; the router's entry is located beside this file.
import { fileURLToPath } from 'node:url';
import { clientScopeOf } from '@ultimat3/auth';
import { CLIENT_NAVIGATION_SCOPE_HEADER, isUltimateError, userActor } from '@ultimat3/core';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import type { ModalReserve, RouteNavigationDeclaration } from '@ultimat3/render';
import {
  clearRoutes,
  defineRoute,
  NAVIGATION_META,
  NAVIGATION_MODALS_META,
  NAVIGATION_PRESENTATION_META,
  parseModalRoutes,
  registerRoute,
  routeEntries,
} from '@ultimat3/render';
import { measureDocumentJs } from './budgets-measure';
import type { NavigationDocumentHead } from './page-navigation';
import {
  assertRouteNavigation,
  loadNavigation,
  modalReservesOf,
  modalRoutesOf,
  navigationHeadFor,
  pageNavigation,
  routeNavigationOf,
} from './page-navigation';
import { appRoutes } from './runtime-render';
import { buildNavigationScript, navigationRoutes } from './worker-bundle';

const BUILD_ID = 'build-under-test';
const OUTSIDE = tmpdir();
const HEAD: NavigationDocumentHead = {
  surfaces: new Set(['app']),
  scriptUrl: '/_x/navigation/n.js',
  buildId: BUILD_ID,
  app: 'web',
};

afterEach(() => {
  clearRoutes();
});

/** Every `load` a page ran, by path — the one count a gate is judged by. */
const loads: string[] = [];

function page(
  file: string,
  options: {
    navigation?: RouteNavigationDeclaration;
    modalReserve?: ModalReserve;
    gated?: boolean;
    render?: 'ssr' | 'stream';
  } = {},
): void {
  registerRoute({
    file,
    config: defineRoute({
      render: options.render ?? 'ssr',
      offline: 'network-only',
      hydrate: 'never',
      budget: { js: '0kb' },
      load: ({ url }) => {
        loads.push(new URL(url).pathname);
        return { url };
      },
      meta: () => ({ title: file, description: 'navigation under test' }),
      ...(options.navigation === undefined ? {} : { navigation: options.navigation }),
      ...(options.modalReserve === undefined ? {} : { modalReserve: options.modalReserve }),
      ...(options.gated ? { policy: { permission: 'casos.read' } } : {}),
    }),
  });
}

const ALICE = userActor({ id: 'alice@example.com', permissions: ['casos.read'] });

const serverFor = (
  actor: ReturnType<typeof userActor> | null = null,
  navigation: NavigationDocumentHead = HEAD,
) =>
  httpServer({
    routes: appRoutes({ buildId: BUILD_ID, navigation }),
    role: 'web',
    config: defineHttpConfig({ dev: true, buildId: BUILD_ID, rateLimit: { scope: 'process' } }),
    hooks: { authenticate: () => actor, authorize: () => ({ allowed: true }) },
  });

const router = (purpose: 'soft' | 'prefetch', extra: Record<string, string> = {}) => ({
  'x-ultimate-navigation': purpose,
  'x-ultimate-surface': 'web:app',
  accept: 'text/html',
  ...extra,
});

describe('unit · the gate over real pages — what a router request may run', () => {
  test('a prefetch of a page that did not opt in: 204, and its load never ran', async () => {
    page('apps/web/app/casos/page.tsx');
    loads.length = 0;
    const answer = await serverFor().fetch(
      new Request('http://dev.test/casos', { headers: router('prefetch') }),
    );
    expect(answer.status).toBe(204);
    expect(loads).toEqual([]);
  });

  test("navigation: 'document' — a soft visit runs nothing and names itself for the real load", async () => {
    page('apps/web/app/r/[token]/page.tsx', { navigation: 'document' });
    loads.length = 0;
    const answer = await serverFor().fetch(
      new Request('http://dev.test/r/abc', { headers: router('soft') }),
    );
    expect(answer.status).toBe(204);
    expect(answer.headers.get('x-ultimate-location')).toBe('/r/abc');
    expect(loads).toEqual([]);
  });

  test("navigation: 'modal' — never prefetched; a soft visit is the WHOLE page, once, as a full load is", async () => {
    page('apps/web/app/runs/new/page.tsx', { navigation: 'modal' });
    loads.length = 0;
    const server = serverFor();
    const guess = await server.fetch(
      new Request('http://dev.test/runs/new', { headers: router('prefetch') }),
    );
    expect(guess.status).toBe(204);
    expect(loads).toEqual([]);
    const soft = await server.fetch(
      new Request('http://dev.test/runs/new', { headers: router('soft') }),
    );
    const full = await server.fetch(new Request('http://dev.test/runs/new'));
    expect(loads).toEqual(['/runs/new', '/runs/new']);
    // One document for both: the router takes its `<main>`, so no header varies the answer and no
    // cache holds two shapes of one URL.
    expect(soft.status).toBe(200);
    expect(soft.headers.get('cache-control')).toBe(full.headers.get('cache-control'));
    expect(soft.headers.get('vary')).toBe(full.headers.get('vary'));
    const meta = `<meta name="${NAVIGATION_PRESENTATION_META}" content="modal">`;
    expect(await soft.text()).toContain(meta);
    expect(await full.text()).toContain(meta);
  });

  test("a page of another app on the same origin is not this router's to swap", async () => {
    page('apps/web/app/casos/page.tsx');
    loads.length = 0;
    const answer = await serverFor().fetch(
      new Request('http://dev.test/casos', {
        headers: router('soft', { 'x-ultimate-surface': 'admin:app' }),
      }),
    );
    expect(answer.status).toBe(204);
    expect(loads).toEqual([]);
  });

  test('a page rendered for another principal is refused before its load runs', async () => {
    page('apps/web/app/casos/page.tsx', { gated: true });
    loads.length = 0;
    // The router's document was rendered for nobody (no scope header); this page is alice's.
    const answer = await serverFor(ALICE).fetch(
      new Request('http://dev.test/casos', { headers: router('soft') }),
    );
    expect(answer.status).toBe(204);
    expect(answer.headers.get('x-ultimate-location')).toBe('/casos');
    expect(loads).toEqual([]);
  });

  // Red team: the router holds a page alice was rendered in org A, and she is now acting in org B.
  // Swapping B's page into A's document would keep A's store, rows and queued writes in memory.
  test('a page for the same person in another org is refused before its load runs', async () => {
    page('apps/web/app/casos/page.tsx', { gated: true });
    loads.length = 0;
    const alice = { id: 'alice@example.com', permissions: ['casos.read'] };
    const inOrgA = userActor({ ...alice, orgId: 'org-a' });
    const inOrgB = userActor({ ...alice, orgId: 'org-b' });
    // The router echoes the scope org A's real document carried, not one this test computes.
    const document = await (
      await serverFor(inOrgA).fetch(new Request('http://dev.test/casos'))
    ).text();
    const scope = /<meta name="ultimate-scope" content="([^"]+)">/.exec(document)?.[1];
    expect(scope).toBe(clientScopeOf(inOrgA));
    loads.length = 0;
    const fromOrgA = router('soft', { [CLIENT_NAVIGATION_SCOPE_HEADER]: String(scope) });

    const across = await serverFor(inOrgB).fetch(
      new Request('http://dev.test/casos', { headers: fromOrgA }),
    );
    expect(across.status).toBe(204);
    expect(across.headers.get('x-ultimate-location')).toBe('/casos');
    expect(loads).toEqual([]);

    const same = await serverFor(inOrgA).fetch(
      new Request('http://dev.test/casos', { headers: fromOrgA }),
    );
    expect(same.status).toBe(200);
    expect(loads).toEqual(['/casos']);
  });

  test("navigation: { modal: true, prefetch: 'intent' } — a prefetch runs it, and it is still a modal", async () => {
    page('apps/web/app/runs/[id]/peek/page.tsx', {
      navigation: { modal: true, prefetch: 'intent' },
    });
    loads.length = 0;
    const guess = await serverFor().fetch(
      new Request('http://dev.test/runs/7/peek', { headers: router('prefetch') }),
    );
    expect(guess.status).toBe(200);
    expect(loads).toEqual(['/runs/7/peek']);
    expect(await guess.text()).toContain(
      `<meta name="${NAVIGATION_PRESENTATION_META}" content="modal">`,
    );
  });

  test('passes: a soft visit, same principal; an opted-in prefetch', async () => {
    page('apps/web/app/casos/page.tsx');
    page('apps/web/app/plazos/page.tsx', { navigation: 'prefetch' });
    loads.length = 0;
    const server = serverFor();
    expect(
      (await server.fetch(new Request('http://dev.test/casos', { headers: router('soft') })))
        .status,
    ).toBe(200);
    expect(
      (await server.fetch(new Request('http://dev.test/plazos', { headers: router('prefetch') })))
        .status,
    ).toBe(200);
    expect(loads).toEqual(['/casos', '/plazos']);
  });
});

describe('unit · pageNavigation', () => {
  test('no surface opted in: nothing built, served or named — even where nothing resolves', async () => {
    expect(await pageNavigation(OUTSIDE, { app: 'web', surfaces: [] }, BUILD_ID)).toEqual({
      routes: [],
      script: undefined,
      head: undefined,
    });
  });

  test('opted in with no router to build is refused, never a silent full-page app', async () => {
    try {
      await pageNavigation(OUTSIDE, { app: 'web', surfaces: ['app'] }, BUILD_ID);
    } catch (error) {
      if (!isUltimateError(error)) return expect.unreachable('a coded refusal');
      expect(error.code).toBe('X_BUILD_FAILED');
      expect(error.cause).toContain('@ultimat3/render/navigation');
      return;
    }
    expect.unreachable('pageNavigation built a router from nothing');
  });

  test('a page declaring navigation on a surface with none refuses the boot, by file', () => {
    page('apps/web/site/precios/page.tsx', { navigation: 'prefetch' });
    try {
      assertRouteNavigation(['app'], routeEntries());
    } catch (error) {
      if (!isUltimateError(error)) return expect.unreachable('a coded refusal');
      expect(error.code).toBe('X_ROUTE_NAVIGATION_INVALID');
      expect(error.cause).toContain('apps/web/site/precios/page.tsx');
      return;
    }
    expect.unreachable('a navigation key nothing can honour was accepted');
  });

  // 'document' asks for what a surface with no router already does: a real load. A shared page
  // module declaring it is honoured on every surface, opted in or not.
  test("navigation: 'document' on a surface with no client navigation boots, and names no router", () => {
    page('apps/web/site/baja/page.tsx', { navigation: 'document' });
    expect(() => assertRouteNavigation(['app'], routeEntries())).not.toThrow();
    expect(() => assertRouteNavigation([], routeEntries())).not.toThrow();
    const [entry] = routeEntries();
    if (entry === undefined) return expect.unreachable('the page registered');
    expect(routeNavigationOf(entry, HEAD)).toBeUndefined();
  });

  test('a document names its router as <app>:<surface>; another surface gets no head', () => {
    expect(navigationHeadFor(HEAD, 'site')).toBeUndefined();
    expect(navigationHeadFor(undefined, 'app')).toBeUndefined();
    expect(navigationHeadFor(HEAD, 'app')).toEqual({
      surface: 'web:app',
      buildId: BUILD_ID,
      scriptUrl: '/_x/navigation/n.js',
    });
  });
});

describe('unit · the modal routes a document names', () => {
  test('every page of the surface names its modal routes and the frame’s words, in its locale', async () => {
    page('apps/web/app/runs/page.tsx');
    page('apps/web/app/runs/[id]/peek/page.tsx', { navigation: 'modal' });
    page('apps/web/app/runs/new/peek/page.tsx');
    const head = { ...HEAD, modalRoutes: modalRoutesOf(['app'], routeEntries()) };
    const html = await (
      await serverFor(null, head).fetch(new Request('http://dev.test/runs'))
    ).text();
    const content = new RegExp(`<meta name="${NAVIGATION_MODALS_META}" content="([^"]*)">`).exec(
      html,
    )?.[1];
    const said = parseModalRoutes(content?.replaceAll('&quot;', '"') ?? null);
    expect(said?.routes).toEqual(['!/runs/new/peek', '/runs/:id/peek']);
    expect(said?.close).toBe('Close');
    expect(said?.loading).toBe('Loading…');
  });

  test('a modal that reserved a height names it in the meta, keyed by its pattern', async () => {
    page('apps/web/app/runs/page.tsx');
    page('apps/web/app/runs/new/page.tsx', { navigation: 'modal', modalReserve: '30rem' });
    page('apps/web/app/runs/[id]/peek/page.tsx', { navigation: 'modal' });
    page('apps/web/site/preview/page.tsx', { navigation: 'modal', modalReserve: '20rem' });
    const surfaces = ['app', 'site'] as const;
    const reserves = modalReservesOf(surfaces, routeEntries());
    expect(reserves.get('app')).toEqual({ '/runs/new': '30rem' });
    expect(reserves.get('site')).toEqual({ '/preview': '20rem' });
    const { head } = await pageNavigation(
      `${process.cwd()}/packages/cli`,
      { app: 'web', surfaces },
      BUILD_ID,
    );
    if (head === undefined) return expect.unreachable('navigation head');
    const html = await (
      await serverFor(null, head).fetch(new Request('http://dev.test/runs'))
    ).text();
    const content = new RegExp(`<meta name="${NAVIGATION_MODALS_META}" content="([^"]*)">`).exec(
      html,
    )?.[1];
    const said = parseModalRoutes(content?.replaceAll('&quot;', '"') ?? null);
    expect(said?.reserve).toEqual({ '/runs/new': '30rem' });
  });

  test('no modal reserved a height: the meta carries no reserve key, its bytes unchanged', async () => {
    page('apps/web/app/runs/page.tsx');
    page('apps/web/app/runs/[id]/peek/page.tsx', { navigation: 'modal' });
    const head = {
      ...HEAD,
      modalRoutes: modalRoutesOf(['app'], routeEntries()),
      modalReserves: modalReservesOf(['app'], routeEntries()),
    };
    const html = await (
      await serverFor(null, head).fetch(new Request('http://dev.test/runs'))
    ).text();
    expect(html).toContain(NAVIGATION_MODALS_META);
    expect(html).not.toContain('reserve');
  });

  test('a surface with no modal route names none — its documents do not grow', async () => {
    page('apps/web/app/runs/page.tsx');
    page('apps/web/site/peek/page.tsx');
    const head = { ...HEAD, modalRoutes: modalRoutesOf(['app'], routeEntries()) };
    expect(head.modalRoutes.get('app')).toEqual([]);
    const html = await (
      await serverFor(null, head).fetch(new Request('http://dev.test/runs'))
    ).text();
    expect(html).not.toContain(NAVIGATION_MODALS_META);
  });

  test('a page of another surface still shadows a modal pattern it outranks', () => {
    page('apps/web/app/runs/[id]/page.tsx', { navigation: 'modal' });
    page('apps/web/site/runs/pricing/page.tsx');
    expect(modalRoutesOf(['app'], routeEntries()).get('app')).toEqual([
      '!/runs/pricing',
      '/runs/:id',
    ]);
  });

  test('the gate meta: prefetch for a prefetched modal, never for a plain one', () => {
    page('apps/web/app/a/page.tsx', { navigation: 'modal' });
    page('apps/web/app/b/page.tsx', { navigation: { modal: true, prefetch: 'intent' } });
    const [a, b] = routeEntries();
    if (a === undefined || b === undefined) return expect.unreachable('two routes');
    expect(routeNavigationOf(a, HEAD)?.prefetch).toBe(false);
    expect(routeNavigationOf(b, HEAD)?.prefetch).toBe(true);
  });
});

describe('unit · loadNavigation', () => {
  // A surface no router serves is core's refusal now, through the one loader, where it used to be
  // filtered out here and the app booted without the router it asked for on `api`.
  test('no config file is no opt-in; declared surfaces are read back, with the app name', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ultimate-nav-'));
    try {
      expect(await loadNavigation(root)).toEqual({ app: 'app', surfaces: [] });
      await writeFile(
        join(root, 'app.config.ts'),
        "export const config = { name: 'acme', navigation: { client: ['app'] } };\n",
      );
      expect(await loadNavigation(root)).toEqual({ app: 'acme', surfaces: ['app'] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a surface no router serves is refused, not filtered out', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ultimate-nav-api-'));
    try {
      await writeFile(
        join(root, 'app.config.ts'),
        "export const config = { name: 'acme', navigation: { client: ['app', 'api'] } };\n",
      );
      const error: unknown = await loadNavigation(root).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(isUltimateError(error) ? error.code : 'not coded').toBe('X_CONFIG_INVALID');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('unit · the router route and the document that names it', () => {
  const entry = fileURLToPath(new URL('../../render/src/navigation-entry.ts', import.meta.url));

  test('served immutable at its content address; any other name is a 404 naming the fix', async () => {
    const script = await buildNavigationScript(OUTSIDE, { entry });
    if (script === undefined) return expect.unreachable('the router did not build');
    const server = httpServer({
      routes: navigationRoutes(() => script),
      role: 'web',
      config: defineHttpConfig({ dev: true, buildId: BUILD_ID, rateLimit: { scope: 'process' } }),
    });
    const served = await server.fetch(new Request(`http://dev.test${script.url}`));
    expect(served.status).toBe(200);
    expect(served.headers.get('cache-control')).toContain('immutable');
    expect(await served.text()).toBe(script.code);
    const stale = await server.fetch(new Request('http://dev.test/_x/navigation/0000.js'));
    expect(stale.status).toBe(404);
  });

  test("a navigation: 'document' page names no router — and so is charged none of its bytes", async () => {
    page('apps/web/app/casos/page.tsx');
    page('apps/web/app/r/[token]/page.tsx', { navigation: 'document' });
    const server = serverFor();
    const soft = await (await server.fetch(new Request('http://dev.test/casos'))).text();
    const doc = await (await server.fetch(new Request('http://dev.test/r/abc'))).text();

    expect(soft).toContain('/_x/navigation/n.js');
    expect(doc).not.toContain('/_x/navigation/');
    expect(doc).not.toContain(NAVIGATION_META);
    // Weighed the way the budgets step weighs a document: against the router's file on disk.
    const out = await mkdtemp(join(tmpdir(), 'ultimate-nav-budget-'));
    try {
      await mkdir(join(out, '_x', 'navigation'), { recursive: true });
      await writeFile(join(out, '_x', 'navigation', 'n.js'), 'x'.repeat(18_000));
      expect((await measureDocumentJs(soft, out)).jsBytes).toBe(18_000);
      expect((await measureDocumentJs(doc, out)).jsBytes).toBe(0);
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });

  test('only an opted-in surface names the router, the surface and the build', async () => {
    page('apps/web/app/casos/page.tsx');
    page('apps/web/site/precios/page.tsx');
    const server = serverFor();
    const app = await (await server.fetch(new Request('http://dev.test/casos'))).text();
    const site = await (await server.fetch(new Request('http://dev.test/precios'))).text();

    expect(app).toContain(`<meta name="${NAVIGATION_META}" content="web:app">`);
    expect(app).toContain(`<meta name="x-ultimate-build" content="${BUILD_ID}">`);
    expect(app).toContain('<script src="/_x/navigation/n.js" defer></script>');
    expect(site).not.toContain(NAVIGATION_META);
    expect(site).not.toContain('/_x/navigation/');
    // Only a `navigation: 'modal'` route says it is presented over another page.
    expect(app).not.toContain(NAVIGATION_PRESENTATION_META);
  });
});

// The check issue #390's fourth requirement names, and the reason the worker could not ship
// before one existed: **"a real browser check that the emitted worker installs, activates and
// serves the fallback offline. Until it exists, do not ship the worker."**
//
//   bun test packages/cli/e2e
//
// A bad `sw.js` is sticky in a way no other artifact is. A manifest a browser dislikes is ignored;
// a worker that installs and caches wrong keeps serving wrong bytes until the user clears site
// data. So this drives the REAL emitted file in a REAL Chrome: registers it, waits for it to take
// control, takes the network away with `Network.emulateNetworkConditions`, and asserts what the
// page renders — which is the only place the answer exists.
//
// It skips with no browser and REFUSES to skip under `E2E_BROWSER_REQUIRED=1`, which `ci.yml`
// sets. `cdp-browser.e2e.test.ts` carries the reason.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no turn from a file URL to a path.
import { fileURLToPath } from 'node:url';
import { clientNavigationTags, renderHead } from '@ultimat3/render';
import { findChrome } from '@ultimat3/scraping/cdp';
// The browser is `@ultimat3/testing`'s since 22.0.0; this file stays in cli because what it drives
// is cli's own emitted service worker, and `testing` may not import cli.
import type { E2eBrowser, PageLike } from '@ultimat3/testing';
import {
  DEFAULT_E2E_TIMEOUT_MS,
  DEFAULT_SERVICE_WORKER_TIMEOUT_MS,
  E2E_BROWSER_OPEN_MS,
  e2ePage,
  openE2eBrowser,
  openE2eBrowserIfAvailable,
} from '@ultimat3/testing';
import { islandBundle } from '../src/island-bundle';
import type { PwaArtifacts } from '../src/pwa-artifacts';
import { REVALIDATE_CACHE_CONTROL } from '../src/revalidated-response';
import { styleBundleOf } from '../src/style-bundle';
import {
  SERVICE_WORKER_PATH,
  SW_REGISTER_PATH,
  serviceWorkerArtifacts,
  serviceWorkerHead,
} from '../src/sw-artifacts';
import { buildNavigationScript } from '../src/worker-bundle';
import { routeDescriptor } from './route-descriptor-fixture';

const BUILD_ID = 'sw-e2e-build';

const router = await buildNavigationScript(process.cwd(), {
  entry: fileURLToPath(new URL('../../render/src/navigation-entry.ts', import.meta.url)),
});
if (router === undefined) expect.unreachable('the client router did not build');

/** Exactly what `loadPwaArtifacts` answers for an installable app, minus the manifest bytes. */
const pwa: PwaArtifacts = {
  body: '{}',
  head: '',
  locales: { routed: ['en'], fallback: 'en' },
  manifests: [],
  headFor: () => '',
  offline: {
    fallback: '/offline',
    image: null,
    font: null,
    neverCache: [],
    personalPages: 'never',
  },
  backgroundSync: false,
  push: false,
};

// Three routes, one per behaviour the worker has to get right: a precached document, the offline
// fallback itself, and a runtime page with nothing cached — which is the one that must fall back.
const artifacts = serviceWorkerArtifacts({
  pwa,
  buildId: BUILD_ID,
  routes: [
    routeDescriptor({ path: '/', surface: 'site', mode: 'static', offline: 'precache' }),
    routeDescriptor({ path: '/offline', surface: 'site', mode: 'static', offline: 'precache' }),
    routeDescriptor({ path: '/feed', surface: 'app', mode: 'ssr', offline: 'runtime' }),
    // A route path is the DECODED directory name and `url.pathname` is percent-encoded; a catch-all
    // owns its bare prefix; a precache entry another build answered is not this build's copy.
    routeDescriptor({ path: '/precios-españa', surface: 'site', mode: 'ssr', offline: 'runtime' }),
    routeDescriptor({ path: '/docs/*path', surface: 'site', mode: 'ssr', offline: 'runtime' }),
    // Never cached, and the client router runs on it.
    routeDescriptor({ path: '/live', surface: 'app', mode: 'ssr', offline: 'network-only' }),
    routeDescriptor({ path: '/stale', surface: 'site', mode: 'static', offline: 'precache' }),
  ],
  islands: islandBundle([]),
  styles: styleBundleOf([]),
});
if (artifacts === undefined) expect.unreachable('an installable app with a fallback got no worker');

const MARKER = {
  home: 'home-document',
  offline: 'offline-document',
  feed: 'feed-document',
  encoded: 'encoded-document',
  docs: 'docs-document',
  live: 'live-document',
  held: 'held-document',
} as const;

/** Every document names itself, so an assertion can say WHICH one the browser resolved. */
const documentFor = (marker: string): string =>
  `<!doctype html><html lang="en"><head><title>${marker}</title>` +
  `${serviceWorkerHead(pwa)}</head>` +
  `<body><h1>${marker}</h1></body></html>`;

/** The head of a page the client router runs on, as `runtime-render.ts` writes it. */
const ROUTED = `${renderHead(
  clientNavigationTags({ surface: 'web:app', buildId: BUILD_ID, scriptUrl: router.url }),
)}</head>`;

const html = (body: string): Response =>
  new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });

/**
 * `/held`: its registration script is not answered before the module after the tag has run, so a
 * module that waits for the script never does.
 */
const held = { ran: Promise.withResolvers<void>(), on: false };
const heldDocument = documentFor(MARKER.held).replace(
  '</head>',
  `<script type="module">document.title = 'ran'; fetch('/module-ran')</script></head>`,
);

const server = Bun.serve({
  port: 0,
  async fetch(request, own): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/held') {
      held.on = true;
      return html(heldDocument);
    }
    if (path === '/module-ran') {
      held.ran.resolve();
      return new Response(null, { status: 204 });
    }
    if (path === SW_REGISTER_PATH && held.on) {
      // Else it is cut after ten seconds, and a page that did wait goes on as if it had not.
      own.timeout(request, 0);
      await held.ran.promise;
    }
    if (path === SERVICE_WORKER_PATH) {
      return new Response(artifacts.source, {
        headers: {
          'content-type': 'text/javascript; charset=utf-8',
          'service-worker-allowed': '/',
          // As `serviceWorkerRoutes` serves it: this fixture must not differ from the real route on
          // the one header that decides whether a worker can be replaced.
          'cache-control': REVALIDATE_CACHE_CONTROL,
        },
      });
    }
    if (path === SW_REGISTER_PATH) {
      return new Response(artifacts.register, {
        // `no-cache`: the real route revalidates it on each page, and that is the wait.
        headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' },
      });
    }
    if (path === '/offline') return html(documentFor(MARKER.offline));
    if (path === '/feed') return html(documentFor(MARKER.feed));
    if (path === '/precios-espa%C3%B1a') return html(documentFor(MARKER.encoded));
    if (path === router.url) {
      return new Response(router.code, { headers: { 'content-type': 'text/javascript' } });
    }
    if (path === '/live') return html(documentFor(MARKER.live).replace('</head>', ROUTED));
    if (path === '/docs') return html(documentFor(MARKER.docs));
    if (path === '/stale') {
      const stale = html(documentFor('stale-document'));
      stale.headers.set('x-ultimate-build', 'another-build');
      return stale;
    }
    if (path === '/') return html(documentFor(MARKER.home));
    return new Response('not found', { status: 404 });
  },
});
// `localhost`, never `127.0.0.1`: a service worker needs a secure context, and `localhost` is the
// one insecure origin every browser treats as one.
const baseUrl = `http://localhost:${String(server.port)}`;

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
console.log(
  chrome === undefined
    ? `sw e2e browser: none found${required ? ' — and one was required' : ' — skipping'}`
    : `sw e2e browser: ${chrome}`,
);

/** The open's whole designed budget, then the hook's `goto` and its wait for the worker. */
const HOOK_TIMEOUT_MS =
  E2E_BROWSER_OPEN_MS + DEFAULT_E2E_TIMEOUT_MS + DEFAULT_SERVICE_WORKER_TIMEOUT_MS;
const TEST_TIMEOUT_MS = 45_000;

let browser: E2eBrowser | undefined;
let page: PageLike;

/** The `<h1>` the browser actually resolved — the one fact this whole file exists to read. */
const heading = (): Promise<unknown> =>
  page.evaluate(() => document.querySelector('h1')?.textContent);

describe.skipIf(chrome === undefined && !required)(
  'the emitted service worker, in a browser',
  () => {
    beforeAll(async () => {
      browser = required ? await openE2eBrowser() : await openE2eBrowserIfAvailable();
      if (browser === undefined) expect.unreachable('a browser was found and then would not open');
      page = e2ePage({ page: browser.page, baseUrl });

      await page.goto('/');
      // Bounded IN THE PAGE, for `waitForServiceWorker`'s reason: one retry mechanism, and an
      // unbounded wait is a test that hangs instead of failing. `controllerchange` as well as
      // `ready`, because a worker that has activated is not yet the page's controller — an offline
      // assertion made in that window tests nothing.
      await page.waitForServiceWorker();
    }, HOOK_TIMEOUT_MS);

    // Awaited until Chrome has EXITED (bounded): the next suite in this process launches its own.
    afterAll(async () => {
      await browser?.close();
    }, E2E_BROWSER_OPEN_MS);

    test(
      'it installs, activates and takes control of the page',
      async () => {
        expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
        // The precache ran: the worker `addAll`s its manifest at install, so the cache exists and
        // holds the fallback before any navigation has needed it.
        expect(
          await page.evaluate(() =>
            caches
              .open('x-precache-sw-e2e-build')
              .then((cache) => cache.match('/offline'))
              .then((hit) => hit !== undefined),
          ),
        ).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'a module on the page does not wait for the registration script',
      async () => {
        try {
          await page.goto('/held');
          expect(await page.evaluate(() => document.title)).toBe('ran');
        } finally {
          held.on = false; // no later page waits for it
          held.ran.resolve();
        }
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "an entry another build answered is left out of this build's precache",
      async () => {
        expect(
          await page.evaluate(() =>
            caches
              .open('x-precache-sw-e2e-build')
              .then((cache) => cache.match('/stale'))
              .then((hit) => hit === undefined),
          ),
        ).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    test.each([
      ['/precios-españa', MARKER.encoded],
      ['/docs', MARKER.docs],
    ])(
      'a page at %s visited online renders offline, from the cache',
      async (path, marker) => {
        await page.goto(path);
        expect(await heading()).toBe(marker);
        await browser?.page.offline?.(true);
        try {
          await page.goto(path);
          expect(await heading()).toBe(marker);
        } finally {
          await browser?.page.offline?.(false);
        }
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'a precached document renders offline, from the cache',
      async () => {
        await browser?.page.offline?.(true);
        try {
          await page.goto('/');
          expect(await heading()).toBe(MARKER.home);
        } finally {
          await browser?.page.offline?.(false);
        }
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'a runtime route with nothing cached falls back to the offline document',
      async () => {
        // Online first, and deliberately NOT visiting /feed: `networkFirst` would cache it, and a test
        // that asserts a fallback against a page the cache can answer proves nothing.
        await page.goto('/');
        await browser?.page.offline?.(true);
        try {
          await page.goto('/feed');

          // The fallback, not `/feed` — this single assertion is the whole of requirement 4.
          expect(await heading()).toBe(MARKER.offline);
        } finally {
          await browser?.page.offline?.(false);
        }
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "offline, the client router's visit gets the offline document, its refresh does not",
      async () => {
        await page.goto('/');
        const asked = async (also: Record<string, string> = {}): Promise<unknown> =>
          browser?.page.evaluate(
            `fetch('/feed', { headers: ${JSON.stringify({ 'x-ultimate-navigation': 'soft', ...also })} }).then(async (r) => r.status + ' ' + /<h1>(.*)<\\/h1>/.exec(await r.text())?.[1])`,
          );
        await browser?.page.offline?.(true);
        try {
          expect(await asked()).toBe(`200 ${MARKER.offline}`);
          expect(await asked({ 'x-ultimate-refresh': '1' })).toBe('503 undefined');
        } finally {
          await browser?.page.offline?.(false);
        }
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'offline, a refresh by the router itself keeps the page, and a visit by it does not',
      async () => {
        await page.goto('/live');
        const read = (expression: string) => browser?.page.evaluate(expression);
        await read('document.querySelector("h1").dataset.typed = "half a word"');
        const kept = 'document.querySelector("h1").dataset.typed';
        await browser?.page.offline?.(true);
        try {
          expect(await read('window.__xNavigation.refresh()')).toBe('failed');
          expect([await heading(), await read(kept)]).toEqual([MARKER.live, 'half a word']);
          await read('void window.__xNavigation.navigate(location.origin + "/live?again")');
          await browser?.page.waitFor?.(
            `document.querySelector("h1")?.textContent === "${MARKER.offline}"`,
            'the offline page',
          );
        } finally {
          await browser?.page.offline?.(false);
        }
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'offline, a refresh behind a worker that knows no refresh header keeps the page as well',
      async () => {
        await page.goto('/live');
        const read = (expression: string) => browser?.page.evaluate(expression);
        // What the worker of 33.3 sees: a `soft` like any other, answered with the offline page.
        await read(`(() => {
          const send = window.fetch.bind(window);
          window.fetch = (url, init) => {
            const { 'x-ultimate-refresh': _, ...headers } = init?.headers ?? {};
            return send(url, { ...init, headers }).then((r) => ((window.answered = r.status), r));
          };
        })()`);
        await browser?.page.offline?.(true);
        try {
          expect(await read('window.__xNavigation.refresh()')).toBe('failed');
          expect([await read('window.answered'), await heading()]).toEqual([200, MARKER.live]);
        } finally {
          await browser?.page.offline?.(false);
        }
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'back online, the network answers again rather than the cache',
      async () => {
        await page.goto('/feed');

        expect(await heading()).toBe(MARKER.feed);
      },
      TEST_TIMEOUT_MS,
    );
  },
);

afterAll(() => {
  server.stop(true);
});

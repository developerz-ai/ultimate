// `offline: 'network-only'` in a real Chrome: without a connection the page is the offline document,
// though the browser's own HTTP cache holds it. An `isr` page allows that cache a late answer
// (`stale-while-revalidate`), which the worker's fetch was given.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { findChrome } from '@ultimat3/scraping/cdp';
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
import { styleBundleOf } from '../src/style-bundle';
import { SERVICE_WORKER_PATH, SW_REGISTER_PATH, serviceWorkerArtifacts } from '../src/sw-artifacts';
import { routeDescriptor } from './route-descriptor-fixture';

const artifacts = serviceWorkerArtifacts({
  pwa: {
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
  },
  buildId: 'sw-network-only-build',
  routes: [
    routeDescriptor({ path: '/', surface: 'site', mode: 'static', offline: 'precache' }),
    routeDescriptor({ path: '/offline', surface: 'site', mode: 'static', offline: 'precache' }),
    routeDescriptor({ path: '/prices', surface: 'site', mode: 'isr', offline: 'network-only' }),
    routeDescriptor({ path: '/rates', surface: 'site', mode: 'isr', offline: 'network-only' }),
  ],
  islands: islandBundle([]),
  styles: styleBundleOf([]),
});
if (artifacts === undefined) expect.unreachable('an installable app with a fallback got no worker');

/** What `@ultimat3/render` sends with a page of each mode. */
const CACHE_CONTROL: Readonly<Record<string, string>> = {
  '/': 'public, max-age=0, must-revalidate',
  '/offline': 'public, max-age=0, must-revalidate',
  '/prices': 'public, max-age=0, s-maxage=60, stale-while-revalidate=86400',
  // The route's own `cache: { mode: 'public', maxAgeSeconds: 600 }`.
  '/rates': 'public, max-age=600',
};

/** Every page the server was asked for, in order. */
const asked: string[] = [];

const answerTo = (request: Request): Response => {
  const path = new URL(request.url).pathname;
  const script = path === SERVICE_WORKER_PATH ? artifacts.source : artifacts.register;
  if (path === SERVICE_WORKER_PATH || path === SW_REGISTER_PATH) {
    return new Response(script, { headers: { 'content-type': 'text/javascript' } });
  }
  const cache = CACHE_CONTROL[path];
  if (cache === undefined) return new Response('not found', { status: 404 });
  asked.push(path);
  return new Response(
    `<!doctype html><html lang="en"><head><title>${path}</title>` +
      `<script src="${SW_REGISTER_PATH}" defer></script></head><body><h1>${path}</h1></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': cache } },
  );
};

const listen = () => Bun.serve({ port: 0, fetch: answerTo });

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';

describe.skipIf(chrome === undefined && !required)('a network-only page, visited before', () => {
  let server: ReturnType<typeof listen> | undefined;
  let browser: E2eBrowser | undefined;
  let page: PageLike;

  beforeAll(
    async () => {
      browser = required ? await openE2eBrowser() : await openE2eBrowserIfAvailable();
      if (browser === undefined) expect.unreachable('a browser was found and then would not open');
      server = listen();
      page = e2ePage({ page: browser.page, baseUrl: `http://localhost:${String(server.port)}` });
      await page.goto('/');
      await page.waitForServiceWorker();
    },
    E2E_BROWSER_OPEN_MS + DEFAULT_E2E_TIMEOUT_MS + DEFAULT_SERVICE_WORKER_TIMEOUT_MS,
  );

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      server?.stop(true);
    }
  }, E2E_BROWSER_OPEN_MS);

  const heading = (): Promise<unknown> =>
    page.evaluate(() => document.querySelector('h1')?.textContent);
  /** Fails where the driver cannot, for a page that is online shows most of this too. */
  const offline = async (on: boolean): Promise<void> => {
    if (browser?.page.offline === undefined) return expect.unreachable('no way to go offline');
    await browser.page.offline(on);
  };

  test('is the offline document without a connection, whatever the browser itself has kept', async () => {
    await page.goto('/prices');
    expect(await heading()).toBe('/prices');
    await offline(true);
    try {
      await page.goto('/prices');
      expect(await heading()).toBe('/offline');
    } finally {
      await offline(false);
    }
    await page.goto('/prices');
    expect(await heading()).toBe('/prices');
  }, 45_000);

  // A navigation has its preload sent before the worker is asked: one more request of the worker's own
  // would render every such page twice.
  test('is asked of the server at each visit, and once', async () => {
    await page.goto('/');
    asked.length = 0;
    for (const path of ['/prices', '/', '/prices']) await page.goto(path);
    expect(asked.filter((path) => path === '/prices')).toHaveLength(2);
  }, 45_000);

  test('is the browser’s to answer for as long as the route’s own maxAgeSeconds says, offline too', async () => {
    asked.length = 0;
    for (const path of ['/rates', '/', '/rates']) await page.goto(path);
    expect(await heading()).toBe('/rates');
    expect(asked.filter((path) => path === '/rates')).toHaveLength(1);
    await page.goto('/');
    await offline(true);
    try {
      await page.goto('/rates');
      expect(await heading()).toBe('/rates');
    } finally {
      await offline(false);
    }
  }, 45_000);
});

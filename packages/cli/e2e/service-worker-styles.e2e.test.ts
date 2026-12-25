// A page opened before opens offline WITH its style, in a real Chrome. The precache holds the
// stylesheets of precached pages alone, so the sheet of any other surface is the worker's to keep:
// when a page asks for it, and for the page that installed the worker, which asked before there was
// one. `service-worker.e2e.test.ts` is the worker's life; this is the one thing the eye sees.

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

const styles = styleBundleOf([
  { surface: 'site', css: 'h1{color:rgb(1, 2, 3)}' },
  { surface: 'app', css: 'h1{color:rgb(4, 5, 6)}' },
]);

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
  buildId: 'sw-styles-build',
  routes: [
    routeDescriptor({ path: '/offline', surface: 'site', mode: 'static', offline: 'precache' }),
    routeDescriptor({ path: '/first', surface: 'app', mode: 'ssr', offline: 'runtime' }),
    routeDescriptor({ path: '/later', surface: 'app', mode: 'ssr', offline: 'runtime' }),
  ],
  islands: islandBundle([]),
  styles,
});
if (artifacts === undefined) expect.unreachable('an installable app with a fallback got no worker');

const documentOn = (surface: 'site' | 'app', title: string): Response =>
  new Response(
    `<!doctype html><html lang="en"><head><title>${title}</title>` +
      `<link rel="stylesheet" href="${styles.hrefFor(surface) ?? ''}">` +
      `<script src="${SW_REGISTER_PATH}" defer></script></head><body><h1>${title}</h1></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8' } },
  );

const asset = (body: string, type: string, cache = 'no-store'): Response =>
  new Response(body, { headers: { 'content-type': type, 'cache-control': cache } });

const server = Bun.serve({
  port: 0,
  fetch(request: Request): Response {
    const path = new URL(request.url).pathname;
    if (path === SERVICE_WORKER_PATH) return asset(artifacts.source, 'text/javascript');
    if (path === SW_REGISTER_PATH) return asset(artifacts.register, 'text/javascript');
    if (path === '/offline') return documentOn('site', 'offline');
    if (path === '/first' || path === '/later') return documentOn('app', path.slice(1));
    const sheet = styles.chunkAt(path);
    // Asked again each time, where a build answers `immutable`: the browser's own cache would hide a
    // sheet the worker did not keep, until the day the browser drops it.
    return sheet === undefined
      ? new Response('not found', { status: 404 })
      : asset(sheet.css, 'text/css', 'public, max-age=0, must-revalidate');
  },
});

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';

const HOOK_TIMEOUT_MS =
  E2E_BROWSER_OPEN_MS + DEFAULT_E2E_TIMEOUT_MS + DEFAULT_SERVICE_WORKER_TIMEOUT_MS;

let browser: E2eBrowser | undefined;
let page: PageLike;

/** What is on the screen: which document, and the colour only its own stylesheet gives. */
const shown = (): Promise<unknown> =>
  page.evaluate(() => {
    const heading = document.querySelector('h1');
    return heading === null ? null : [heading.textContent, getComputedStyle(heading).color];
  });

const offline = async (path: string): Promise<unknown> => {
  await browser?.page.offline?.(true);
  try {
    await page.goto(path);
    return await shown();
  } finally {
    await browser?.page.offline?.(false);
  }
};

describe.skipIf(chrome === undefined && !required)('a stylesheet the precache left out', () => {
  beforeAll(async () => {
    browser = required ? await openE2eBrowser() : await openE2eBrowserIfAvailable();
    if (browser === undefined) expect.unreachable('a browser was found and then would not open');
    page = e2ePage({ page: browser.page, baseUrl: `http://localhost:${String(server.port)}` });
    await page.goto('/first');
    await page.waitForServiceWorker();
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
    server.stop(true);
  }, E2E_BROWSER_OPEN_MS);

  // In this order: `/first` has been opened once, before the worker, and nothing else has.
  test('is there for the page that installed the worker', async () => {
    const sheet = styles.hrefFor('app') ?? '';
    expect(artifacts.precache.entries.map((entry) => entry.url)).not.toContain(sheet);
    // The worker fetches it after it has activated, for as long as nobody waits: a network cut in
    // between is a page kept without it. A worker that never does so runs out of turns here.
    const kept = (): Promise<unknown> =>
      page.evaluate(() =>
        caches.match(document.querySelector('link')?.href ?? '').then((hit) => hit !== undefined),
      );
    for (let turn = 0; turn < 100 && (await kept()) !== true; turn += 1) {
      // real-clock: the worker runs in Chrome's process, and tells no page that it has finished
      await Bun.sleep(50);
    }
    expect(await kept()).toBe(true);
    expect(await offline('/first')).toEqual(['first', 'rgb(4, 5, 6)']);
  }, 45_000);

  test('is there for a page opened since, and the offline document has its own', async () => {
    expect(await offline('/later')).toEqual(['offline', 'rgb(1, 2, 3)']);
    await page.goto('/later');
    expect(await offline('/later')).toEqual(['later', 'rgb(4, 5, 6)']);
  }, 45_000);
});

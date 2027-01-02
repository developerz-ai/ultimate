// A browser's own look for a new worker, against the real route and the whole pipeline: while the
// build is the same it is a 304 and no update, and the next build arrives coded and is installed. A
// 304 that a browser took for a failure would leave every visitor on the worker they have.
//
//   bun test packages/cli/e2e/service-worker-update-check.e2e.test.ts

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { userActor } from '@ultimat3/core';
import { defineHttpConfig, httpPipeline, httpRouter } from '@ultimat3/http';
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
import type { PwaArtifacts } from '../src/pwa-artifacts';
import { styleBundleOf } from '../src/style-bundle';
import {
  SERVICE_WORKER_PATH,
  serviceWorkerArtifacts,
  serviceWorkerHead,
} from '../src/sw-artifacts';
import { serviceWorkerRoutes } from '../src/sw-routes';
import { routeDescriptor } from './route-descriptor-fixture';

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

/** One deployed build: its worker, answered as the container answers it, to somebody signed in. */
const deployed = (buildId: string) => {
  const artifacts = serviceWorkerArtifacts({
    pwa,
    buildId,
    routes: [
      routeDescriptor({ path: '/', surface: 'site', mode: 'static', offline: 'precache' }),
      routeDescriptor({ path: '/offline', surface: 'site', mode: 'static', offline: 'precache' }),
    ],
    islands: islandBundle([]),
    styles: styleBundleOf([]),
  });
  if (artifacts === undefined) expect.unreachable('an app with a fallback got no worker');
  return httpPipeline({
    table: httpRouter([...serviceWorkerRoutes(artifacts)]),
    config: defineHttpConfig({ rateLimit: { scope: 'process' }, dev: false }),
    hooks: {
      authenticate: () => userActor({ id: 'ada', roles: [], scopes: [], permissions: [] }),
    },
  });
};

interface Look {
  readonly asked: string | null;
  readonly status: number;
  readonly coding: string | null;
  /** Whether the visitor's session came with it: what is somebody's own is never coded. */
  readonly isSignedIn: boolean;
}

let build = deployed('build-1');
/** Every fetch of the worker's script that reached the server, in order. */
const looks: Look[] = [];

const server = Bun.serve({
  port: 0,
  async fetch(request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/' || pathname === '/offline') {
      return new Response(
        `<!doctype html><html lang="en"><head><title>x</title>${serviceWorkerHead(pwa)}</head><body></body></html>`,
        {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'set-cookie': 'session=ada; Path=/; HttpOnly; SameSite=Lax',
          },
        },
      );
    }
    const response = await build.handle(request, { role: 'web' });
    if (pathname === SERVICE_WORKER_PATH) {
      looks.push({
        asked: request.headers.get('if-none-match'),
        status: response.status,
        coding: response.headers.get('content-encoding'),
        isSignedIn: request.headers.get('cookie')?.includes('session=ada') === true,
      });
    }
    return response;
  },
});

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const HOOK_TIMEOUT_MS =
  E2E_BROWSER_OPEN_MS + DEFAULT_E2E_TIMEOUT_MS + DEFAULT_SERVICE_WORKER_TIMEOUT_MS;

let browser: E2eBrowser | undefined;
let page: PageLike;

/** What the register script does when a hidden tab comes back, and whether that found a new worker. */
const look = (): Promise<unknown> =>
  page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    await registration?.update();
    // Set by the time `update()` answers; the event that says so comes after it.
    return (registration?.installing ?? registration?.waiting ?? null) !== null;
  });

/** A look as above, answered once another worker than the one before is in control, and active. */
const takesOver = (): Promise<unknown> =>
  page.evaluate(async () => {
    const workers = navigator.serviceWorker;
    if (workers.controller === null) return false;
    const taken = new Promise((resolve) => {
      workers.addEventListener('controllerchange', resolve, { once: true });
    });
    const registration = await workers.getRegistration();
    await registration?.update();
    await taken;
    const now = workers.controller;
    if (now !== null && now.state !== 'activated') {
      await new Promise((resolve) => now.addEventListener('statechange', resolve, { once: true }));
    }
    return now?.state === 'activated';
  });

afterAll(() => server.stop(true));

describe.skipIf(chrome === undefined && !required)('a look for a new worker, in a browser', () => {
  beforeAll(async () => {
    browser = required ? await openE2eBrowser() : await openE2eBrowserIfAvailable();
    if (browser === undefined) expect.unreachable('a browser was found and then would not open');
    page = e2ePage({ page: browser.page, baseUrl: `http://localhost:${String(server.port)}` });
    await page.goto('/');
    await page.waitForServiceWorker();
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
  }, E2E_BROWSER_OPEN_MS);

  test('the same build is a 304 and no update; the next one is coded, and installed', async () => {
    const [first] = looks;
    expect(first).toMatchObject({ asked: null, status: 200 });
    expect(first?.coding).not.toBeNull();

    looks.length = 0;
    expect(await look()).toBe(false);
    expect(looks).toHaveLength(1);
    expect(looks[0]?.status).toBe(304);
    expect(looks[0]?.asked).not.toBeNull();
    expect(looks[0]?.isSignedIn).toBe(true);

    build = deployed('build-2');
    looks.length = 0;
    expect(await takesOver()).toBe(true);
    expect(looks).toHaveLength(1);
    expect(looks[0]?.status).toBe(200);
    expect(looks[0]?.coding).not.toBeNull();
    expect(looks[0]?.isSignedIn).toBe(true);
  }, 45_000);
});

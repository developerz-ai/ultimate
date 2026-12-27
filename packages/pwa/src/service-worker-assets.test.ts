// Runtime-cached assets and the per-locale offline document, through the emitted worker.

import { describe, expect, test } from 'bun:test';
import { generateServiceWorker } from './service-worker';
import {
  config,
  StubCache,
  SW_ORIGIN,
  SwRequest,
  swHarness,
} from './service-worker-harness-fixture';
import type { PwaRoute } from './strategies';

const ROUTES: readonly PwaRoute[] = [
  { path: '/', surface: 'site', mode: 'static', offline: 'precache' },
  { path: '/offline', surface: 'site', mode: 'static', offline: 'precache' },
  { path: '/en/offline', surface: 'site', mode: 'static', offline: 'precache' },
  { path: '/casos', surface: 'app', mode: 'ssr', offline: 'runtime' },
  // The caller spells every route once per routed locale (`@ultimat3/cli`'s `sw-artifacts.ts`).
  { path: '/en/casos', surface: 'app', mode: 'ssr', offline: 'runtime' },
];

/** As a module script and its imports ask: with an `Origin`, which the worker's own fetch has not. */
const imported = (path: string): SwRequest =>
  new SwRequest(path, { headers: { origin: SW_ORIGIN } });

/**
 * Every island chunk was precached, so a first anonymous visit to the home page downloaded the
 * admin, KYC and payment islands too (~1 MB on one adopter). A chunk the precache does not name
 * is cached the first time a page asks for it — content-addressed, so cache-first is exact.
 */
describe('a runtime asset prefix', () => {
  const withIslands = { ...config, runtimeAssets: ['/islands/'] };

  test('is its own rule, ahead of every page, and costs nothing at install', async () => {
    const output = generateServiceWorker(ROUTES, withIslands, 'build-1');
    expect(output.rules[0]).toEqual({
      pattern: '^/islands/',
      strategy: 'cache-first',
      cache: 'runtime',
      asset: true,
    });
    const sw = swHarness();
    sw.load(output.source);
    await sw.install();
    expect(sw.fetched.filter((url) => url.includes('/islands/'))).toEqual([]);
  });

  test('a chunk is fetched once, then answered from the runtime cache — offline too', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(ROUTES, withIslands, 'build-1').source);
    await sw.request('/islands/kyc-form-46f06d5d.js');
    expect(await (await sw.request('/islands/kyc-form-46f06d5d.js')).text()).toBe(
      'bytes for /islands/kyc-form-46f06d5d.js',
    );
    sw.goOffline();
    expect(await (await sw.request('/islands/kyc-form-46f06d5d.js')).text()).toBe(
      'bytes for /islands/kyc-form-46f06d5d.js',
    );
    expect(sw.fetched.filter((url) => url.endsWith('kyc-form-46f06d5d.js'))).toHaveLength(1);
  });

  // What the CLI leaves out of the precache: the stylesheet of a surface no precached page is on.
  test('a page opened before opens offline WITH the stylesheet the precache left out', async () => {
    const sw = swHarness();
    const runtimeAssets = ['/islands/', '/styles/'];
    sw.load(generateServiceWorker(ROUTES, { ...config, runtimeAssets }, 'build-1').source);
    await sw.install();
    await sw.activate();
    expect(sw.fetched.filter((url) => url.includes('/styles/'))).toEqual([]);
    await sw.respondNavigate('/casos');
    await sw.request('/styles/app-4e5f6071.css');

    sw.goOffline();
    expect(await (await sw.respondNavigate('/casos')).text()).toBe('bytes for /casos');
    expect(await (await sw.request('/styles/app-4e5f6071.css')).text()).toBe(
      'bytes for /styles/app-4e5f6071.css',
    );
  });

  // A server with a CORS policy answers `vary: origin`, and a module asks with one.
  test('a chunk the worker kept itself answers the module import that asks for it offline', async () => {
    const chunk = '/islands/chunk-05c2e8f6.js';
    const sw = swHarness();
    sw.load(generateServiceWorker(ROUTES, withIslands, 'build-1').source);
    sw.answerWith((request) =>
      new URL(request.url).pathname === '/casos'
        ? new Response(`<link rel="modulepreload" href="${chunk}">`)
        : new Response('the chunk', { headers: { vary: 'origin, accept-encoding' } }),
    );
    await sw.install();
    sw.openWindows(`${SW_ORIGIN}/casos`);
    await sw.activate();
    // The warm-up leaves after activation: its copy of the chunk has to have landed.
    const landed = (): boolean =>
      [...sw.caches.values()].some((cache) => cache.entries.has(SW_ORIGIN + chunk));
    for (let turn = 0; turn < 50 && !landed(); turn += 1) await Bun.sleep(0);
    expect(landed()).toBe(true);

    sw.goOffline();
    expect(await (await sw.request(imported(chunk))).text()).toBe('the chunk');
  });

  test('is fetched as the browser asked — no build-id header on a script request', async () => {
    // A classic script is a `no-cors` request, whose headers a worker may not extend: stamping one
    // throws a TypeError, and the chunk would fail to load at all.
    const sw = swHarness();
    sw.load(generateServiceWorker(ROUTES, withIslands, 'build-1').source);
    await sw.request('/islands/a-1.js');
    expect(sw.stamps).toEqual([null]);
  });

  test('refuses a relative prefix, which would never match a pathname', () => {
    expect(() =>
      generateServiceWorker(ROUTES, { ...config, runtimeAssets: ['islands/'] }, 'build-1'),
    ).toThrow('X_SW_SCOPE_INVALID');
  });
});

/**
 * An English navigation that finds no network got the default locale's offline document — a
 * Spanish page on `/en/…`. The worker picks the offline document spelled in the URL's locale, when
 * that one is precached.
 */
describe('the offline document per locale', () => {
  const localized = { ...config, localePrefixes: ['en'] };

  test('a prefixed navigation gets the prefixed offline document', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(ROUTES, localized, 'build-1').source);
    await sw.install();
    sw.goOffline();
    const en = await sw.respondNavigate('/en/casos');
    expect(await en.text()).toBe('bytes for /en/offline');
    const es = await sw.respondNavigate('/casos');
    expect(await es.text()).toBe('bytes for /offline');
  });

  test('and the default one when the prefixed document was never precached', async () => {
    const sw = swHarness();
    const routes = ROUTES.filter((route) => route.path !== '/en/offline');
    sw.load(generateServiceWorker(routes, localized, 'build-1').source);
    await sw.install();
    sw.goOffline();
    expect(await (await sw.respondNavigate('/en/casos')).text()).toBe('bytes for /offline');
  });
});

/**
 * A stylesheet sat in `x-precache-<build>` and the offline document still rendered unstyled: no
 * rule matched `/styles/<hash>.css`, so the request went to the network, and the precache was a
 * copy nothing read. A precached asset is answered from the precache: from it first when its
 * revision is its URL (content-addressed), from the network first otherwise.
 */
describe('a precached asset', () => {
  const assets = [
    { url: '/styles/site-3f2a9c1b.css', revision: '/styles/site-3f2a9c1b.css', bytes: 1 },
    { url: '/islands/feed-46f06d5d.js', revision: '/islands/feed-46f06d5d.js', bytes: 1 },
    { url: '/offline.png', revision: 'build-1', bytes: 1 },
  ];
  const withAssets = { ...config, runtimeAssets: ['/islands/'], assets };

  test('is answered from the precache offline: the offline document is styled', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(ROUTES, withAssets, 'build-1').source);
    await sw.install();
    await sw.activate();
    sw.goOffline();
    expect(await (await sw.request('/styles/site-3f2a9c1b.css')).text()).toBe(
      'bytes for /styles/site-3f2a9c1b.css',
    );
    expect(await (await sw.request('/offline.png')).text()).toBe('bytes for /offline.png');
  });

  test('answers a module import, whose Origin the install never sent', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(ROUTES, withAssets, 'build-1').source);
    sw.answerWith(() => new Response('bytes', { headers: { vary: 'origin' } }));
    await sw.install();
    await sw.activate();
    sw.goOffline();
    expect(await (await sw.request(imported('/islands/feed-46f06d5d.js'))).text()).toBe('bytes');
    expect(await (await sw.request(imported('/offline.png'))).text()).toBe('bytes');
  });

  // A font and a `crossorigin` image ask with an Origin as well, and neither has to be hashed.
  test('one whose URL does not name its content answers offline as its Vary says', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(ROUTES, withAssets, 'build-1').source);
    sw.answerWith(() => new Response('bytes', { headers: { vary: 'Origin, Accept-Language' } }));
    await sw.install();
    await sw.activate();
    sw.goOffline();
    const asked = (path: string, headers: Record<string, string>): Promise<string> =>
      sw.request(new SwRequest(path, { headers })).then(
        (answer) => answer.text(),
        () => 'no answer',
      );
    const french = { 'accept-language': 'fr' };
    expect(await asked('/offline.png', { origin: SW_ORIGIN })).toBe('bytes');
    expect(await asked('/offline.png', french)).toBe('no answer');
    expect(await asked('/offline.png', { ...french, origin: SW_ORIGIN })).toBe('no answer');
    // The address of this one is its content, in whatever language it is asked for.
    expect(await asked('/islands/feed-46f06d5d.js', french)).toBe('bytes');
  });

  test('content-addressed, it is never downloaded twice — not even an island chunk', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(ROUTES, withAssets, 'build-1').source);
    await sw.install();
    await sw.activate();
    await sw.request('/styles/site-3f2a9c1b.css');
    await sw.request('/islands/feed-46f06d5d.js');
    const fetchedOnce = (path: string) => sw.fetched.filter((url) => url.includes(path));
    expect(fetchedOnce('/styles/site-3f2a9c1b.css')).toHaveLength(1);
    expect(fetchedOnce('/islands/feed-46f06d5d.js')).toHaveLength(1);
  });

  test('content-addressed, the next build takes it from this one and downloads the rest', async () => {
    const css = '/styles/site-3f2a9c1b.css';
    const sw = swHarness();
    const answeredBy = (build: string): void =>
      sw.answerWith((request) => new Response(`${new URL(request.url).pathname} of ${build}`));
    // Somebody else's cache, older than ours, holds other bytes at the same url.
    const theirs = new StubCache(async () => new Response());
    sw.caches.set('their-own', theirs);
    await theirs.put(new SwRequest(css), new Response('not of any build'));
    sw.load(generateServiceWorker(ROUTES, withAssets, 'build-1').source);
    answeredBy('build-1');
    await sw.install();
    await sw.activate();
    const before = sw.fetched.length;
    const next = [
      { url: css, revision: css, bytes: 1 },
      { url: '/islands/feed-99aa0011.js', revision: '/islands/feed-99aa0011.js', bytes: 1 },
      { url: '/offline.png', revision: 'build-2', bytes: 1 },
    ];
    sw.load(generateServiceWorker(ROUTES, { ...withAssets, assets: next }, 'build-2').source);
    answeredBy('build-2');
    await sw.install();
    const asked = sw.fetched.slice(before).join(' ');
    expect(asked).not.toContain(css);
    expect(asked).toContain('/islands/feed-99aa0011.js');
    await sw.activate();
    expect([...sw.caches.keys()]).not.toContain('x-precache-build-1');
    sw.goOffline();
    const offline = async (path: string): Promise<string> => (await sw.request(path)).text();
    expect(await offline(css)).toBe(`${css} of build-1`);
    // Its url stays while its bytes change: a copy would be the old ones.
    expect(await offline('/offline.png')).toBe('/offline.png of build-2');
  });

  test('not content-addressed, it goes to the network first while there is one', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(ROUTES, withAssets, 'build-1').source);
    await sw.install();
    sw.answerWith((request) =>
      new URL(request.url).pathname === '/offline.png' ? new Response('fresh') : undefined,
    );
    expect(await (await sw.request('/offline.png')).text()).toBe('fresh');
  });

  test('a stylesheet the precache does not name is left to the browser', async () => {
    const sw = swHarness();
    sw.load(generateServiceWorker(ROUTES, withAssets, 'build-1').source);
    const factory = sw.respond('/styles/other-00000000.css');
    await expect(factory).rejects.toThrow('no handler answered');
  });
});

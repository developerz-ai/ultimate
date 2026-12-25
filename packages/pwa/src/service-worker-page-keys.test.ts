// Where the emitted worker keeps a page: under its path. A static page is one document whatever
// follows the `?`, so the copy on the device answers a campaign link offline, and a hundred click ids
// are not a hundred copies of it.

import { describe, expect, test } from 'bun:test';
import { PAGES_CACHE_MAX } from './pages-cache-source';
import type { ServiceWorkerConfig } from './service-worker';
import { generateServiceWorker } from './service-worker';
import { config, redirectedResponse, SW_ORIGIN, swHarness } from './service-worker-harness-fixture';
import type { PwaRoute } from './strategies';

const ROUTES: readonly PwaRoute[] = [
  { path: '/', surface: 'site', mode: 'static', offline: 'precache' },
  { path: '/pricing', surface: 'site', mode: 'static', offline: 'precache' },
  // A locale's home is spelled with its slash, and is stored so at install.
  { path: '/en/', surface: 'site', mode: 'static', offline: 'precache' },
  { path: '/about', surface: 'site', mode: 'static', offline: 'runtime' },
  { path: '/blog', surface: 'site', mode: 'isr', offline: 'precache' },
  { path: '/news', surface: 'site', mode: 'isr', offline: 'runtime' },
];

async function worker(over: Partial<ServiceWorkerConfig> = {}) {
  const sw = swHarness();
  // Every answer names the address it was asked for, query and all.
  sw.answerWith((request) => {
    const url = new URL(request.url);
    url.searchParams.delete('v');
    return new Response(`page ${url.pathname}${url.search}`);
  });
  sw.load(generateServiceWorker(ROUTES, { ...config, ...over }, 'build-1').source);
  await sw.install();
  await sw.activate();
  const visit = async (path: string): Promise<string> => (await sw.respondNavigate(path)).text();
  const kept = (cache: string): readonly string[] =>
    [...(sw.caches.get(`x-${cache}-build-1`)?.entries.keys() ?? [])].map((url) =>
      url.slice(SW_ORIGIN.length),
    );
  return { sw, visit, kept };
}

describe('a static page offline', () => {
  test.each([
    ['/pricing', 'page /pricing'],
    ['/pricing/', 'page /pricing'],
    ['/pricing?utm_source=mail', 'page /pricing'],
    ['/pricing/?utm_source=mail&utm_medium=x', 'page /pricing'],
    ['/?source=pwa', 'page /'],
    ['/en', 'page /en/'],
    ['/en/', 'page /en/'],
    ['/en/?utm_source=mail', 'page /en/'],
  ])('%s answers the copy the install put there', async (path, body) => {
    const { sw, visit } = await worker();
    sw.goOffline();
    expect(await visit(path)).toBe(body);
  });

  test('a page kept on a visit answers its other addresses too', async () => {
    const { sw, visit } = await worker();
    await visit('/about?ref=home');
    sw.goOffline();
    expect(await visit('/about')).toBe('page /about?ref=home');
    expect(await visit('/about/?ref=footer')).toBe('page /about?ref=home');
  });

  test('a page nobody has still answers the offline document', async () => {
    const { sw, visit } = await worker();
    sw.goOffline();
    expect(await visit('/about?ref=home')).toBe('page /offline');
  });
});

describe('what is kept', () => {
  test('a hundred click ids are one copy, the newest', async () => {
    const { sw, visit, kept } = await worker();
    const before = kept('precache');
    for (let id = 0; id < 100; id += 1) await visit(`/pricing?gclid=${String(id)}`);
    expect([...kept('precache')].sort()).toEqual([...before].sort());
    expect(kept('pages')).toEqual([]);
    sw.goOffline();
    expect(await visit('/pricing')).toBe('page /pricing?gclid=99');
  });

  test('the request still goes out as it was asked', async () => {
    const { sw, visit } = await worker();
    expect(await visit('/pricing?utm_source=mail')).toBe('page /pricing?utm_source=mail');
    expect(sw.fetched.at(-1)).toBe(`${SW_ORIGIN}/pricing?utm_source=mail`);
  });

  test('a page that may read its query is kept per query, and those are counted', async () => {
    const { sw, visit, kept } = await worker();
    const before = kept('precache');
    for (let page = 0; page < PAGES_CACHE_MAX + 20; page += 1) await visit(`/blog?page=${page}`);
    expect(kept('precache')).toEqual(before);
    expect(kept('pages')).toHaveLength(PAGES_CACHE_MAX);
    sw.goOffline();
    const last = `/blog?page=${String(PAGES_CACHE_MAX + 19)}`;
    expect(await visit(last)).toBe(`page ${last}`);
    // Page 1 is not page 2: no other page of the list stands in for one that is not here.
    expect(await visit('/blog?page=900')).toBe('page /offline');
    expect(await visit('/blog/')).toBe('page /blog');
  });

  test('a page kept on a visit keeps its query where it may read it', async () => {
    const { sw, visit } = await worker();
    await visit('/news?page=2');
    sw.goOffline();
    expect(await visit('/news/?page=2')).toBe('page /news?page=2');
    expect(await visit('/news')).toBe('page /offline');
  });

  test('a query that led somewhere else does not replace the page', async () => {
    const { sw, visit } = await worker();
    sw.answerWith((request) =>
      request.url.includes('login') ? redirectedResponse('the sign-in page') : undefined,
    );
    await sw.request('/pricing?next=login');
    sw.goOffline();
    expect(await visit('/pricing')).toBe('page /pricing');
  });

  test('a private answer to a query is kept nowhere', async () => {
    const { sw, visit } = await worker();
    sw.answerWith(
      () => new Response('draft', { headers: { 'cache-control': 'private, no-store' } }),
    );
    for (const path of ['/pricing?preview=1', '/blog?preview=1']) await visit(path);
    sw.goOffline();
    expect(await visit('/pricing?preview=1')).toBe('page /pricing');
    expect(await visit('/blog?preview=1')).toBe('page /offline');
  });
});

test("the same under personalPages: 'last-member'", async () => {
  const { sw, visit, kept } = await worker({
    offline: { ...config.offline, personalPages: 'last-member' },
  });
  for (const id of ['a', 'b', 'c']) await visit(`/about?ref=${id}`);
  expect(kept('pages')).toEqual(['/about']);
  sw.goOffline();
  expect(await visit('/about/')).toBe('page /about?ref=c');
  expect(await visit('/pricing?ref=a')).toBe('page /pricing');
});

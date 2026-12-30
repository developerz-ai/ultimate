// The two legs share ONE jar, the browser's: what the site sets over HTTP is kept there, so a login
// over `http` is a login, a rotated token is the one sent next, and the page reads the same session.
// Through the real driver over the package's fake browser.

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock, structuredLogger } from '@ultimat3/core';
import { fakeCdpBrowser } from './cdp-fake-fixture';
import { localBrowser } from './driver-cdp';
import type { ScrapeCookie } from './target';

const SHOP = 'https://shop.test';
const held = (name: string, value: string): ScrapeCookie => ({
  name,
  value,
  domain: 'shop.test',
  path: '/',
  httpOnly: true,
  secure: false,
});

let undo: () => Promise<void> = () => Promise.resolve();
afterEach(() => undo());

/** One open session: `sent` is each request the site saw, as `path cookie-header`. */
async function openOn(
  routes: Readonly<Record<string, () => Response>>,
  cookies: readonly ScrapeCookie[] = [],
  refuseCookie: (name: string) => unknown = () => undefined,
) {
  const sent: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    sent.push(`${pathname} ${new Headers(init?.headers).get('cookie') ?? ''}`.trim());
    return Promise.resolve(routes[pathname]?.() ?? new Response('{}'));
  }) as typeof globalThis.fetch;
  const browser = fakeCdpBrowser({
    url: SHOP,
    html: '<a id="dead">down</a>',
    cookies,
    refuseCookie,
    // What a link to a host that does not answer leaves a tab on: Chrome's own error page.
    routes: { '#dead': { url: 'chrome-error://chromewebdata/', html: '' } },
    storage: { token: 'on the site' },
  });
  const { setCookie } = browser;
  /** The cookies of each `setCookie` call: one round trip to the browser. */
  const trips: number[] = [];
  browser.setCookie = (...next) => {
    trips.push(next.length);
    return setCookie(...next);
  };
  const session = await localBrowser({
    launcher: { launch: () => Promise.resolve(browser) },
  }).open({
    name: 'orders',
    logger: structuredLogger({ writer: () => undefined }),
    rules: { allowHosts: ['shop.test'] },
    clock: frozenClock(),
    timeoutMs: 5_000,
  });
  undo = async () => {
    globalThis.fetch = real;
    await session.close();
  };
  return { http: session.http, page: session.page, sent, trips, tab: await browser.newPage() };
}

const setting = (...lines: readonly string[]) => {
  const headers = new Headers();
  for (const line of lines) headers.append('set-cookie', line);
  return headers;
};

describe('unit · the HTTP leg keeps the cookies it is sent', () => {
  test('a login answered by a redirect is a login on the page it leads to', async () => {
    const { http, page, sent } = await openOn({
      '/login': () => {
        const headers = setting('sid=abc; Path=/; HttpOnly');
        headers.set('location', '/home');
        return new Response(null, { status: 302, headers });
      },
    });
    await http.request(`${SHOP}/login`, { method: 'POST', body: 'u=1' });
    expect(sent).toEqual(['/login', '/home sid=abc']);
    expect(await page.cookies()).toEqual([held('sid', 'abc')]);
  });

  test('a rotated token is the one the next request sends; a cleared one is not sent', async () => {
    const { http, sent } = await openOn(
      {
        '/api/1': () => new Response('{}', { headers: setting('sid=new; Path=/') }),
        '/api/2': () => new Response('{}', { headers: setting('sid=; Path=/; Max-Age=0') }),
      },
      [held('sid', 'old')],
    );
    for (const n of [1, 2, 3]) await http.request(`${SHOP}/api/${n}`);
    expect(sent).toEqual(['/api/1 sid=old', '/api/2 sid=new', '/api/3']);
  });

  test('a cookie the browser refuses costs that cookie, not the answer or its neighbour', async () => {
    const { http, sent } = await openOn(
      { '/api/1': () => new Response('{}', { headers: setting('__Host-x=1', 'ok=1; Path=/') }) },
      [],
      // What a real Chrome answers `Storage.setCookies` for a `__Host-` cookie that breaks its rule.
      (name) => (name.startsWith('__Host-') ? new TypeError('Invalid cookie fields') : undefined),
    );
    expect((await http.request(`${SHOP}/api/1`)).status).toBe(200);
    await http.request(`${SHOP}/api/2`);
    expect(sent).toEqual(['/api/1', '/api/2 ok=1']);
  });
});

test('unit · the cookies of one answer cross to the browser together, in the order they were set', async () => {
  const { http, sent, trips } = await openOn({
    '/api/1': () =>
      new Response('{}', { headers: setting('a=1; Path=/', 'b=1; Path=/', 'a=2; Path=/') }),
  });
  for (const n of [1, 2]) await http.request(`${SHOP}/api/${n}`);
  expect(trips).toEqual([3]);
  expect(sent).toEqual(['/api/1', '/api/2 b=1; a=2']);
});

test('unit · one nameless cookie on the site does not end the session', async () => {
  const jar = [held('', 'viaheader'), held('sid', 'abc')];
  const { http, page, sent } = await openOn({}, jar);
  expect(await page.cookies()).toEqual(jar);
  expect((await page.session()).cookies).toEqual(jar);
  await http.request(`${SHOP}/api`);
  expect(sent).toEqual(['/api viaheader; sid=abc']);
});

describe('unit · the HTTP leg on a page that never loaded', () => {
  test('a request is sent with the cookies, and the session holds no storage and no origin', async () => {
    const { http, page, sent } = await openOn({}, [held('sid', 'abc')]);
    await page.click('#dead');
    expect(page.url()).toBe('chrome-error://chromewebdata/');
    expect((await http.request(`${SHOP}/api`)).status).toBe(200);
    expect(sent).toEqual(['/api sid=abc']);
    expect(await page.session()).toEqual({
      cookies: [held('sid', 'abc')],
      headers: {},
      storage: {},
      userAgent: 'fake-agent',
      origin: '',
    });
  });

  test('a browser that is gone is still X_SCRAPE_BROWSER_UNREACHABLE, on that page and on a site', async () => {
    for (const dead of [true, false]) {
      const { http, page, sent, tab } = await openOn({}, [held('sid', 'abc')]);
      if (dead) await page.click('#dead');
      tab.evaluate = () => Promise.reject(new Error('Protocol error: Session closed.'));
      for (const ask of [() => http.request(`${SHOP}/api`), () => page.session()]) {
        await expect(ask()).rejects.toMatchObject({ code: 'X_SCRAPE_BROWSER_UNREACHABLE' });
      }
      expect(sent).toEqual([]);
      await undo();
    }
  });
});

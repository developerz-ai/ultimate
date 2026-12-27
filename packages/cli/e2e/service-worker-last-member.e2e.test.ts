// `personalPages: 'last-member'` on a device two members share, in a real Chrome: offline shows the
// page of the member the server ANSWERED last, also when the connection breaks in the middle of
// that answer. A broken body, a cache deleted under a copy and the order of the two are the
// browser's own here; every order of answers is in `packages/pwa/src/service-worker-last-member.test.ts`.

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

const member = (path: string, offline: 'runtime' | 'network-only' = 'runtime') =>
  routeDescriptor({ path, surface: 'app', mode: 'stream', offline, personal: true });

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
      personalPages: 'last-member',
    },
    backgroundSync: false,
    push: false,
  },
  buildId: 'sw-last-member-build',
  routes: [
    routeDescriptor({ path: '/', surface: 'site', mode: 'static', offline: 'precache' }),
    routeDescriptor({ path: '/offline', surface: 'site', mode: 'static', offline: 'precache' }),
    member('/feed'),
    member('/broken'),
    member('/live'),
    member('/pay', 'network-only'),
  ],
  islands: islandBundle([]),
  styles: styleBundleOf([]),
});
if (artifacts === undefined) expect.unreachable('an installable app with a fallback got no worker');

/** Who is signed in on the one device; the sign-in itself is not what is tested. */
let signedIn = 'ana';

const documentOf = (title: string): string =>
  `<!doctype html><html lang="en"><head><title>${title}</title>` +
  `<script src="${SW_REGISTER_PATH}" defer></script></head><body><h1>${title}</h1></body></html>`;

/** One answer, and what becomes of its connection: closed when it is whole, or not. */
interface Answer {
  readonly body: string;
  readonly headers?: readonly string[];
  readonly end?: 'breaks' | 'never';
}

const HTML = 'content-type: text/html; charset=utf-8';

/** A page of whoever is signed in, with the headers `x dev` and `x start` put on one. */
const personal = (name: string, end?: Answer['end']): Answer => ({
  body: documentOf(`${name} of ${signedIn}`),
  headers: [HTML, 'cache-control: private, no-store', `x-ultimate-scope: ${signedIn}`],
  ...(end === undefined ? {} : { end }),
});

const script = (body: string): Answer => ({
  body,
  headers: ['content-type: text/javascript', 'cache-control: no-store'],
});

const answerTo = (path: string): Answer | undefined => {
  if (path === SERVICE_WORKER_PATH) return script(artifacts.source);
  if (path === SW_REGISTER_PATH) return script(artifacts.register);
  if (path === '/') return { body: documentOf('home'), headers: [HTML] };
  if (path === '/offline') return { body: documentOf('offline'), headers: [HTML] };
  if (path === '/feed') return personal('feed');
  if (path === '/broken') return personal('broken', 'breaks');
  if (path === '/live') return personal('live', 'never');
  if (path === '/pay') return personal('pay');
  return undefined;
};

/** HTTP by hand: `Bun.serve` cannot close a connection in the middle of a body it has promised. */
const listen = () =>
  Bun.listen({
    hostname: 'localhost',
    port: 0,
    socket: {
      data(socket, received) {
        const target = received.toString('utf8').split(' ')[1] ?? '/';
        // The path alone: the worker's install asks for each document with its revision behind it.
        const answer = answerTo(new URL(target, 'http://localhost').pathname);
        const body = answer?.body ?? 'not found';
        const promised = Buffer.byteLength(body) + (answer?.end === undefined ? 0 : 1);
        const head = [
          `HTTP/1.1 ${answer === undefined ? '404 Not Found' : '200 OK'}`,
          ...(answer?.headers ?? []),
          `content-length: ${String(promised)}`,
          'connection: close',
        ];
        const sent = `${head.join('\r\n')}\r\n\r\n${body}`;
        if (answer?.end === 'never') socket.write(sent);
        else socket.end(sent);
      },
    },
  });

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';

const HOOK_TIMEOUT_MS =
  E2E_BROWSER_OPEN_MS + DEFAULT_E2E_TIMEOUT_MS + DEFAULT_SERVICE_WORKER_TIMEOUT_MS;

/** Open while the suite runs, and never for one that is skipped. */
let server: ReturnType<typeof listen> | undefined;
let browser: E2eBrowser | undefined;
let page: PageLike;

const heading = (): Promise<unknown> =>
  page.evaluate(() => document.querySelector('h1')?.textContent);

/** Whose pages the device holds, and of which addresses: `ana /feed`. */
const held = async (): Promise<unknown> =>
  browser?.page.evaluate(`(async () => {
    const found = [];
    for (const name of await caches.keys()) {
      if (!name.includes('~')) continue;
      const whose = name.split('~')[1];
      const pages = await (await caches.open(name)).keys();
      for (const kept of pages) found.push(whose + ' ' + new URL(kept.url).pathname);
    }
    return found.join(', ');
  })()`);

/** Waits for it: a copy is made behind the answer. What never comes runs out of turns here. */
const untilHeld = async (wanted: string): Promise<unknown> => {
  for (let turn = 0; turn < 60 && (await held()) !== wanted; turn += 1) {
    // real-clock: the worker runs in Chrome's process, and tells no page that it has finished
    await Bun.sleep(50);
  }
  return held();
};

const offline = async (path: string): Promise<unknown> => {
  await browser?.page.offline?.(true);
  try {
    await page.goto(path);
    return await heading();
  } finally {
    await browser?.page.offline?.(false);
  }
};

describe.skipIf(chrome === undefined && !required)('a device two members share', () => {
  beforeAll(async () => {
    browser = required ? await openE2eBrowser() : await openE2eBrowserIfAvailable();
    if (browser === undefined) expect.unreachable('a browser was found and then would not open');
    server = listen();
    page = e2ePage({ page: browser.page, baseUrl: `http://localhost:${String(server.port)}` });
    await page.goto('/');
    await page.waitForServiceWorker();
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      server?.stop(true);
    }
  }, E2E_BROWSER_OPEN_MS);

  /** A member signs in and opens their feed: what each case starts with, whatever ran before it. */
  const signIn = async (name: string): Promise<void> => {
    signedIn = name;
    await page.goto('/feed');
    expect(await untilHeld(`${name} /feed`)).toBe(`${name} /feed`);
  };

  test('offline shows the member their own page', async () => {
    await signIn('ana');
    expect(await offline('/feed')).toBe('feed of ana');
  }, 45_000);

  test('the next member’s first page breaks off, and the one before is gone all the same', async () => {
    await signIn('ana');
    signedIn = 'ben';
    // Asked for, not gone to: Chrome never reports a document that broke off as loaded.
    const read = `fetch('/broken').then((answer) => answer.text()).catch(() => 'broke off')`;
    expect(await browser?.page.evaluate(read)).toBe('broke off');
    const left = await untilHeld('');
    expect(await offline('/feed')).toBe('offline');
    expect(left).toBe('');
  }, 45_000);

  test('a page that stays open does not keep the member’s next one off the device', async () => {
    await signIn('ana');
    await page.goto('/');
    signedIn = 'ben';
    // Both in one tab, which stays: going to another page would end the first of them.
    const both = `(async () => {
      const live = await fetch('/live');
      window.live = 'open';
      window.reading = live.text().finally(() => { window.live = 'ended'; });
      const feed = await fetch('/feed');
      return [live.status, feed.status, (await feed.text()).includes('feed of ben')];
    })()`;
    expect(await browser?.page.evaluate(both)).toEqual([200, 200, true]);
    expect(await untilHeld('ben /feed')).toBe('ben /feed');
    expect(await browser?.page.evaluate('window.live')).toBe('open');
    expect(await offline('/feed')).toBe('feed of ben');
  }, 45_000);

  test('the next member’s first page is one never stored, and the one before is gone all the same', async () => {
    await signIn('ben');
    signedIn = 'cleo';
    await page.goto('/pay');
    expect(await heading()).toBe('pay of cleo');
    const left = await untilHeld('');
    expect(await offline('/feed')).toBe('offline');
    expect(left).toBe('');
  }, 45_000);
});

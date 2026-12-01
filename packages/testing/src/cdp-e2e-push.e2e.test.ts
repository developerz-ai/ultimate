// A push message to a REAL service worker: `deliverPush(session, { origin, data })` resolves the
// worker the page registered and Chrome runs its `push` listener — which shows a notification and
// tells the page what it read — with no push service and no subscription. A push to an origin
// with no worker is the declared refusal.
//
//   bun test ./packages/testing/src/cdp-e2e-push.e2e.test.ts
//
// Skips with no browser on the machine, and refuses to where `E2E_BROWSER_REQUIRED=1` promised one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from './cdp-browser';
import { E2E_BROWSER_OPEN_MS, openE2eBrowser } from './cdp-browser';
import { deliverPush } from './cdp-e2e-push';
import { sessionPortOf } from './cdp-ports';

const PAGE = `<!doctype html><html lang="en"><head><title>push</title></head><body><main>push
<script>
window.__pushes = [];
navigator.serviceWorker.addEventListener('message', (event) => window.__pushes.push(event.data));
</script></main></body></html>`;

// Claims its page, so the `message` it posts reaches the tab that registered it.
const WORKER = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('push', (event) => {
  const data = event.data ? event.data.text() : null;
  event.waitUntil(
    self.registration
      .showNotification('pushed', { body: data ?? '', tag: 'e2e' })
      .then(() => self.clients.matchAll())
      .then((clients) => clients.forEach((client) => client.postMessage(data))),
  );
});`;

// Started in `beforeAll`, so a machine that skips the suite never opens a port it cannot close.
let server: ReturnType<typeof Bun.serve> | undefined;
// `localhost`: a secure context, so the page may register a worker over plain http.
const origin = (): string => `http://localhost:${String(server?.port)}`;

const noBrowser =
  (await findChrome(process.env)) === undefined && process.env['E2E_BROWSER_REQUIRED'] !== '1';

describe.skipIf(noBrowser)('deliverPush in a real browser', () => {
  let browser: E2eBrowser | undefined;

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request) =>
        new URL(request.url).pathname === '/sw.js'
          ? new Response(WORKER, { headers: { 'content-type': 'text/javascript' } })
          : new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    });
    browser = await openE2eBrowser();
  }, E2E_BROWSER_OPEN_MS);

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      server?.stop(true);
    }
  }, E2E_BROWSER_OPEN_MS);

  const opened = (): E2eBrowser => browser ?? expect.unreachable('no browser');

  test(
    "a push runs the worker's listener, which shows a notification and reads the data unchanged",
    async () => {
      const { session } = opened();
      // A notification needs the origin's permission; a headless profile asks nobody, so grant it.
      await sessionPortOf(session, 'grant').connection.send('Browser.grantPermissions', {
        origin: origin(),
        permissions: ['notifications'],
      });
      const tab = await session.newTab();
      await tab.goto(`${origin()}/`);
      await tab.evaluate(
        `navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => 'ready')`,
      );
      const data = '{"title":"héllo","n":1}';

      await deliverPush(session, { origin: origin(), data });

      await tab.waitFor('window.__pushes.length === 1', 'the worker to report the push', 10_000);
      expect(await tab.evaluate('window.__pushes')).toEqual([data]);
      const shown = await tab.evaluate(
        `navigator.serviceWorker.ready
          .then((registration) => registration.getNotifications())
          .then((notes) => notes.map((note) => [note.title, note.body, note.tag]))`,
      );
      expect(shown).toEqual([['pushed', data, 'e2e']]);
      await tab.close();
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    'a push to an origin with no worker is X_TEST_PUSH_NO_ACTIVE_WORKER',
    async () => {
      const elsewhere = 'http://localhost:1';
      const refused = await deliverPush(opened().session, {
        origin: elsewhere,
        data: 'x',
        timeoutMs: 500,
      }).then(
        () => expect.unreachable('the push was delivered'),
        (error: unknown) => error,
      );
      expect(refused).toMatchObject({ code: 'X_TEST_PUSH_NO_ACTIVE_WORKER' });
      expect(String((refused as { cause: unknown }).cause)).toContain(`"${elsewhere}"`);
    },
    E2E_BROWSER_OPEN_MS,
  );
});

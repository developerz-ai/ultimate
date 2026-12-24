// A push message to a REAL service worker: `deliverPush(session, { origin, data })` resolves the
// worker the page registered and Chrome runs its `push` listener — which shows a notification and
// tells the page what it read — with no push service and no subscription. The notification shows
// only once `grantPermissions` granted it: a headless profile never does. The push answers once the
// listener is done, so ONE read then has the notification: a read any earlier can delete it (#1884).
// A push to an origin with no worker, and one whose listener fails, are declared refusals.
//
//   bun test ./packages/testing/src/cdp-e2e-push.e2e.test.ts
//
// Skips with no browser on the machine, and refuses to where `E2E_BROWSER_REQUIRED=1` promised one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from './cdp-browser';
import { E2E_BROWSER_OPEN_MS, openE2eBrowser } from './cdp-browser';
import { newBrowserContext } from './cdp-e2e-context';
import type { E2eTab } from './cdp-e2e-page';
import { grantPermissions } from './cdp-e2e-permissions';
import { deliverPush } from './cdp-e2e-push';

/** Every notification the page's worker shows, as `[title, body, tag]`. */
const SHOWN = `navigator.serviceWorker.ready
  .then((registration) => registration.getNotifications())
  .then((notes) => notes.map((note) => [note.title, note.body, note.tag]))`;

/** Closes every notification shown, so the next read answers the next push's alone. */
const CLOSE = `navigator.serviceWorker.ready
  .then((registration) => registration.getNotifications())
  .then((notes) => notes.forEach((note) => note.close()))`;

const PAGE = `<!doctype html><html lang="en"><head><title>push</title></head><body><main>push
<script>
window.__pushes = [];
navigator.serviceWorker.addEventListener('message', (event) => window.__pushes.push(event.data));
</script></main></body></html>`;

// Claims its page, so the `message` it posts reaches the tab that registered it. It reports each push
// once its `showNotification` has SETTLED — `[data, 'shown' | 'refused']` — so a page reading the
// list after the report reads what that push did; each notification is tagged with its data, so a
// second push never replaces the first's. Three messages ask for a listener that reports nothing:
// `slow …` shows its notification late, `bare …` hands `showNotification` straight to `waitUntil`,
// `never` does not end.
const WORKER = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('push', (event) => {
  const data = event.data ? event.data.text() : '';
  const show = () => self.registration.showNotification('pushed', { body: data, tag: data });
  if (data === 'never') return event.waitUntil(new Promise(() => {}));
  if (data.startsWith('bare ')) return event.waitUntil(show());
  if (data.startsWith('slow ')) {
    return event.waitUntil(new Promise((done) => setTimeout(done, 300)).then(show));
  }
  event.waitUntil(
    self.registration
      .showNotification('pushed', { body: data, tag: data })
      .then(() => 'shown', () => 'refused')
      .then((outcome) =>
        self.clients
          .matchAll()
          .then((clients) => clients.forEach((client) => client.postMessage([data, outcome]))),
      ),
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

  /** A tab on the origin, its worker registered, activated and controlling it. */
  const registered = async (tab: E2eTab): Promise<E2eTab> => {
    await tab.goto(`${origin()}/`);
    await tab.evaluate(
      `navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => 'ready')`,
    );
    return tab;
  };

  test(
    "a push runs the worker's listener, which shows a notification and reads the data unchanged",
    async () => {
      const { session } = opened();
      // A notification needs the origin's permission; a headless profile asks nobody, so grant it.
      await grantPermissions(session, { origin: origin(), permissions: ['notifications'] });
      const tab = await registered(await session.newTab());
      const data = '{"title":"héllo","n":1}';

      await deliverPush(session, { origin: origin(), data });

      await tab.waitFor('window.__pushes.length === 1', 'the worker to report the push', 10_000);
      expect(await tab.evaluate('window.__pushes')).toEqual([[data, 'shown']]);
      expect(await tab.evaluate(SHOWN)).toEqual([['pushed', data, data]]);
      await tab.close();
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    "a tab of a second context reaches that context's worker",
    async () => {
      // Granted in the default profile first, so this test proves isolation run alone too.
      await grantPermissions(opened().session, {
        origin: origin(),
        permissions: ['notifications'],
      });
      const context = await newBrowserContext(opened().session);
      const tab = await registered(await context.newTab());

      await deliverPush(opened().session, { origin: origin(), data: 'second profile', tab });

      await tab.waitFor('window.__pushes.length === 1', 'the context worker to report', 10_000);
      // The first profile's grant is not this one's: the listener ran, and its notification was
      // refused — settled before the report, so the empty list below is that push's outcome.
      expect(await tab.evaluate('window.__pushes')).toEqual([['second profile', 'refused']]);
      expect(await tab.evaluate(SHOWN)).toEqual([]);

      await grantPermissions(opened().session, {
        origin: origin(),
        permissions: ['notifications'],
        context,
      });
      await deliverPush(opened().session, { origin: origin(), data: 'granted here', tab });
      await tab.waitFor('window.__pushes.length === 2', 'the context worker to report', 10_000);
      expect(await tab.evaluate('window.__pushes[1]')).toEqual(['granted here', 'shown']);
      expect(await tab.evaluate(SHOWN)).toEqual([['pushed', 'granted here', 'granted here']]);
      await context.close();
    },
    E2E_BROWSER_OPEN_MS,
  );

  /** A tab in a profile of its own, so a listener left running is no later test's. */
  const alone = async (granted: boolean): Promise<{ tab: E2eTab; close: () => Promise<void> }> => {
    const { session } = opened();
    const context = await newBrowserContext(session);
    if (granted) {
      await grantPermissions(session, {
        origin: origin(),
        permissions: ['notifications'],
        context,
      });
    }
    return { tab: await registered(await context.newTab()), close: () => context.close() };
  };
  const refusedPush = async (tab: E2eTab, data: string, timeoutMs?: number): Promise<string> => {
    const refused = await deliverPush(opened().session, {
      origin: origin(),
      data,
      tab,
      timeoutMs,
    }).then(
      () => expect.unreachable('the push ended well'),
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({ code: 'X_TEST_PUSH_EVENT_FAILED' });
    return String((refused as { cause: unknown }).cause);
  };

  test(
    'a push answers once its notification is up: the one read after it has it, every time',
    async () => {
      const { tab, close } = await alone(true);
      // One late show is red without the wait on any machine; the rest are the race itself.
      const messages = ['slow x', ...Array.from({ length: 50 }, (_, n) => `bare ${String(n)}`)];
      for (const data of messages) {
        await deliverPush(opened().session, { origin: origin(), data, tab });
        expect([data, await tab.evaluate(SHOWN)]).toEqual([data, [['pushed', data, data]]]);
        await tab.evaluate(CLOSE);
      }
      await close();
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    "a listener whose work is refused is X_TEST_PUSH_EVENT_FAILED, in the worker's words",
    async () => {
      const { tab, close } = await alone(false);
      const cause = await refusedPush(tab, 'bare x');
      expect(cause).toContain(`${origin()}/`);
      expect(cause).toContain('No notification permission has been granted for this origin');
      await close();
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    'a listener that never ends is X_TEST_PUSH_EVENT_FAILED at the deadline',
    async () => {
      const { tab, close } = await alone(true);
      expect(await refusedPush(tab, 'never', 1_500)).toContain('had not ended within 1500ms');
      await close();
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

  test(
    "a second grant for an origin replaces the first one's list: notifications are then refused",
    async () => {
      const { session } = opened();
      await grantPermissions(session, { origin: origin(), permissions: ['notifications'] });
      const tab = await registered(await session.newTab());
      expect(await tab.evaluate('Notification.permission')).toBe('granted');

      await grantPermissions(session, { origin: origin(), permissions: ['geolocation'] });
      expect(await tab.evaluate('Notification.permission')).not.toBe('granted');
      // The second list took effect: it granted what it named, not only revoked the first.
      expect(
        await tab.evaluate(
          "navigator.permissions.query({ name: 'geolocation' }).then((status) => status.state)",
        ),
      ).toBe('granted');
      await deliverPush(session, { origin: origin(), data: 'replaced', tab });
      await tab.waitFor('window.__pushes.length === 1', 'the worker to report the push', 10_000);
      expect(await tab.evaluate('window.__pushes')).toEqual([['replaced', 'refused']]);
      await tab.close();
    },
    E2E_BROWSER_OPEN_MS,
  );

  // Last: it closes the first tab, the one every push with no `tab` has been watching.
  test(
    'once the watched tab is closed, a push is read from and delivered on a tab still open',
    async () => {
      const { page, session } = opened();
      await page.close();
      await grantPermissions(session, { origin: origin(), permissions: ['notifications'] });
      const tab = await registered(await session.newTab());

      await deliverPush(session, { origin: origin(), data: 'after close' });

      await tab.waitFor('window.__pushes.length === 1', 'the worker to report the push', 10_000);
      expect(await tab.evaluate('window.__pushes')).toEqual([['after close', 'shown']]);
    },
    E2E_BROWSER_OPEN_MS,
  );
});

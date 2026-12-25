/**
 * e2e — a real browser against the built output. These are the four things only a browser can
 * tell you: the streaming hole actually fills, the service worker actually installs, the offline
 * fallback actually renders, and a stale build actually offers a reload instead of a white screen.
 */

import { FRAMEWORK_SCRIPTS } from '@ultimat3/cli';
import { e2eBrowser, expect, test } from '@ultimat3/testing';

/** A script the APP ships: the framework's own injected files are not the author's to remove. */
const APP_SCRIPTS = `script[src]${[...FRAMEWORK_SCRIPTS].map((path) => `:not([src="${path}"])`).join('')}`;

const TENANCY = 'Tenancy is a column, not a convention';

/**
 * The feed ROW's title, by its role: the command palette lists every post too, as a button in a
 * closed dialog, and a text locator answers about its FIRST match — that hidden entry.
 */
const tenancyRow = { role: 'link', name: TENANCY } as const;

// Some assertions here retry and some do not, and which is which is the load-bearing fact — each
// retrying one says why on the line above it, so no count is written here to go stale.
//
// `await expect(locator).toBeVisible()` retries to a budget; `expect(await locator.isVisible())
// .toBe(true)` takes one look. They are different assertions, not two spellings of one. A retrying
// one follows an event this test does not await: the queue draining after `network.online()`, and
// every read of the FEED's rows — the server streams the shell and the rows arrive over the socket
// after the island hydrates (measured 2026-09-22: the first flush holds "Acme Editorial" and no
// row). Nothing in the page's own API says either has finished, so a single look there is a race.
//
// The update banner after `deploy.newBuild()` is neither: its event is AWAITED, in the page (below).
//
// The rest follow a `goto`, a `gotoStreamed` or a click whose handler paints synchronously — the
// awaited call IS the wait. A retrying assertion on those would pass even if the element arrived
// seconds late, which is the bug the test exists to catch: it would hide a race rather than prove
// there is not one. So they stay point-in-time, deliberately.

/**
 * The status of every write the page's outbox holds, read from IndexedDB itself — the durable
 * queue `@ultimat3/realtime`'s boot keeps, never a signal the page derives from it. One look.
 * (Both readers are self-contained: `page.evaluate` sends a closure's source, never its scope.)
 */
const outboxNow = (): Promise<string[]> =>
  new Promise((resolve, reject) => {
    const open = indexedDB.open('ultimate-client');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const read = open.result.transaction('outbox').objectStore('outbox').getAll();
      read.onerror = () => reject(read.error);
      read.onsuccess = () => {
        const stored: readonly unknown[] = read.result;
        open.result.close();
        // A queued write is an object; the store's other record is the sequence floor, a number.
        resolve(
          stored
            .filter((value) => typeof value === 'object' && value !== null)
            .map((value) => String(Reflect.get(value as object, 'status'))),
        );
      };
    };
  });

/**
 * The same read, answered only once nothing is left to SEND: `[]` when the server took every
 * write, the `failed` entries when it refused one. An event with no budget of looks — a queue that
 * never drains is this test's timeout, which is the failure it would be.
 */
const outboxDrained = (): Promise<string[]> =>
  new Promise((resolve, reject) => {
    const open = indexedDB.open('ultimate-client');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const look = (): void => {
        const read = open.result.transaction('outbox').objectStore('outbox').getAll();
        read.onerror = () => reject(read.error);
        read.onsuccess = () => {
          const stored: readonly unknown[] = read.result;
          const statuses = stored
            .filter((value) => typeof value === 'object' && value !== null)
            .map((value) => String(Reflect.get(value as object, 'status')));
          if (statuses.some((one) => one === 'pending' || one === 'inflight')) {
            setTimeout(look, 25);
            return;
          }
          open.result.close();
          resolve(statuses);
        };
      };
      look();
    };
  });

test('the landing page ships zero JavaScript', async ({ page, budget }) => {
  await page.goto('/');

  expect(await page.getByRole('heading', { level: 1 }).isVisible()).toBe(true);
  expect(await budget.jsBytes('/')).toBe(0);
  expect(await page.locator(APP_SCRIPTS).count()).toBe(0);
});

test('the feed streams its shell before the rows resolve', async ({ page, signIn, seed }) => {
  const { ada } = await seed('dev').pick({ ada: 'member:ada' });
  await signIn(ada);

  const firstFlush = await page.gotoStreamed('/feed');

  // The header is in the first chunk; the list arrives in a later one.
  expect(firstFlush.html).toContain('Acme Editorial');
  expect(firstFlush.html).not.toContain('Tenancy is a column');
  // Retries: the rows arrive over the socket after hydration, not in any flush.
  await expect(page.getByRole(tenancyRow.role, { name: tenancyRow.name })).toBeVisible();
});

test('a like taken offline is queued, shown, and reconciled on reconnect', async ({
  page,
  signIn,
  seed,
  network,
}) => {
  const { ada } = await seed('dev').pick({ ada: 'member:ada' });
  await signIn(ada);
  await page.goto('/feed');
  await page.waitForServiceWorker();

  // Retries: the rows — and their Like buttons — arrive over the socket after hydration.
  await expect(page.getByRole(tenancyRow.role, { name: tenancyRow.name })).toBeVisible();
  await network.offline();
  // Tenancy's own button, not `.first()`: the first row is "Money is an integer" at 0 likes, and
  // the reconciled count below is Tenancy's 2 seeded + 1 queued. A ROW of the feed's list: the
  // command palette's closed dialog holds an `<li>` naming every post too, its button first.
  const clicked = await page.evaluate(() => {
    const row = [...document.querySelectorAll('[data-role="posts"] li')].find((li) =>
      (li.textContent ?? '').includes('Tenancy is a column, not a convention'),
    );
    const button = row?.querySelector('button');
    button?.click();
    return button !== undefined && button !== null;
  });
  expect(clicked).toBe(true);

  // Retries: the notice follows the write FAILING offline and being queued — an event the click
  // does not await, since the click's handler returns before the request is refused.
  await expect(
    page.getByText('You are offline — this will be sent when you reconnect.'),
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.onLine)).toBe(false);

  // On DISK, not only on screen: one write, still to send.
  expect(await page.evaluate(outboxNow)).toEqual(['pending']);

  await network.online();
  // '3 likes' proves nothing here — the optimistic twin has shown it since the click, offline. What
  // the server CONFIRMED is the outbox: an entry leaves the disk only when its ack is written, and
  // an ack follows a 2xx alone (a refusal stays, as `failed`). `network.online()` resolves when the
  // socket is back, not when the queue has drained, so the drain is awaited as the event it is —
  // no budget of looks — and it also means no POST is in flight when the next test navigates.
  expect(await page.evaluate(outboxDrained)).toEqual([]);
  // One look: the wait is over. 2 seeded + 1 confirmed.
  expect(await page.getByText('3 likes').isVisible()).toBe(true);
});

test('a cold navigation while offline lands on the fallback, not the dinosaur', async ({
  page,
  signIn,
  seed,
  network,
}) => {
  const { ada } = await seed('dev').pick({ ada: 'member:ada' });
  await signIn(ada);
  await page.goto('/feed');
  await page.waitForServiceWorker();

  await network.offline();
  await page.goto('/posts/new');

  expect(await page.getByRole('heading', { name: 'You are offline' }).isVisible()).toBe(true);
  // What the page promises is what the outbox does: a like waits here, a post or a comment does not.
  expect(await page.getByText('Likes waiting to be sent stay on this device').isVisible()).toBe(
    true,
  );
  expect(await page.getByText('a post or a comment is not sent').isVisible()).toBe(true);
});

test('a stale build offers a reload instead of a broken chunk', async ({
  page,
  signIn,
  seed,
  deploy,
}) => {
  const { ada } = await seed('dev').pick({ ada: 'member:ada' });
  await signIn(ada);
  await page.goto('/feed');
  // The test before this one pulls the cable. A document that boots while it is still out believes
  // it is offline and never hears of the build — so that leak is named here, not at the banner.
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);

  await deploy.newBuild(); // same app, new immutable build id

  // `deploy.newBuild()` resolves when the new build is SERVED. The running page learns of it from
  // the sync socket: the SharedWorker redials on its backoff and the new node's first frame is
  // `update-available`. WHEN that lands is the backoff's business — measured 2026-10-02, up to
  // 3.3 s after a 3.5 s restart, and one gap later (6.4 s) after a slower one — so no budget of
  // looks is right. The banner's arrival is awaited as the event it is; a page that reloaded
  // instead destroys this promise's document, which is a failure and the one this test is about.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const banner = (): boolean =>
          document.querySelector('[data-role="update-available"]') !== null;
        if (banner()) {
          resolve();
          return;
        }
        const seen = new MutationObserver(() => {
          if (!banner()) return;
          seen.disconnect();
          resolve();
        });
        seen.observe(document.body, { childList: true, subtree: true });
      }),
  );
  // One look each: the event above IS the wait.
  expect(await page.getByText('A new version is ready.').isVisible()).toBe(true);
  expect(page.url()).toContain('/feed'); // no forced navigation, no lost form state
});

/**
 * The page's idle callbacks wait for `runIdle()`, so a test decides when an `idle` island asks for
 * its script. `Math.random` is 0: the runtime's pauses have one timetable, 1, 2, 4 and 8 s.
 */
const HOLD_IDLE = `(() => {
  const held = [];
  window.requestIdleCallback = (run) => held.push(run);
  window.runIdle = () => { for (const run of held.splice(0)) run(); };
  Math.random = () => 0;
})()`;

test('a page whose scripts a deploy took away says so, and offers the reload', async ({
  page,
  signIn,
  seed,
}) => {
  const { ada } = await seed('dev').pick({ ada: 'member:ada' });
  await signIn(ada);
  // The next test deploys, and the browser after it is a new one without this script.
  await e2eBrowser().session.addInitScript(HOLD_IDLE);
  await page.goto('/feed');
  const outdated = page.getByText('This page is out of date.');
  expect(await outdated.isVisible()).toBe(false);

  // The addresses of a build nobody serves any more: every island of the page is gone for good.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const islands = [...document.querySelectorAll('[data-x-hydrate="idle"]')];
        for (const el of islands) {
          const entry = el.getAttribute('data-x-entry') ?? '';
          el.setAttribute('data-x-entry', entry.replace(/[^/]*$/, 'gone-0.js'));
        }
        const seen = new MutationObserver(() => {
          if (islands.some((el) => el.getAttribute('data-x-failed') !== '404')) return;
          seen.disconnect();
          resolve();
        });
        seen.observe(document.body, { subtree: true, attributeFilter: ['data-x-failed'] });
        Reflect.get(window, 'runIdle')();
      }),
  );
  // One look: the mark is there, and the stylesheet needs nothing else.
  expect(await outdated.isVisible()).toBe(true);
  expect(await page.getByRole('link', { name: 'Reload' }).isVisible()).toBe(true);
});

test('an island whose script a deploy cut off comes back, and offers the reload', async ({
  page,
  signIn,
  seed,
  deploy,
}) => {
  const { ada } = await seed('dev').pick({ ada: 'member:ada' });
  await signIn(ada);
  // The deploy below has the browser relaunched before the next test, and this script with it.
  await e2eBrowser().session.addInitScript(HOLD_IDLE);
  await page.goto('/feed');

  const deployed = deploy.newBuild();
  // Nobody answers any more, and only now does the page ask for its islands: both are refused.
  const cutOff = await page.evaluate(async () => {
    for (let gone = false; !gone; ) {
      gone = await fetch('/readyz', { cache: 'no-store' }).then(
        () => false,
        () => true,
      );
    }
    Reflect.get(window, 'runIdle')();
    const islands = [...document.querySelectorAll('[data-x-hydrate="idle"]')];
    await new Promise<void>((resolve) => {
      const refused = (): boolean => islands.every((el) => el.hasAttribute('data-x-failed'));
      const seen = new MutationObserver(() => {
        if (!refused()) return;
        seen.disconnect();
        resolve();
      });
      seen.observe(document.body, { subtree: true, attributeFilter: ['data-x-failed'] });
    });
    return islands.length;
  });
  expect(cutOff).toBeGreaterThan(0);
  await deployed;

  // Nobody presses anything: the page finds the server again by itself. Awaited as the event it is.
  const offered = await page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const look = (): void => {
          const found = document.querySelector('[data-role="update-available"]');
          const failed = document.querySelectorAll('[data-x-failed]').length;
          if (found === null || failed > 0) return;
          seen.disconnect();
          resolve(found.textContent ?? '');
        };
        const seen = new MutationObserver(look);
        seen.observe(document.body, { childList: true, subtree: true, attributes: true });
        look();
      }),
  );
  expect(offered).toContain('A new version is ready.');
  // The rows are the socket's: it is up again too.
  await expect(page.getByRole(tenancyRow.role, { name: tenancyRow.name })).toBeVisible();
  expect(page.url()).toContain('/feed');
});

test('dates render in the member’s zone, not the server’s', async ({ page, signIn, seed }) => {
  const { kenji, bruno } = await seed('dev').pick({
    kenji: 'member:kenji', // Asia/Tokyo
    bruno: 'member:bruno', // Europe/Madrid
  });

  await signIn(kenji);
  await page.goto('/feed');
  // 2026-03-09T07:30Z is 16:30 on the 9th in Tokyo, in kenji's `en` — which is US English order.
  // Retries: the row carrying the date arrives over the socket after hydration.
  await expect(page.getByText('March 9, 2026')).toBeVisible();

  await signIn(bruno);
  await page.goto('/feed');
  // Same row, same instant, Spanish locale and Madrid clock — 08:30 on the 9th.
  await expect(page.getByText('9 de marzo de 2026')).toBeVisible();
});

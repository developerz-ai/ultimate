// The audit in a REAL browser, through the same runner `installE2eDriver` registers every
// `e2eTest` with: an unnamed button fails its test with the code, naming it passes, an `allow`
// with no reason is refused before the body runs, a dialog opened after `goto` is caught at the
// end of the body, and a document still loading when the body returns is judged once loaded. The role spellings are the browser's, so this file is their pin.
//
//   bun test packages/testing/src/e2e-a11y.e2e.test.ts
//
// Skips with no browser on the machine, and refuses to where `E2E_BROWSER_REQUIRED=1` promised one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { findChrome, LAUNCHED_CLOSE_MS } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from './cdp-browser';
import { E2E_BROWSER_OPEN_MS, openE2eBrowser } from './cdp-browser';
import { endTabA11y } from './e2e-a11y-tabs';
import { e2eRunner } from './e2e-driver';
import type { E2eBrowserPage } from './e2e-page';
import type { E2eBody } from './test-types';

const doc = (body: string, head = '<title>A11y fixture</title>', lang = ' lang="en"'): string =>
  `<!doctype html><html${lang}><head>${head}</head><body><main>${body}</main></body></html>`;

const PAGES: Readonly<Record<string, string>> = {
  '/unnamed': doc('<h1>Feed</h1><button type="button" id="close"></button>'),
  '/named': doc(
    '<h1>Feed</h1><button type="button" aria-label="Close">×</button><img src="/x.png" alt="">',
  ),
  '/dialog': doc(
    `<h1>Feed</h1><button type="button" id="open" onclick="document.body.insertAdjacentHTML('beforeend', '<dialog open><button id=dismiss></button></dialog>')">Open</button>`,
  ),
  '/bare': doc('<h1>Bare</h1>', '', ''),
  '/hidden': doc('<h1>Feed</h1><div aria-hidden="true"><a href="/named">still tabbable</a></div>'),
  '/start': doc('<h1>Start</h1><a id="go" href="/late-title">Late</a>'),
};

/** Sends `/late-title`'s held `<title>`: a no-op until that document has committed. */
let releaseTitle = (): void => undefined;

/**
 * A document that commits at once and names itself only when the test says so — a slow `<head>`
 * whose window is opened by a signal, never by a timer a stalled runner could outlast.
 */
const lateTitle = (): Response => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode('<!doctype html><html lang="en"><head>'));
      await new Promise<void>((resolve) => {
        releaseTitle = resolve;
      });
      controller.enqueue(
        encoder.encode('<title>Late</title></head><body><main><h1>Late</h1></main></body></html>'),
      );
      controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
};

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(request: Request): Response {
    if (new URL(request.url).pathname === '/data.json') return Response.json({ rows: [] });
    if (new URL(request.url).pathname === '/late-title') return lateTitle();
    const html = PAGES[new URL(request.url).pathname];
    return html === undefined
      ? new Response('', { status: 404 })
      : new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  },
});
const baseUrl = `http://127.0.0.1:${String(server.port)}`;

const noBrowser =
  (await findChrome(process.env)) === undefined && process.env['E2E_BROWSER_REQUIRED'] !== '1';

/** What the run threw, as text — or that it passed. */
const outcome = async (run: Promise<void>): Promise<string> => {
  try {
    await run;
    return 'passed';
  } catch (error) {
    return String(error);
  }
};

describe.skipIf(noBrowser)('every e2eTest audits the browser’s accessibility tree', () => {
  let browser: E2eBrowser;

  beforeAll(async () => {
    browser = await openE2eBrowser();
  }, E2E_BROWSER_OPEN_MS);

  afterAll(async () => {
    await browser?.close();
    server.stop(true);
  }, LAUNCHED_CLOSE_MS);

  const visit =
    (path: string): E2eBody =>
    async ({ page }) => {
      await page.goto(path);
    };
  const runner = () => e2eRunner({ page: browser.page, baseUrl });

  test('a page with one unnamed button fails its test with the code and the element', async () => {
    const told = await outcome(runner().run(visit('/unnamed')));
    expect(told).toContain('X_E2E_A11Y_VIOLATION');
    expect(told).toContain('name button');
    expect(told).toContain('id=\\"close\\"');
    expect(told).toContain(`${baseUrl}/unnamed`);
  });

  test('naming it passes — and a decorative alt="" image is no finding', async () => {
    expect(await outcome(runner().run(visit('/named')))).toBe('passed');
  });

  test('a reasoned allow for that element passes; one with no because is refused', async () => {
    const allow = { role: 'button', selector: '#close', because: 'fixture: the unnamed control' };
    expect(await outcome(runner().run(visit('/unnamed'), { allow: [allow] }))).toBe('passed');
    let ran = false;
    const refused = await outcome(
      runner().run(
        async () => {
          ran = true;
        },
        { allow: [{ ...allow, because: ' ' }] },
      ),
    );
    expect(refused).toContain('X_E2E_A11Y_VIOLATION');
    expect(refused).toContain('because');
    expect(ran).toBe(false);
  });

  test('a dialog the body opened after goto is caught at the end of the body', async () => {
    const told = await outcome(
      runner().run(async ({ page }) => {
        await page.goto('/dialog');
        await page.locator('#open').click();
      }),
    );
    expect(told).toContain('X_E2E_A11Y_VIOLATION');
    expect(told).toContain('dismiss');
  });

  test('the in-page probe: no <title>, no <html lang>, and a link tabbable under aria-hidden', async () => {
    const bare = await outcome(runner().run(visit('/bare')));
    expect(bare).toContain('title RootWebArea');
    expect(bare).toContain('lang RootWebArea "<html>"');
    const hidden = await outcome(runner().run(visit('/hidden')));
    expect(hidden).toContain('aria-hidden-focus focusable');
    expect(hidden).toContain('still tabbable');
  });

  test(
    'a body that returns while a clicked link’s document is still loading is judged once it has loaded',
    async () => {
      let caughtLoading = false;
      // The title is sent only once Chrome has RUN the audit's first settle read against the
      // loading document: a read sent after it on the same session runs after it, and still finds
      // the document loading — so the settle read met it loading and had to wait. Released on the
      // send alone, the document could finish before the read ran, and the wait went unexercised.
      // Before the fix nothing asks, and the title is never sent.
      let armed = false;
      let settleMetLoading = false;
      const watched: E2eBrowserPage = {
        ...browser.page,
        evaluate: (expression) => {
          const answer = browser.page.evaluate(expression);
          if (armed && expression.includes('addEventListener')) {
            armed = false;
            void browser.page
              .evaluate('document.readyState')
              .then((state) => {
                settleMetLoading = state !== 'complete';
              })
              .finally(() => releaseTitle());
          }
          return answer;
        },
      };
      const run = e2eRunner({ page: watched, baseUrl }).run(async ({ page }) => {
        await page.goto('/start');
        await page.locator('#go').click();
        // Return inside the window: the new document has committed and its <title> is held back.
        for (let look = 0; look < 100; look += 1) {
          const now = await page
            .evaluate(() => `${location.pathname} ${document.readyState}`)
            .catch(() => 'navigating');
          if (now.startsWith('/late-title ')) {
            caughtLoading = !now.endsWith(' complete');
            armed = true;
            return;
          }
          // real-clock: the browser commits the navigation on its own clock, not this process's.
          await Bun.sleep(10);
        }
      });
      const told = await outcome(run).finally(() => releaseTitle());
      expect(caughtLoading).toBe(true);
      expect(settleMetLoading).toBe(true);
      expect(told).toBe('passed');
    },
    E2E_BROWSER_OPEN_MS,
  );

  test('a document that is not markup — JSON in the browser’s own viewer — is not judged', async () => {
    expect(await outcome(runner().run(visit('/data.json')))).toBe('passed');
  });

  test('a raw tab a suite drives itself is audited the same way, with no line in the suite', async () => {
    const tab = await browser.session.newTab();
    try {
      await tab.goto(`${baseUrl}/unnamed`);
      // What the preload's `afterEach` runs at this test's end, called here to read its verdict.
      const told = await outcome(endTabA11y());
      expect(told).toContain('X_E2E_A11Y_VIOLATION');
      expect(told).toContain('id=\\"close\\"');
      await tab.goto(`${baseUrl}/dialog`);
      await tab.click('#open');
      const opened = await outcome(endTabA11y());
      expect(opened).toContain('dismiss');
    } finally {
      await tab.close();
    }
  });
});

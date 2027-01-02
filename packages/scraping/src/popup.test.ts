// A site that opens a tab. Before 33.5 the run could not reach it: `page` stayed on the opener, and
// apps patched `window.open` to stay in one tab. `page.popup()` is that tab as a page of its own.
// Every claim runs on the browser driver's code path and on the offline one.

import { describe, expect, test } from 'bun:test';
import { noWaitClock, secret, structuredLogger } from '@ultimat3/core';
import type { FakeCdpBrowser } from './cdp-fake-fixture';
import { fakeCdpBrowser } from './cdp-fake-fixture';
import type { ScrapeSession, SessionInit } from './driver';
import { localBrowser } from './driver-cdp';
import { fakeBrowser } from './driver-fake';
import { errorCode } from './failures';
import type { ScrapePage } from './page';
import { asRunPage, pageOverTarget } from './page-over-target';
import { parseRecording } from './recording';
import type { ScrapeTarget } from './target';

const HOME = 'https://shop.test/';
const ORDER = 'https://shop.test/order/1';
const HOME_HTML = `<h1>Orders</h1><input id="q" value="">
<a id="order" target="_blank" href="/order/1">order</a><a id="same" href="/order/1">same</a>
<button id="print">print</button>`;
const ORDER_HTML = '<h1>Order 1</h1><button id="pay">pay</button>';

const init: SessionInit = {
  name: 'orders',
  logger: structuredLogger({ writer: () => undefined }),
  rules: { allowHosts: ['shop.test'] },
  clock: noWaitClock,
  // Real milliseconds, and no test here waits for them to pass: 200 were too few on a busy machine.
  timeoutMs: 4_000,
};

const codeOf = (promise: Promise<unknown>): Promise<string | undefined> =>
  promise.then(
    () => undefined,
    (thrown: unknown) => errorCode(thrown) ?? String(thrown),
  );

/** A session with its page as `runScrape` hands it to a body. */
interface OpenSession extends ScrapeSession {
  readonly page: Required<ScrapePage>;
}

const opened = async (session: Promise<ScrapeSession>): Promise<OpenSession> => {
  const open = await session;
  return { ...open, page: asRunPage(open.page, 'test') };
};

interface Site {
  readonly session: OpenSession;
  /** What the click on the order's link does to the browser. */
  readonly opensOrder: () => Promise<void>;
}

const live = async (extra: Partial<SessionInit> = {}) => {
  const browser = fakeCdpBrowser({ url: HOME, html: HOME_HTML });
  const tabs: FakeCdpBrowser[] = [];
  const session = await opened(
    localBrowser({ launcher: { launch: () => Promise.resolve(browser) } }).open({
      ...init,
      ...extra,
    }),
  );
  const open = async (url: string): Promise<FakeCdpBrowser> => {
    const tab = fakeCdpBrowser({ url, html: ORDER_HTML });
    tabs.push(tab);
    browser.emitPage('popup', await tab.newPage());
    return tab;
  };
  return { browser, session, tabs, open };
};

const sites: Readonly<Record<string, () => Promise<Site>>> = {
  puppeteer: async () => {
    const { session, open } = await live();
    return { session, opensOrder: async () => void (await open(ORDER)) };
  },
  fake: async () => ({
    session: await opened(
      fakeBrowser([
        { url: HOME, html: HOME_HTML, popups: { '#print': '/order/1' } },
        { url: ORDER, html: ORDER_HTML },
      ]).open(init),
    ),
    opensOrder: () => Promise.resolve(),
  }),
};

for (const [name, site] of Object.entries(sites)) {
  describe(`unit · popup() on ${name}`, () => {
    test('is the tab the click opened, and the page stays where it was', async () => {
      const { session, opensOrder } = await site();
      const { page } = session;
      await page.goto(HOME);
      await page.type('#q', 'shoes');
      await page.click('#order');
      await opensOrder();
      await using tab = await page.popup();
      expect([tab.url(), await tab.text('h1')]).toEqual([ORDER, 'Order 1']);
      await tab.click('#pay');
      expect([page.url(), await page.text('h1')]).toEqual([HOME, 'Orders']);
      expect((await page.values('#q'))[0]?.value).toBe('shoes');
    });

    test('is X_SCRAPE_TIMEOUT when the click opened none, or it was handed out already', async () => {
      const { session, opensOrder } = await site();
      const { page } = session;
      await page.goto(HOME);
      await page.click('#q');
      expect(await codeOf(page.popup({ timeout: 0 }))).toBe('X_SCRAPE_TIMEOUT');
      await page.click('#order');
      await opensOrder();
      await page.popup();
      expect(await codeOf(page.popup({ timeout: 0 }))).toBe('X_SCRAPE_TIMEOUT');
    });

    test('never answers a later click with the tab of an earlier one', async () => {
      const { session, opensOrder } = await site();
      const { page } = session;
      await page.goto(HOME);
      await page.click('#order');
      await opensOrder();
      await page.press('Escape');
      expect(await codeOf(page.popup({ timeout: 0 }))).toBe('X_SCRAPE_TIMEOUT');
    });

    test('keeps the host rules, and refuses a picture once a secret was typed in any tab', async () => {
      const { session, opensOrder } = await site();
      const { page } = session;
      await page.goto(HOME);
      await page.click('#order');
      await opensOrder();
      const tab = await page.popup();
      expect(await codeOf(tab.goto('https://evil.test/'))).toBe('X_SCRAPE_HOST_BLOCKED');
      expect(await codeOf(tab.screenshot())).toBeUndefined();
      await page.type('#q', secret('hunter2-hunter2'));
      expect(await codeOf(tab.screenshot())).toBe('X_SCRAPE_SECRET_EXPOSED');
    });

    test('close() ends the tab alone, and twice is no failure', async () => {
      const { session, opensOrder } = await site();
      const { page } = session;
      await page.goto(HOME);
      await page.click('#order');
      await opensOrder();
      const tab = await page.popup();
      await Promise.all([tab.close(), tab.close()]);
      await tab[Symbol.asyncDispose]();
      expect(await page.text('h1')).toBe('Orders');
    });
  });
}

describe('unit · popup() on the browser driver alone', () => {
  test('two tabs from one click are two calls, in the order they opened', async () => {
    const { session, open } = await live();
    await session.page.click('#print');
    await open('https://shop.test/a');
    await open('https://shop.test/b');
    expect([(await session.page.popup()).url(), (await session.page.popup()).url()]).toEqual([
      'https://shop.test/a',
      'https://shop.test/b',
    ]);
  });

  test('the opener is brought back to the front before it is clicked, and only then', async () => {
    const browser = fakeCdpBrowser({ url: HOME, html: HOME_HTML });
    const inner = await browser.newPage();
    const calls: string[] = [];
    const page = {
      ...inner,
      click: (selector: string) => inner.click(selector).then(() => void calls.push(selector)),
      createCDPSession: async () => ({
        send: (method: string) => Promise.resolve(void calls.push(method)),
        detach: () => Promise.resolve(),
      }),
    };
    const session = await localBrowser({
      launcher: { launch: () => Promise.resolve({ ...browser, newPage: async () => page }) },
    }).open(init);
    await session.page.click('#order');
    await session.page.click('#same');
    browser.emitBrowser('Target.targetCreated', {
      targetInfo: { targetId: 'T2', type: 'page', openerId: 'T1' },
    });
    await session.page.click('#print');
    await session.page.click('#print');
    // The poll before the act already did it: a covered or hidden tab lays nothing out either.
    expect(calls).toEqual(['#order', '#same', 'Page.bringToFront', '#print', '#print']);
  });

  test('its own requests are screened and listed in the session`s one network ring', async () => {
    const { session, open } = await live();
    const tab = await open(ORDER);
    const page = await session.page.popup();
    tab.emitRequest('https://evil.test/x.js', 'script');
    tab.emitRequest('https://shop.test/x.js', 'script');
    expect(tab.aborted).toEqual(['https://evil.test/x.js']);
    expect(session.page.network().map((entry) => [entry.url, entry.refused])).toEqual([
      ['https://evil.test/x.js', 'host'],
      ['https://shop.test/x.js', undefined],
    ]);
    expect(page.network()).toEqual(session.page.network());
  });

  test('close() closes the tab once and not the browser; the run`s own close ends both', async () => {
    const { browser, session } = await live();
    const opened = await fakeCdpBrowser({ url: ORDER, html: ORDER_HTML }).newPage();
    let closes = 0;
    browser.emitPage('popup', {
      ...opened,
      close: () => {
        closes += 1;
        return Promise.reject(new Error('Target closed'));
      },
    });
    const tab = await session.page.popup();
    await Promise.all([tab.close(), tab.close()]);
    await tab[Symbol.asyncDispose]();
    expect([closes, browser.closed]).toEqual([1, false]);
    await session.close();
    expect(browser.closed).toBe(true);
  });

  test('close() on a target that throws before it has a promise is no failure either', async () => {
    const gone = new TypeError('no browser');
    const target: Partial<ScrapeTarget> = {
      driver: 'theirs',
      url: () => HOME,
      popup: async () =>
        ({
          ...target,
          close: () => {
            throw gone;
          },
        }) as unknown as ScrapeTarget,
    };
    const from = pageOverTarget(target as ScrapeTarget, {
      clock: noWaitClock,
      allowHosts: ['shop.test'],
      defaultTimeoutMs: 100,
    });
    const tab = await from.popup();
    await Promise.all([tab.close(), tab[Symbol.asyncDispose]()]);
  });

  test('a cancelled run stops waiting for a tab', async () => {
    const stop = new AbortController();
    const { session } = await live({ signal: stop.signal, timeoutMs: 60_000 });
    const waiting = codeOf(session.page.popup());
    stop.abort(new Error('stopped'));
    expect(await waiting).toContain('stopped');
  });
});

describe('unit · a recorded popup, offline', () => {
  test('a click on a control no link describes opens the page the recording names', async () => {
    const site = await sites['fake']?.();
    if (site === undefined) expect.unreachable('no offline site');
    await site.session.page.goto(HOME);
    await site.session.page.click('#print');
    const tab = await site.session.page.popup();
    expect([tab.url(), site.session.page.url()]).toEqual([ORDER, HOME]);
  });

  test('the tab is loaded by the click: what it says is listed whether or not it is taken', async () => {
    const said = parseRecording({
      url: ORDER,
      html: ORDER_HTML,
      dialogs: [{ type: 'alert', message: 'your session ends soon' }],
    });
    const { page } = await opened(
      fakeBrowser([{ url: HOME, html: HOME_HTML, popups: { '#print': '/order/1' } }, said]).open(
        init,
      ),
    );
    await page.goto(HOME);
    await page.click('#print');
    expect(page.dialogs().map(({ message }) => message)).toEqual(['your session ends soon']);
    expect(page.network().map(({ url }) => url)).toEqual([HOME, ORDER]);
    const tab = await page.popup();
    expect([tab.url(), page.url(), page.dialogs().length]).toEqual([ORDER, HOME, 1]);
  });

  test('what was typed into it in place goes with the tab, its frames included', async () => {
    const pay = {
      url: ORDER,
      html: '<input id="note" value=""><iframe name="card" src="/card"></iframe>',
      frames: { card: '<input id="pan" value="">' },
    };
    const { page } = await opened(fakeBrowser([{ url: HOME, html: HOME_HTML }, pay]).open(init));
    await page.goto(HOME);
    await page.type('#q', 'shoes');
    await page.click('#order');
    await page.type('#note', 'ring twice');
    await page.frame('card').type('#pan', '4242');
    const tab = await page.popup();
    const typed = async (from: Pick<ScrapePage, 'values'>, selector: string) =>
      (await from.values(selector))[0]?.value;
    expect(await typed(tab, '#note')).toBe('ring twice');
    expect(await typed(tab.frame('card'), '#pan')).toBe('4242');
    expect([page.url(), await typed(page, '#q')]).toEqual([HOME, 'shoes']);
  });

  test('a run that never asks for the tab reads its page in place, as it always could', async () => {
    const site = await sites['fake']?.();
    if (site === undefined) expect.unreachable('no offline site');
    await site.session.page.goto(HOME);
    await site.session.page.click('#order');
    expect([site.session.page.url(), await site.session.page.text('h1')]).toEqual([
      ORDER,
      'Order 1',
    ]);
  });
});

describe('unit · a target written before the port had tabs and dialogs', () => {
  test('lists no dialog, and refuses the two verbs by name', async () => {
    const page = pageOverTarget({ driver: 'theirs', url: () => HOME } as unknown as ScrapeTarget, {
      clock: noWaitClock,
      allowHosts: ['shop.test'],
      defaultTimeoutMs: 100,
    });
    expect([page.dialogs(), page.dialogsDropped()]).toEqual([[], 0]);
    expect(await codeOf(page.popup())).toBe('X_SCRAPE_LAUNCHER_INCOMPLETE');
    expect(() => page.answerDialogs({})).toThrow('theirs');
  });
});

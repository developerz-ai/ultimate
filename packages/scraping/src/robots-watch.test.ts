// robots.txt, asked of a page the run reaches without `page.goto()`. On this major the page still
// opens and ONE warning says so; every case here holds that line on the offline drivers and on the
// browser driver, and half of them are the false alarms: a warning on a run that did nothing wrong
// is worse than the silence it replaced.

import { beforeEach, describe, expect, test } from 'bun:test';
import { frozenClock, structuredLogger } from '@ultimat3/core';
import { fakeCdpLauncher } from './cdp-fake-fixture';
import type { ScrapeDriver, ScrapeSession } from './driver';
import { localBrowser } from './driver-cdp';
import { fakeBrowser } from './driver-fake';
import { robotsDisallowed } from './error-throws';
import type { RobotsAnswer, RobotsPolicy } from './robots';
import { robotsGate } from './robots';
import { resetRobotsWarnings, robotsWatch } from './robots-watch';

const SITE = 'https://shop.test';
const HOME = `${SITE}/`;
const PRIVATE = `${SITE}/private/list?token=s3cret`;
const RULES = 'User-agent: *\nDisallow: /private/\nAllow: /private/open';

interface Line {
  readonly msg?: string;
  readonly level?: string;
  readonly [field: string]: unknown;
}

interface Opened {
  readonly session: ScrapeSession;
  /** Every `/robots.txt` address read, in order. */
  readonly reads: readonly string[];
  /** The warnings about robots, once everything already in flight has settled. */
  warnings(): Promise<readonly Line[]>;
}

const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

const open = async (
  driver: ScrapeDriver,
  over: {
    readonly name?: string;
    readonly policy?: RobotsPolicy;
    readonly signal?: AbortSignal;
    readonly answer?: (url: string) => Promise<RobotsAnswer>;
  } = {},
): Promise<Opened> => {
  const lines: Line[] = [];
  const reads: string[] = [];
  const session = await driver.open({
    name: over.name ?? 'orders',
    logger: structuredLogger({
      level: 'debug',
      writer: (line) => lines.push(JSON.parse(line) as Line),
    }),
    rules: { allowHosts: ['shop.test', 'other.test'] },
    clock: frozenClock(),
    timeoutMs: 1_000,
    signal: over.signal,
    robots: robotsGate({
      policy: over.policy ?? 'obey',
      fetchText: (url) => {
        reads.push(url);
        return over.answer?.(url) ?? Promise.resolve(RULES);
      },
    }),
  });
  return {
    session,
    reads,
    warnings: async () => {
      await settled();
      return lines.filter((line) => JSON.stringify(line).includes('scrape.robots.disallowed'));
    },
  };
};

const LINKS = `<html><body>
  <a id="in" href="${PRIVATE.replace(SITE, '')}">Members</a>
  <a id="open" href="/private/open">Open</a>
  <a id="away" href="https://other.test/private/x">Away</a>
  <a id="off" href="https://evil.test/private/x">Off the list</a>
  <img src="/private/pixel.png"><iframe name="ad" src="/private/frame"></iframe>
</body></html>`;

const site = (): ScrapeDriver =>
  fakeBrowser([
    { url: HOME, html: LINKS },
    { url: PRIVATE, html: '<p class="row">secret row</p>' },
    { url: `${SITE}/private/open`, html: '<p>open</p>' },
    { url: 'https://other.test/private/x', html: '<p>away</p>' },
  ]);

beforeEach(() => resetRobotsWarnings());

describe('unit · a disallowed page reached without goto(), offline', () => {
  test('a click still opens it, and one warning says what the next major does', async () => {
    const { session, warnings } = await open(site());
    await session.page.goto(HOME);
    await session.page.click('#in');
    // 33.x: the scraper that runs today keeps running.
    expect(await session.page.text('.row')).toBe('secret row');
    const [line, ...rest] = await warnings();
    expect(rest).toEqual([]);
    expect(line).toMatchObject({
      level: 'warn',
      code: 'X_SCRAPE_ROBOTS_DISALLOWED',
      origin: SITE,
      rule: 'Disallow: /private/',
    });
    expect(String(line?.['cause'])).toContain('scrape "orders"');
    expect(String(line?.['cause'])).toContain('the next major');
    expect(String(line?.['fix'])).toContain('robots: { ignore:');
    // The address is the site's, and may hold a token: the rule and the origin name the page.
    expect(JSON.stringify(line)).not.toContain('s3cret');
  });

  test('one warning per scraper and rule, however many runs and pages', async () => {
    const seen: number[] = [];
    for (const name of ['orders', 'orders', 'invoices']) {
      const { session, warnings } = await open(site(), { name });
      for (let visit = 0; visit < 2; visit += 1) {
        await session.page.goto(HOME);
        await session.page.click('#in');
      }
      seen.push((await warnings()).length);
    }
    expect(seen).toEqual([1, 0, 1]);
  });

  test('a goto() whose recording answers from another address is a redirect, and is asked', async () => {
    const landed: ScrapeDriver = fakeBrowser([{ url: `${SITE}/go`, html: '' }]);
    // What `fixtureBrowser` replays for a page that redirected: the file is keyed by the address
    // asked for and its `url` is the one the browser ended on.
    const { openOfflineSession } = await import('./offline-session');
    const redirecting: ScrapeDriver = {
      name: landed.name,
      open: (session) =>
        openOfflineSession({
          driver: 'fixture',
          source: 'recordings',
          lookup: () => Promise.resolve({ url: PRIVATE, html: '<p>secret</p>' }),
          http: () => Promise.resolve(undefined),
          session,
        }),
    };
    const { session, warnings } = await open(redirecting);
    await session.page.goto(`${SITE}/go`);
    expect(await session.page.text()).toBe('secret');
    expect(await warnings()).toHaveLength(1);
  });

  test('goto() itself is refused as before, and is not also warned about', async () => {
    const { session, warnings } = await open(site());
    await expect(session.page.goto(PRIVATE)).rejects.toMatchObject({
      code: 'X_SCRAPE_ROBOTS_DISALLOWED',
    });
    expect(await warnings()).toEqual([]);
  });

  test('another origin is asked for its own rules, and an unreadable file is said as one', async () => {
    const { session, reads, warnings } = await open(site(), {
      answer: (url) =>
        Promise.resolve(new URL(url).origin === SITE ? RULES : { unreachable: 'answered 503' }),
    });
    await session.page.goto(HOME);
    await session.page.click('#away');
    const [line] = await warnings();
    expect(reads).toEqual([`${SITE}/robots.txt`, 'https://other.test/robots.txt']);
    expect(line).toMatchObject({ origin: 'https://other.test' });
    expect(String(line?.['cause'])).toContain('could not be read');
  });
});

describe('unit · a robots.txt that cannot be read is asked for once a run', () => {
  const AWAY = 'https://other.test/robots.txt';
  const failing = (over: { readonly down: () => boolean }) => ({
    answer: (url: string): Promise<RobotsAnswer> =>
      Promise.resolve(url === AWAY && over.down() ? { unreachable: 'answered 503' } : RULES),
  });
  const visits = async ({ session, warnings }: Opened, count: number): Promise<void> => {
    for (let visit = 0; visit < count; visit += 1) {
      await session.page.goto(HOME);
      await session.page.click('#away');
      // The answer is in before the next page: a server that is down answers quickly.
      await warnings();
    }
  };

  test('twenty clicks to an origin whose file fails: one request, one warning', async () => {
    const run = await open(site(), failing({ down: () => true }));
    await visits(run, 20);
    expect(run.reads.filter((url) => url === AWAY)).toHaveLength(1);
    expect(await run.warnings()).toHaveLength(1);
  });

  test('goto() still asks again, so a run recovers when the file answers', async () => {
    let down = true;
    const run = await open(site(), failing({ down: () => down }));
    await visits(run, 2);
    down = false;
    await run.session.page.goto('https://other.test/private/open').catch(() => undefined);
    expect(run.reads.filter((url) => url === AWAY)).toHaveLength(2);
  });

  test('the next run asks afresh, and another origin is not held to the first one’s failure', async () => {
    const first = await open(site(), failing({ down: () => true }));
    await visits(first, 2);
    await first.session.page.goto(HOME);
    await first.session.page.click('#in');
    expect((await first.warnings()).map(({ origin }) => origin)).toEqual([
      'https://other.test',
      SITE,
    ]);
    const second = await open(site(), failing({ down: () => false }));
    await visits(second, 1);
    expect(second.reads).toContain(AWAY);
    expect(await second.warnings()).toMatchObject([{ rule: 'Disallow: /private/' }]);
  });
});

describe('unit · what is NOT warned about', () => {
  test('an allowed page, and the pictures and frames a page embeds', async () => {
    const { session, warnings } = await open(site());
    await session.page.goto(HOME);
    await session.page.click('#open');
    expect(await warnings()).toEqual([]);
  });

  test('a scrape that declared the exception: no read, no warning', async () => {
    const { session, reads, warnings } = await open(site(), {
      policy: { ignore: 'contract OPS-441' },
    });
    await session.page.goto(HOME);
    await session.page.click('#in');
    expect(await warnings()).toEqual([]);
    expect(reads).toEqual([]);
  });

  test('what is no address, by a hand-written gate that refuses everything: nothing is thrown', async () => {
    const asked: string[] = [];
    const lines: string[] = [];
    const watch = robotsWatch({
      name: 'orders',
      logger: structuredLogger({ level: 'debug', writer: (line) => lines.push(line) }),
      robots: {
        ignoredBecause: undefined,
        assertAllowed: (url) => {
          asked.push(url);
          return Promise.reject(robotsDisallowed(url, 'orders'));
        },
      },
    });
    watch?.('no address');
    watch?.(PRIVATE);
    await settled();
    expect(asked).toEqual([PRIVATE]);
    expect(lines).toHaveLength(1);
  });

  test('a run that was cancelled: its robots read ended with it and proves nothing', async () => {
    const run = new AbortController();
    const { session, warnings } = await open(site(), {
      signal: run.signal,
      answer: (url) => {
        if (new URL(url).origin === SITE) return Promise.resolve(RULES);
        run.abort();
        return Promise.reject(new Error('aborted'));
      },
    });
    await session.page.goto(HOME);
    await session.page.click('#away');
    expect(await warnings()).toEqual([]);
  });
});

describe('unit · the browser driver, by what the browser reports', () => {
  const browser = async () => {
    const launcher = fakeCdpLauncher({ url: HOME, html: LINKS });
    return { ...(await open(localBrowser({ launcher }))), chrome: launcher.browser };
  };

  test('a document in the page is asked: a click, a script, each hop of a redirect', async () => {
    const { session, warnings, chrome } = await browser();
    await session.page.goto(HOME);
    chrome.emitTargetRequest(PRIVATE, 'Document');
    // Released: the page opens, on this major.
    expect(chrome.browserFetch.continued).toEqual([PRIVATE]);
    expect(await warnings()).toHaveLength(1);
  });

  test('a form post and a popup are documents too', async () => {
    const { warnings, chrome } = await browser();
    chrome.emitTargetRequest(`${SITE}/private/form`, 'Document', { method: 'POST' });
    expect(await warnings()).toHaveLength(1);
    resetRobotsWarnings();
    chrome.emitTargetRequest(`${SITE}/private/popup`, 'Document', { frame: 'popup' });
    expect(await warnings()).toHaveLength(2);
  });

  test('an iframe, an image, an xhr and a host off the list are not', async () => {
    const { reads, warnings, chrome } = await browser();
    chrome.emitTargetRequest(`${SITE}/private/frame`, 'Document', { frame: 'iframe' });
    chrome.emitTargetRequest(`${SITE}/private/pixel.png`, 'Image');
    chrome.emitTargetRequest(`${SITE}/private/api`, 'XHR');
    chrome.emitTargetRequest('https://evil.test/private/x', 'Document');
    expect(await warnings()).toEqual([]);
    expect(reads).toEqual([]);
  });

  test('a page Chrome loads ahead of a click nobody made is not', async () => {
    const { warnings, chrome } = await browser();
    chrome.emitTargetRequest(`${SITE}/private/next`, 'Document', { frame: 'prerender' });
    expect(await warnings()).toEqual([]);
  });

  test('the request is released before the answer: a hung robots.txt cannot hold a page', async () => {
    const launcher = fakeCdpLauncher({ url: HOME, html: LINKS });
    const { warnings } = await open(localBrowser({ launcher }), {
      answer: () => new Promise(() => undefined),
    });
    launcher.browser.emitTargetRequest(PRIVATE, 'Document');
    expect(launcher.browser.browserFetch.continued).toEqual([PRIVATE]);
    expect(await warnings()).toEqual([]);
  });
});

// The REAL driver's half of keyboard and accessibility parity: `press`, `focus` and `accessibility`
// on `localBrowser` over an injected CDP browser. `scrapeDriverConformance` (`@ultimat3/testing`)
// holds the offline drivers to the same vocabulary and cannot reach this subject — the CDP fake is
// this package's own. The offline drivers' HTML-AAM answers are pinned in `html-a11y.test.ts`.

import { describe, expect, test } from 'bun:test';
import { frozenClock, structuredLogger } from '@ultimat3/core';
import { fakeCdpLauncher, PAGE_SESSIONS } from './cdp-fake-fixture';
import type { ScrapeDriver, ScrapeSession } from './driver';
import { localBrowser } from './driver-cdp';
import type { AxNode } from './target';

const URL_A = 'https://shop.test/search';
const HTML_A = `<html><body>
  <input id="q" name="q" placeholder="Search">
  <button id="go" aria-label="Run search">Go</button>
  <div id="fake-button" onclick="go()">Looks clickable</div>
</body></html>`;

/** What the browser WOULD compute — canned, so what is under test is `cdp-a11y.ts`'s parse. */
const AX: Readonly<Record<string, readonly AxNode[]>> = {
  '#go': [{ role: 'button', name: 'Run search', ignored: false, focused: false }],
  '#fake-button': [{ role: '', name: '', ignored: false }],
};

const launcher = () => fakeCdpLauncher({ url: URL_A, html: HTML_A, accessibility: AX });

const drivers = (): readonly (readonly [string, ScrapeDriver])[] => [
  ['puppeteer', localBrowser({ launcher: launcher() })],
];

const open = (driver: ScrapeDriver): Promise<ScrapeSession> =>
  driver.open({
    name: 'search',
    logger: structuredLogger({ writer: () => undefined }),
    rules: { allowHosts: ['shop.test'] },
    clock: frozenClock(),
    timeoutMs: 5_000,
  });

const forEachDriver = async (
  run: (session: ScrapeSession, name: string) => Promise<void>,
): Promise<void> => {
  for (const [name, driver] of drivers()) {
    const session = await open(driver);
    try {
      await run(session, name);
    } finally {
      await session.close();
    }
  }
};

const codeOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await run();
    return undefined;
  } catch (thrown) {
    return (thrown as { code?: string }).code;
  }
};

describe('unit · focus() and press() on the real driver', () => {
  test('a focus on a present control resolves', async () => {
    await forEachDriver(async (session, name) => {
      await session.page.goto(URL_A);
      await expect(session.page.focus('#q'), name).resolves.toBeUndefined();
    });
  });

  test('a focus on a missing selector is X_SCRAPE_SELECTOR_MISSING', async () => {
    await forEachDriver(async (session, name) => {
      await session.page.goto(URL_A);
      expect(await codeOf(() => session.page.focus('#nothing', { timeout: 50 })), name).toBe(
        'X_SCRAPE_SELECTOR_MISSING',
      );
    });
  });

  test('a well-formed chord resolves', async () => {
    await forEachDriver(async (session, name) => {
      await session.page.goto(URL_A);
      await expect(session.page.press('Meta+K'), name).resolves.toBeUndefined();
      await expect(session.page.press('Enter'), name).resolves.toBeUndefined();
    });
  });

  test("a bad chord is X_SCRAPE_KEY_INVALID, 'Ctrl' is not a modifier", async () => {
    await forEachDriver(async (session, name) => {
      await session.page.goto(URL_A);
      expect(await codeOf(() => session.page.press('Ctrl+K')), name).toBe('X_SCRAPE_KEY_INVALID');
      expect(await codeOf(() => session.page.press('Shift+')), name).toBe('X_SCRAPE_KEY_INVALID');
    });
  });

  test('the real driver holds every modifier, presses the key, and releases in REVERSE', async () => {
    const injected = launcher();
    const session = await open(localBrowser({ launcher: injected }));
    try {
      await session.page.goto(URL_A);
      await session.page.focus('#q');
      await session.page.press('Control+Shift+P');
      expect(injected.browser.focused).toEqual(['#q']);
      expect(injected.browser.pressed).toEqual([
        'down Control',
        'down Shift',
        'press P',
        'up Shift',
        'up Control',
      ]);
    } finally {
      await session.close();
    }
  });
});

/**
 * The real driver answers what the browser computed. `#fake-button` is why the read exists — a
 * `<div onclick>` computes no role and no name, and the offline drivers' HTML-AAM mapping answers
 * the same emptiness (`html-a11y.test.ts`) rather than inventing a role from the markup.
 */
describe('unit · accessibility() is answered by the browser', () => {
  test('the real driver answers the computed role and name, and the div that has none', async () => {
    const injected = launcher();
    const session = await open(localBrowser({ launcher: injected }));
    try {
      await session.page.goto(URL_A);
      expect(await session.page.accessibility('#go')).toEqual([
        { role: 'button', name: 'Run search', ignored: false, focused: false },
      ]);
      expect(await session.page.accessibility('#fake-button')).toEqual([
        { role: '', name: '', ignored: false },
      ]);
      expect(await session.page.accessibility('#nothing')).toEqual([]);
      // Every session this read opened was detached, refusal paths included.
      expect(injected.browser.sessions.created - injected.browser.sessions.detached).toBe(
        PAGE_SESSIONS,
      );
      expect(injected.browser.sessions.created).toBe(PAGE_SESSIONS + 3);
    } finally {
      await session.close();
    }
  });

  test('a non-finite max is refused before the browser is asked', async () => {
    await forEachDriver(async (session, name) => {
      await session.page.goto(URL_A);
      expect(await codeOf(() => session.page.accessibility('#go', { max: Number.NaN })), name).toBe(
        'X_INVARIANT',
      );
      expect(await codeOf(() => session.page.accessibility('#go', { max: 0 })), name).toBe(
        'X_INVARIANT',
      );
    });
  });
});

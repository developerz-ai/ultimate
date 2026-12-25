// A leased browser that died, in a real Chrome: Bun ends every process it spawned when a test runs
// out of time, the shared browser with them, and the next suite of that key must not be handed it.
// Killed here by the signal Bun sends. The open and close counts: `cdp-browser-lease.test.ts`.
//
//   bun test ./packages/testing/src/cdp-browser-lease.e2e.test.ts

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from './cdp-browser';
import { E2E_BROWSER_OPEN_MS, E2E_TAB_OPEN_MS, openE2eBrowser } from './cdp-browser';
import type { E2eBrowserLease } from './cdp-browser-lease';
import { createE2eBrowserLeases } from './cdp-browser-lease';
import { sessionPortOf } from './cdp-ports';

const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const noBrowser = !required && (await findChrome(process.env)) === undefined;
const KEY = 'testing:lease-of-a-dead-browser';

interface ChromeProcess {
  readonly type: string;
  readonly id: number;
}

/** The pid Chrome gives for itself: the harness hands out none. */
const pidOf = async (browser: E2eBrowser): Promise<number> => {
  const { connection } = sessionPortOf(browser.session, 'the lease suite');
  const { result } = await connection.send('SystemInfo.getProcessInfo');
  const processes = result?.['processInfo'] as readonly ChromeProcess[] | undefined;
  const id = processes?.find((one) => one.type === 'browser')?.id;
  return id ?? expect.unreachable('Chrome named no browser process');
};

/** Resolves once `pid` is no process any more; the test's own deadline is the bound. */
const ended = async (pid: number): Promise<void> => {
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    // real-clock: how soon another process ends is its own
    await Bun.sleep(10);
  }
};

const works = async (browser: E2eBrowser | undefined): Promise<void> => {
  if (browser === undefined) return expect.unreachable('the lease handed out no browser');
  const tab = await browser.session.newTab();
  expect(await tab.evaluate('1 + 1')).toBe(2);
  await tab.close();
};

describe.skipIf(noBrowser)('a leased browser that died', () => {
  const leases = createE2eBrowserLeases();
  const opened: E2eBrowser[] = [];
  const open = async (): Promise<E2eBrowser> => {
    const browser = await openE2eBrowser();
    opened.push(browser);
    return browser;
  };
  let first: E2eBrowserLease;
  // Kept between suites, as every preload keeps it: a last holder's `release()` closes nothing.
  leases.closeAtRunEnd(() => undefined);

  beforeAll(async () => {
    first = leases.lease(KEY, open);
    await first.opened;
  }, E2E_BROWSER_OPEN_MS);

  afterAll(async () => {
    await Promise.all(opened.map((browser) => browser.close()));
  }, E2E_BROWSER_OPEN_MS);

  test(
    'the next suite shares the browser while it lives',
    async () => {
      const next = leases.lease(KEY, open);
      expect(await next.opened).toBe(await first.opened);
      await works(await next.opened);
      await next.release();
      expect(opened).toHaveLength(1);
    },
    E2E_BROWSER_OPEN_MS + E2E_TAB_OPEN_MS,
  );

  test(
    'killed, it is replaced by ONE new browser, for two suites asking at the same moment too',
    async () => {
      const dead = (await first.opened) ?? expect.unreachable('the first lease opened nothing');
      const pid = await pidOf(dead);
      process.kill(pid, 'SIGTERM');
      // Dead, and not only told to: on a busy runner its page still answered 36 ms later.
      await ended(pid);
      await first.release();

      const [one, two] = [leases.lease(KEY, open), leases.lease(KEY, open)];
      const [mine, theirs] = await Promise.all([one.opened, two.opened]);

      expect(mine).not.toBe(dead);
      expect(theirs).toBe(mine);
      expect(opened).toHaveLength(2);
      await works(mine);
      await Promise.all([one.release(), two.release()]);

      // And the one that replaced it is the shared one from here on.
      const later = leases.lease(KEY, open);
      expect(await later.opened).toBe(mine);
      await later.release();
      expect(opened).toHaveLength(2);
    },
    E2E_BROWSER_OPEN_MS + E2E_TAB_OPEN_MS,
  );
});

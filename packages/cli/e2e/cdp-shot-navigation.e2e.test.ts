// `x shot`'s `goto` in a real Chrome while an earlier page is still loading. `Page.loadEventFired`
// names no document, so the one that page was owed came after the send and ended the wait: the shot
// was taken of a document still fetching its images. Skips with no Chrome, and refuses to skip under
// `E2E_BROWSER_REQUIRED=1`.
import { expect, test } from 'bun:test';
import type { SleepClock } from '@ultimat3/core';
import { findChrome } from '@ultimat3/scraping/cdp';
import { E2E_BROWSER_OPEN_MS } from '@ultimat3/testing';
import type { ShotSession } from '../src/browser-launcher-port';
import { cdpShotDriver } from '../src/cdp-shot-driver';

const clock: SleepClock = {
  now: () => new Date(),
  monotonic: () => performance.now(),
  // real-clock: the shot driver's waits are on Chrome's time, another process's.
  sleep: (ms) => Bun.sleep(ms),
};

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const TIMEOUT_MS = 20_000;

test.skipIf(chrome === undefined && !required)(
  'goto is done at the load of the page asked for, not of the one it left',
  async () => {
    if (chrome === undefined) expect.unreachable('E2E_BROWSER_REQUIRED=1 and no Chrome was found');
    // The page being left gets its last image once the next one is asked for, and loads then.
    const asked = Promise.withResolvers<void>();
    const html = (body: string) =>
      new Response(`<!doctype html>${body}`, { headers: { 'content-type': 'text/html' } });
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === '/old') return html('<p id="old">old</p><img src="/held.png" alt="">');
        if (pathname === '/held.png') await asked.promise;
        if (pathname === '/next') {
          asked.resolve();
          // real-clock: long enough for Chrome to load the page being left, behind this answer.
          await Bun.sleep(300);
          return html('<p id="next">next</p><img src="/late.png" alt="">');
        }
        // real-clock: the next page is on screen, and not loaded, for this long.
        if (pathname === '/late.png') await Bun.sleep(300);
        return new Response('', { status: 404 });
      },
    });
    let session: ShotSession | undefined;
    try {
      session = await cdpShotDriver({ executablePath: chrome }).open({
        name: 'x shot',
        rules: { allowHosts: ['localhost'] },
        clock,
        timeoutMs: TIMEOUT_MS,
      });
      const { page } = session;
      await page.evaluate(`location.href = 'http://localhost:${String(server.port)}/old'`);
      await page.waitFor('#old', { state: 'attached' });
      await page.goto(`http://localhost:${String(server.port)}/next`);
      const seen = 'document.querySelector("p")?.id + " " + document.readyState';
      expect(await page.evaluate(seen)).toBe('next complete');
      // A move within that document loads nothing: waited for, its load took the whole timeout.
      const moved = clock.monotonic();
      await page.goto(`http://localhost:${String(server.port)}/next#end`);
      expect(clock.monotonic() - moved).toBeLessThan(TIMEOUT_MS);
      expect(page.url()).toEndWith('/next#end');
    } finally {
      asked.resolve();
      server.stop(true);
      await session?.close();
    }
  },
  E2E_BROWSER_OPEN_MS + 5 * TIMEOUT_MS,
);

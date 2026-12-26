// A real outgoing add is held after the page read, not a fake channel or a delayed mount.
// Both router entry paths must repair the rendered role, without a read on unchanged joins.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from '@ultimat3/testing';
import { E2E_BROWSER_OPEN_MS, openE2eBrowser, openE2eBrowserIfAvailable } from '@ultimat3/testing';
import { channelJoinGapFixture } from './channel-join-gap-fixture';

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const TIMEOUT_MS = 45_000;

describe.skipIf(chrome === undefined && !required)('channel page position in Chrome', () => {
  let fixture: Awaited<ReturnType<typeof channelJoinGapFixture>> | undefined;
  let browser: E2eBrowser | undefined;
  beforeEach(async () => {
    fixture = await channelJoinGapFixture();
    browser = await (required ? openE2eBrowser() : openE2eBrowserIfAvailable());
    if (browser === undefined) expect.unreachable('Chrome is required for the channel gap proof');
  }, E2E_BROWSER_OPEN_MS + 60_000);
  afterEach(async () => {
    try {
      await browser?.close();
    } finally {
      await fixture?.close();
    }
  }, E2E_BROWSER_OPEN_MS);

  test(
    'capture precedes the state read, including a publish between them',
    async () => {
      const app = fixture ?? expect.unreachable('fixture did not open');
      const page = browser?.page ?? expect.unreachable('Chrome did not open');
      const gate = app.holdRead();
      const visiting = page.goto(`${app.base}/team`);
      await gate.captured;
      await app.changeRole('admin');
      gate.resume();
      await visiting;
      await page.waitFor(
        'window.__joinGap.gaps === 1 && window.__joinGap.rosters >= 2',
        'the capture-before-read gap',
      );
      expect(await page.evaluate('document.getElementById("role").textContent')).toBe('admin');
      expect(app.reads()).toBe(2);
      expect(await page.evaluate('window.__joinGap.errors')).toEqual([]);
    },
    TIMEOUT_MS,
  );

  for (const mode of ['visit', 'refresh'] as const) {
    test(
      `${mode}: a missed role change invalidates once, an unchanged join reads nothing`,
      async () => {
        const app = fixture ?? expect.unreachable('fixture did not open');
        const page = browser?.page ?? expect.unreachable('Chrome did not open');
        app.reset();
        await page.goto(`${app.base}/start`);
        await page.waitFor('window.__xNavigation !== undefined', 'the real client router');
        await page.evaluate('window.__sameDocument = true');

        // Refresh first needs a seated old island. Presence is a protocol completion barrier,
        // not a timeout hoping the initial add was processed.
        if (mode === 'refresh') {
          await page.evaluate('document.getElementById("team-link").click()');
          await page.waitFor(
            'window.__joinGap.rosters === 1 || window.__joinGap.errors.length > 0',
            'the initial channel join',
          );
          expect(await page.evaluate('window.__joinGap.errors')).toEqual([]);
          expect(app.reads()).toBe(1);
        }
        const before = app.reads();
        const mounted = Number(await page.evaluate('window.__joinGap.mounts'));
        const disposed = Number(await page.evaluate('window.__joinGap.disposals'));
        const drops = Number(
          await page.evaluate('window.__joinGap.sent.filter(f => f.op === "drop").length'),
        );
        await page.evaluate('window.__joinGap.hold = true');
        await page.evaluate(
          mode === 'visit'
            ? 'document.getElementById("team-link").click()'
            : 'window.__joinGap.refresh()',
        );
        await page.waitFor(
          'window.__joinGap.held !== null || window.__joinGap.errors.length > 0',
          'the actual outgoing channel add',
        );
        expect(await page.evaluate('window.__joinGap.errors')).toEqual([]);
        expect(app.reads()).toBe(before + 1);
        expect(await page.evaluate('document.getElementById("role").textContent')).toBe('member');
        expect(await page.evaluate('window.__joinGap.mounts')).toBe(mounted + 1);
        expect(await page.evaluate('window.__joinGap.disposals')).toBe(
          disposed + (mode === 'refresh' ? 1 : 0),
        );
        expect(
          await page.evaluate('window.__joinGap.sent.filter(f => f.op === "drop").length'),
        ).toBe(drops + (mode === 'refresh' ? 1 : 0));
        expect(await page.evaluate('typeof window.__joinGap.held.frame.target.eventPosition')).toBe(
          'string',
        );
        expect(
          await page.evaluate('window.__joinGap.held.frame.target.eventPosition.length > 0'),
        ).toBe(true);
        expect(await page.evaluate('window.__joinGap.held.frame.target.since === undefined')).toBe(
          true,
        );
        // No subscriber can receive this event: the held bytes have not left Chrome.
        await app.waitForDrop();
        expect(app.subscribers()).toBe(0);
        await app.changeRole('admin');
        expect(app.published()).toBe(1);
        await page.evaluate('window.__joinGap.release()');
        await page.waitFor(
          'document.getElementById("role")?.textContent === "admin" && window.__joinGap.rosters >= 2',
          'onGap to schedule a refresh and seat the replacement island',
        );
        expect(app.reads()).toBe(before + 2);
        expect(await page.evaluate('window.__joinGap.gaps')).toBe(1);
        expect(await page.evaluate('window.__joinGap.events')).toBe(0);
        expect(await page.evaluate('window.__sameDocument')).toBe(true);

        // A second held join, with no publish, must not buy a second page read.
        const reads = app.reads();
        const rosters = Number(await page.evaluate('window.__joinGap.rosters'));
        await page.evaluate('window.__joinGap.hold = true; window.__joinGap.refresh()');
        await page.waitFor('window.__joinGap.held !== null', 'an unchanged replacement add');
        expect(app.reads()).toBe(reads + 1);
        await page.evaluate('window.__joinGap.release()');
        await page.waitFor(
          `window.__joinGap.rosters === ${String(rosters + 1)}`,
          'the unchanged join roster',
        );
        // Drain browser tasks after the roster, including an unconditional post-join refresh.
        await page.evaluate(
          'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
        );
        expect(app.reads()).toBe(reads + 1);
        expect(await page.evaluate('window.__joinGap.gaps')).toBe(1);
        expect(await page.evaluate('window.__joinGap.intervals')).toEqual([]);
        expect(app.otherReads()).toEqual([]);
        expect(await page.evaluate('window.__joinGap.errors')).toEqual([]);
      },
      TIMEOUT_MS,
    );
  }
});

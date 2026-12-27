// `press()`, the tab's window and the console in a REAL browser: a key that types runs its default
// action, the way a keyboard does, a chord holds its modifiers, a punctuation key holds Shift where
// a US keyboard does, zoom is what the page lays out at, and the page's console errors are kept.
// Enter on a focused submit button submits its form; Tab moves focus. A `rawKeyDown` with no text
// raises no character event, so Enter submitted nothing — this file is that pin.
//
//   bun test ./packages/testing/src/cdp-e2e-page.e2e.test.ts
//
// Skips with no browser on the machine, and refuses to where `E2E_BROWSER_REQUIRED=1` promised one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from './cdp-browser';
import { E2E_BROWSER_OPEN_MS, openE2eBrowser } from './cdp-browser';

const FORM = `<!doctype html><html lang="en"><head><title>press</title></head><body><main>
<form id="f"><input name="q" aria-label="Query"><button type="submit" id="go">Go</button></form>
<button type="button" id="next">Next</button>
<script>
window.__submits = 0;
window.__shortcut = 0;
document.addEventListener('keydown', (event) => {
  if (event.ctrlKey && event.key === 'k') window.__shortcut += 1;
  window.__last = [event.key, event.code, event.shiftKey].join(' ');
});
document.getElementById('f').addEventListener('submit', (event) => {
  event.preventDefault();
  window.__submits += 1;
});
</script></main></body></html>`;

/** Served cross-site (`localhost` against the page's `127.0.0.1`): Chrome runs it out of process. */
const FRAME = `<!doctype html><html lang="en"><head><title>frame</title></head><body>
<script>console.error('frame broke'); parent.postMessage('logged', '*');</script></body></html>`;

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: (request) => {
    const { pathname } = new URL(request.url);
    const html = pathname === '/frame' ? FRAME : FORM;
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  },
});
const baseUrl = `http://127.0.0.1:${String(server.port)}/`;

const noBrowser =
  (await findChrome(process.env)) === undefined && process.env['E2E_BROWSER_REQUIRED'] !== '1';

describe.skipIf(noBrowser)('press() runs the default action of a real key', () => {
  let browser: E2eBrowser | undefined;

  beforeAll(async () => {
    browser = await openE2eBrowser();
  }, E2E_BROWSER_OPEN_MS);

  afterAll(async () => {
    await browser?.close();
    server.stop(true);
  }, E2E_BROWSER_OPEN_MS);

  const page = () => browser?.page ?? expect.unreachable('no browser');

  test(
    'Enter on a focused submit button submits its form',
    async () => {
      await page().goto(baseUrl);
      await page().evaluate(`document.getElementById('go').focus()`);
      await page().press('Enter');
      await page().waitFor('window.__submits === 1', 'the form to submit on Enter', 5_000);
      expect(await page().evaluate('window.__submits')).toBe(1);
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    'Tab moves focus to the next stop, and typed letters land in a focused field',
    async () => {
      await page().goto(baseUrl);
      await page().evaluate(`document.getElementById('go').focus()`);
      await page().press('Tab');
      expect(await page().evaluate('document.activeElement.id')).toBe('next');
      await page().evaluate(`document.querySelector('input').focus()`);
      await page().press('a');
      await page().press('7');
      expect(await page().evaluate(`document.querySelector('input').value`)).toBe('a7');
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    'Shift+Tab moves focus back, and Control+k reaches a keydown listener with ctrlKey',
    async () => {
      await page().goto(baseUrl);
      await page().evaluate(`document.getElementById('next').focus()`);
      await page().press('Shift+Tab');
      expect(await page().evaluate('document.activeElement.id')).toBe('go');
      await page().press('Control+k');
      expect(await page().evaluate('window.__shortcut')).toBe(1);
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    'a `?` reaches the page as a shortcut sheet reads it: key ?, code Slash, Shift held',
    async () => {
      await page().goto(baseUrl);
      await page().evaluate(`document.getElementById('next').focus()`);
      await page().press('?');
      expect(await page().evaluate('window.__last')).toBe('? Slash true');
      await page().press('Escape');
      expect(await page().evaluate('window.__last')).toBe('Escape Escape false');
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    'a read that throws says what Chrome says of it, at the line of the test that asked',
    async () => {
      await page().goto(baseUrl);
      const read = async (expression: string): Promise<Error> => {
        try {
          await page().evaluate(expression);
        } catch (error) {
          if (error instanceof Error) return error;
        }
        return expect.unreachable('the read must throw');
      };
      const gone = await read(`document.querySelector('#gone').textContent`);
      expect(gone.cause).toContain("Cannot read properties of null (reading 'textContent')");
      expect(gone.stack).toContain('cdp-e2e-page.e2e.test.ts');
      expect((await read('Promise.reject(new TypeError("late"))')).cause).toContain('late');
      expect((await read('(() => { throw "a word"; })()')).cause).toContain('a word');
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    'reload() keeps the hash a script set, and loads a new document',
    async () => {
      await page().goto(baseUrl);
      await page().evaluate(`location.hash = '#/projects/new'; window.__old = true`);
      await page().reload();
      expect(await page().evaluate('[location.hash, window.__old === undefined].join(" ")')).toBe(
        '#/projects/new true',
      );
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    'viewport() zoom lays the page out at fewer CSS px, and a plain viewport undoes it',
    async () => {
      await page().goto(baseUrl);
      await page().viewport?.({ width: 1280, height: 800, zoom: 2 });
      expect(await page().evaluate('[innerWidth, devicePixelRatio].join(" ")')).toBe('640 2');
      await page().viewport?.({ width: 1280, height: 800 });
      expect(await page().evaluate('innerWidth')).toBe(1280);
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    'the console keeps a console.error and an uncaught throw from the page',
    async () => {
      await page().goto(baseUrl);
      page().clearConsole?.();
      await page().evaluate(
        `addEventListener('error', () => { window.__thrown = true; }); console.error('broken', 2); setTimeout(() => { throw new Error('late'); })`,
      );
      // The page's own signal that the throw happened, then one round trip so its event is in.
      await page().waitFor('window.__thrown === true', 'the uncaught throw', 5_000);
      await page().evaluate('0');
      const seen = page().consoleMessages?.() ?? [];
      expect(seen[0]).toEqual({ level: 'error', text: 'broken 2', source: 'console' });
      expect(seen[1]?.source).toBe('exception');
      expect(seen[1]?.text).toContain('late');
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    'a console error in a cross-site iframe is the page’s console error',
    async () => {
      await page().goto(baseUrl);
      page().clearConsole?.();
      // The frame posts once it has logged; then one round trip so its console event is in.
      await page().evaluate(
        `addEventListener('message', () => { window.__frameLogged = true; }); document.body.insertAdjacentHTML('beforeend', '<iframe title="frame" src="http://localhost:' + location.port + '/frame"></iframe>')`,
      );
      await page().waitFor('window.__frameLogged === true', 'the cross-site frame to log', 10_000);
      await page().evaluate('0');
      const heard = (page().consoleMessages?.() ?? []).some((m) => m.text === 'frame broke');
      expect(heard).toBe(true);
    },
    E2E_BROWSER_OPEN_MS,
  );
});

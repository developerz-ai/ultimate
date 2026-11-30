// `NativePopover` in a real Chrome, on a page with no script at all: a press on the button opens
// the panel and moves focus into it, Escape closes it back onto the button, a press outside closes
// it, each `align` lines the panel up with that edge of its button, and a long panel scrolls inside
// the viewport. Skips with no Chrome, unless E2E_BROWSER_REQUIRED=1.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path API — nothing native joins paths.
import { join } from 'node:path';
import type { SleepClock } from '@ultimat3/core';
import { renderToHtml, stylesFor } from '@ultimat3/render/server';
import { findChrome } from '@ultimat3/scraping/cdp';
import { E2E_BROWSER_OPEN_MS } from '@ultimat3/testing';
import type { ShotSession } from '../src/browser-launcher-port';
import { cdpShotDriver } from '../src/cdp-shot-driver';

// After `@ultimat3/render/server`: its `.tsx` loader is what compiles the component below.
const { NativePopover } = await import('@ultimat3/ui');

interface Sass {
  compileString(source: string, options: { readonly url: URL }): { readonly css: string };
}
const sass = (await import(
  Bun.resolveSync('sass', join(import.meta.dir, '..', '..', 'render'))
)) as Sass;
const THEME = join(import.meta.dir, '..', '..', 'ui', 'src', 'tokens', 'theme.scss');

const clock: SleepClock = {
  now: () => new Date(),
  monotonic: () => performance.now(),
  // real-clock: the shot driver's waits are on Chrome's time, another process's.
  sleep: (ms) => Bun.sleep(ms),
};

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const SHOT_TIMEOUT_MS = 20_000;
const HOOK_TIMEOUT_MS = E2E_BROWSER_OPEN_MS + 12 * SHOT_TIMEOUT_MS;
const ROWS = Array.from({ length: 80 }, (_, i) => `<a href="/o/${String(i)}">Org ${String(i)}</a>`);

describe.skipIf(chrome === undefined && !required)('NativePopover, scriptless', () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  let session: ShotSession | undefined;
  const page = () => session?.page ?? expect.unreachable('the session never opened');
  const read = async (expression: string): Promise<unknown> =>
    JSON.parse(String(await page().evaluate(`JSON.stringify(${expression})`)));
  const isOpen = (id: string): Promise<unknown> =>
    read(`document.getElementById('${id}').matches(':popover-open')`);

  beforeAll(async () => {
    const one = (id: string, align: 'start' | 'end', children: string) =>
      renderToHtml(NativePopover({ id, align, trigger: id, label: id, children }));
    const markup = [
      await one('start', 'start', 'Only text'),
      await one('end', 'end', 'Only text'),
      await one('long', 'start', ROWS.join('')),
    ].join('');
    const theme = sass.compileString(await Bun.file(THEME).text(), {
      url: Bun.pathToFileURL(THEME),
    });
    const document = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>popover</title><style>${theme.css}\n${stylesFor('site')}</style></head><body>
<p id="outside">outside</p><div style="display:flex;gap:8rem;justify-content:center;padding-top:4rem">
${markup}</div></body></html>`;
    expect(document).not.toContain('<script');
    server = Bun.serve({
      port: 0,
      fetch: () => new Response(document, { headers: { 'content-type': 'text/html' } }),
    });
    if (chrome === undefined) expect.unreachable('E2E_BROWSER_REQUIRED=1 and no Chrome was found');
    session = await cdpShotDriver({
      executablePath: chrome,
      viewport: { width: 1024, height: 600 },
    }).open({
      name: 'ui native popover',
      rules: { allowHosts: ['localhost'] },
      clock,
      timeoutMs: SHOT_TIMEOUT_MS,
    });
    await page().goto(`http://localhost:${String(server.port)}/`);
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await session?.close();
    server?.stop(true);
  }, E2E_BROWSER_OPEN_MS);

  test(
    'a press opens it with focus inside, and Escape closes it back onto the button',
    async () => {
      expect(await isOpen('start')).toBe(false);
      await page().click('[popovertarget="start"]');
      expect(await isOpen('start')).toBe(true);
      expect(await read('document.activeElement.id')).toBe('start');
      await page().press('Escape');
      expect(await isOpen('start')).toBe(false);
      expect(await read("document.activeElement.getAttribute('popovertarget')")).toBe('start');
    },
    4 * SHOT_TIMEOUT_MS,
  );

  test(
    'a press outside closes it',
    async () => {
      await page().click('[popovertarget="start"]');
      expect(await isOpen('start')).toBe(true);
      await page().click('#outside');
      expect(await isOpen('start')).toBe(false);
    },
    4 * SHOT_TIMEOUT_MS,
  );

  test(
    'each align lines the panel up with that edge of its button, under it',
    async () => {
      const edges = async (id: string) => {
        await page().click(`[popovertarget="${id}"]`);
        const box = (await read(`(() => {
          const b = document.querySelector('[popovertarget="${id}"]').getBoundingClientRect();
          const p = document.getElementById('${id}').getBoundingClientRect();
          return { bl: b.left, br: b.right, bb: b.bottom, pl: p.left, pr: p.right, pt: p.top };
        })()`)) as Record<string, number>;
        await page().press('Escape');
        return box;
      };
      const start = await edges('start');
      expect(Math.abs((start['pl'] ?? 0) - (start['bl'] ?? 1))).toBeLessThan(1);
      expect(start['pt']).toBeGreaterThanOrEqual(start['bb'] ?? 0);
      const end = await edges('end');
      expect(Math.abs((end['pr'] ?? 0) - (end['br'] ?? 1))).toBeLessThan(1);
    },
    8 * SHOT_TIMEOUT_MS,
  );

  test(
    'a panel longer than the viewport stays inside it and scrolls',
    async () => {
      await page().click('[popovertarget="long"]');
      const box = (await read(`(() => {
        const p = document.getElementById('long');
        const r = p.getBoundingClientRect();
        return { bottom: r.bottom, scrolls: p.scrollHeight > p.clientHeight };
      })()`)) as { bottom: number; scrolls: boolean };
      expect(box.bottom).toBeLessThanOrEqual(600);
      expect(box.scrolls).toBe(true);
      await page().press('Escape');
    },
    4 * SHOT_TIMEOUT_MS,
  );
});

// The admin shell on a phone, in a real Chrome at 390×844: its menu bar is one row of one button,
// as tall on a screen with one line as on a long one. The shell is a grid at least as tall as the
// window, and a grid shares spare height between its rows unless told where to put it: the bar was
// 375 px on the short one and 53 on the long. Real CSS:
// the theme, the reset and the sheets the shell registers. Skips with no Chrome, unless
// E2E_BROWSER_REQUIRED=1.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path API — nothing native joins paths.
import { join } from 'node:path';
import type { AdminApp } from '@ultimat3/admin';
import type { SleepClock } from '@ultimat3/core';
import { database, memoryDriver } from '@ultimat3/entity';
import { registeredStylesheets, renderComponent } from '@ultimat3/render/server';
import { findChrome } from '@ultimat3/scraping/cdp';
import { DEFAULT_CDP_TIMEOUT_MS, E2E_BROWSER_OPEN_MS } from '@ultimat3/testing';
import type { ShotSession } from '../src/browser-launcher-port';
import { cdpShotDriver } from '../src/cdp-shot-driver';

const { AdminLayout, clearAdminMounts, defineAdmin } = await import('@ultimat3/admin');

const VIEWPORT = { width: 390, height: 844 } as const;
const UI = join(import.meta.dir, '..', '..', 'ui', 'src');
const LONG = 80;

interface SassApi {
  compileString(source: string, options: { readonly url: URL }): { readonly css: string };
}
const sass = (await import(
  Bun.resolveSync('sass', join(import.meta.dir, '..', '..', 'render'))
)) as SassApi;
const global = async (relative: string): Promise<string> => {
  const path = join(UI, relative);
  return sass.compileString(await Bun.file(path).text(), { url: Bun.pathToFileURL(path) }).css;
};

/** The shell around `lines` lines, as the server sends it. */
const screen = async (app: AdminApp, lines: number, css: string): Promise<string> => {
  const text = Array.from({ length: lines }, (_, i) => `Line ${String(i + 1)}`);
  const html = await renderComponent(
    () =>
      AdminLayout({
        app,
        nav: [],
        currentPath: '/admin',
        title: 'Orgs',
        children: text.join(' — '.repeat(12)),
      }),
    {},
    'admin-phone',
  );
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Admin</title>
<meta name="viewport" content="width=device-width"><style>${css}</style></head><body>${html}</body></html>`;
};

const clock: SleepClock = {
  now: () => new Date(),
  monotonic: () => performance.now(),
  // real-clock: the driver waits on Chrome, another process, which no fake timer moves.
  sleep: (ms) => Bun.sleep(ms),
};

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const HOOK_TIMEOUT_MS = E2E_BROWSER_OPEN_MS + 30_000 + 4 * DEFAULT_CDP_TIMEOUT_MS;

interface Measured {
  /** Heights, and where the screen under the bar starts, in CSS px. */
  readonly bar: number;
  readonly button: number;
  readonly main: number;
  readonly page: number;
}

// In file scope: a skipped file is evaluated too, and what it registers would stay for the next one.
afterAll(() => clearAdminMounts());

describe.skipIf(chrome === undefined && !required)('the admin shell at 390×844', () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  let session: ShotSession | undefined;

  const measure = async (lines: number): Promise<Measured> => {
    const page = session?.page ?? expect.unreachable('no browser session');
    await page.goto(`http://localhost:${String(server?.port)}/${String(lines)}`);
    const answer = await page.evaluate(`JSON.stringify((() => {
      const button = document.querySelector('button[popovertarget]');
      return {
        bar: button.parentElement.getBoundingClientRect().height,
        button: button.getBoundingClientRect().height,
        main: document.querySelector('main').getBoundingClientRect().top,
        page: document.documentElement.scrollHeight,
      };
    })())`);
    return JSON.parse(String(answer)) as Measured;
  };

  beforeAll(async () => {
    // Here and not at module scope: what a file declares there outlives it for the files after it.
    const app = defineAdmin({
      basePath: '/admin',
      entities: [],
      db: database({}, { driver: memoryDriver() }),
    });
    const css = [
      await global('tokens/theme.scss'),
      await global('tokens/reset.scss'),
      ...registeredStylesheets().map((sheet) => sheet.css),
    ].join('\n');
    server = Bun.serve({
      port: 0,
      fetch: async (request) =>
        new Response(await screen(app, Number(new URL(request.url).pathname.slice(1)), css), {
          headers: { 'content-type': 'text/html' },
        }),
    });
    if (chrome === undefined) expect.unreachable('E2E_BROWSER_REQUIRED=1 and no Chrome was found');
    session = await cdpShotDriver({ executablePath: chrome, viewport: VIEWPORT }).open({
      name: 'admin phone',
      rules: { allowHosts: ['localhost'] },
      clock,
      timeoutMs: DEFAULT_CDP_TIMEOUT_MS,
    });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await session?.close();
    server?.stop(true);
  }, E2E_BROWSER_OPEN_MS);

  test(
    'the menu bar is as tall on a short screen as on a long one, and the screen starts under it',
    async () => {
      const short = await measure(1);
      const long = await measure(LONG);
      // The two cases are the two cases: one screen fills the window by itself, one does not.
      expect(short.page).toBe(VIEWPORT.height);
      expect(long.page).toBeGreaterThan(VIEWPORT.height);
      expect(short.bar).toBe(long.bar);
      expect(short.main).toBe(short.bar);
      // A touch target and the bar's own padding, never a band.
      expect(short.button).toBeGreaterThanOrEqual(44);
      expect(short.bar - short.button).toBeLessThan(20);
    },
    HOOK_TIMEOUT_MS,
  );
});

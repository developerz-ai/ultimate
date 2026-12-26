// `Menu` and `Combobox` in a real Chrome, before script and after it. With no script a menu of
// links and posts opens, takes focus, posts and closes by the browser alone, and a Combobox posts
// what was typed. Mounted, the menu has its roles, arrows and typeahead; the Combobox is an ARIA
// combobox whose typed text, caret and box survive the upgrade.
// Skips with no Chrome, unless E2E_BROWSER_REQUIRED=1.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path API — nothing native joins paths.
import { join } from 'node:path';
import type { SleepClock } from '@ultimat3/core';
import { renderToHtml, stylesFor } from '@ultimat3/render/server';
import { findChrome } from '@ultimat3/scraping/cdp';
import { E2E_BROWSER_OPEN_MS } from '@ultimat3/testing';
import type { ShotSession } from '../src/browser-launcher-port';
import { cdpShotDriver } from '../src/cdp-shot-driver';
import { buildIslands } from '../src/island-bundle';
import type { FixtureApp } from '../src/templates/island-fixture';
import { fixtureAppRoot } from '../src/templates/island-fixture';

// After `@ultimat3/render/server`: its `.tsx` loader is what compiles the components below.
const { Button, Combobox, Menu } = await import('@ultimat3/ui');

const FILE = 'apps/web/site/menu-combobox.island.tsx';
const CITIES = [
  { value: 'Berlin', hint: 'Germany' },
  { value: 'Bern', hint: 'Switzerland' },
  { value: 'Oslo' },
];
const ITEMS = [
  { id: 'edit', label: 'Edit', href: '#edit' },
  { id: 'copy', label: 'Duplicate', action: '/post', fields: { id: '7' } },
  { id: 'old', label: 'Archive', href: '#old', disabled: true },
  { id: 'rm', label: 'Delete', action: '/post', fields: { id: '8' }, destructive: true },
];

/** The same markup the server rendered, mounted over it: an island replaces its shell. */
const ISLAND = `import {
  createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup,
  runWithOwner, untrack, useContext,
} from 'solid-js';
import { render } from '@solidjs/web';
import { Button, Combobox, Menu, setSolidRuntime } from '@ultimat3/ui';

export function mount(el: HTMLElement): void {
  setSolidRuntime({ createContext, useContext, createSignal, createMemo, createEffect, onCleanup, createRoot, getOwner, runWithOwner, untrack });
  el.textContent = '';
  render(() => <>
    <Menu label="Post actions" items={${JSON.stringify(ITEMS)}}
      trigger={(control) => <Button {...control}>Actions</Button>} />
    <button type="button" id="after">After</button>
    <form method="post" action="/post" id="search">
      <label for="city">City</label>
      <Combobox id="city" name="city" options={${JSON.stringify(CITIES)}}
        onFilter={(query) => window.__filtered.push(query)} />
      <button type="submit" id="send">Send</button><button type="reset" id="reset">Reset</button>
    </form>
  </>, el);
}
`;

const clock: SleepClock = {
  now: () => new Date(),
  monotonic: () => performance.now(),
  // real-clock: the shot driver's waits are on Chrome's time, another process's.
  sleep: (ms) => Bun.sleep(ms),
};

interface Sass {
  compileString(source: string, options: { readonly url: URL }): { readonly css: string };
}
const sass = (await import(
  Bun.resolveSync('sass', join(import.meta.dir, '..', '..', 'render'))
)) as Sass;
const THEME = join(import.meta.dir, '..', '..', 'ui', 'src', 'global.scss');

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const SHOT_TIMEOUT_MS = 20_000;
const HOOK_TIMEOUT_MS = E2E_BROWSER_OPEN_MS + 30_000 + 12 * SHOT_TIMEOUT_MS;
const TRIGGER = 'button[popovertarget]';

/** What each form post carried, as the server read it. */
const posted: string[] = [];

describe.skipIf(chrome === undefined && !required)('Menu and Combobox', () => {
  let app: FixtureApp | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let session: ShotSession | undefined;
  const page = () => session?.page ?? expect.unreachable('the session never opened');
  const read = async (expression: string): Promise<unknown> =>
    JSON.parse(String(await page().evaluate(`JSON.stringify(${expression} ?? null)`)));
  const go = async (path: '/' | '/js'): Promise<void> => {
    await page().goto(`http://localhost:${String(server?.port)}${path}`);
    if (path === '/js') await page().waitFor('[role="combobox"]', { state: 'attached' });
  };
  const isOpen = (): Promise<unknown> => read(`document.querySelector(':popover-open') !== null`);
  const focused = (): Promise<unknown> => read('document.activeElement.textContent');
  const field = (): Promise<unknown> => read(`document.getElementById('city').value`);
  const rows = (): Promise<unknown> =>
    read(`[...document.querySelectorAll('[role="listbox"]:not([hidden]) [role="option"]')]
      .map((row) => row.firstElementChild.textContent)`);
  const postOf = async (submit: () => Promise<void>): Promise<string | undefined> => {
    const before = posted.length;
    await submit();
    await page().waitFor('#posted', { state: 'attached' });
    return posted[before];
  };

  beforeAll(async () => {
    app = await fixtureAppRoot('ui-menu-combobox', [{ path: FILE, contents: ISLAND }]);
    const bundle = await buildIslands(app.path, { only: FILE, development: true });
    const chunk = bundle.chunks[0] ?? expect.unreachable(`no chunk was built for ${FILE}`);
    const menu = await renderToHtml(
      Menu({
        label: 'Post actions',
        items: ITEMS,
        trigger: (control) => Button({ ...control, children: 'Actions' }),
      }),
    );
    const combobox = await renderToHtml(Combobox({ id: 'city', name: 'city', options: CITIES }));
    const shell = `${menu}<button type="button" id="after">After</button>
<form method="post" action="/post" id="search"><label for="city">City</label>${combobox}
<button type="submit" id="send">Send</button><button type="reset" id="reset">Reset</button></form>`;
    const theme = sass.compileString(await Bun.file(THEME).text(), {
      url: Bun.pathToFileURL(THEME),
    });
    const script = `<script type="module">
window.__errors = []; window.__filtered = []; window.__heard = [];
const warn = console.warn.bind(console);
console.warn = (...args) => { window.__errors.push(args.map(String).join(' ')); warn(...args); };
addEventListener('error', (event) => window.__errors.push(String(event.message)));
for (const type of ['input', 'change']) addEventListener(type, () => window.__heard.push(type));
import(${JSON.stringify(chunk.url)}).then((island) => island.mount(document.getElementById('root')))
  .catch((error) => window.__errors.push(String(error)));
</script>`;
    const documentOf = (js: boolean): string => `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>menu</title>
<style>${theme.css}\n${stylesFor('site')}</style></head><body><div id="root">${shell}</div>
<p id="outside" style="margin-block-start:20rem">outside</p>${js ? script : ''}</body></html>`;
    expect(documentOf(false)).not.toContain('<script');
    server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        const asset = bundle.assetAt(url.pathname);
        if (asset !== undefined) {
          return new Response(asset.code, { headers: { 'content-type': 'text/javascript' } });
        }
        const headers = { 'content-type': 'text/html' };
        if (url.pathname === '/post') {
          posted.push(new URLSearchParams((await request.formData()) as never).toString());
          return new Response('<p id="posted">ok</p>', { headers });
        }
        return new Response(documentOf(url.pathname === '/js'), { headers });
      },
    });
    if (chrome === undefined) expect.unreachable('E2E_BROWSER_REQUIRED=1 and no Chrome was found');
    session = await cdpShotDriver({
      executablePath: chrome,
      viewport: { width: 390, height: 700 },
    }).open({
      name: 'ui menu combobox',
      rules: { allowHosts: ['localhost'] },
      clock,
      timeoutMs: SHOT_TIMEOUT_MS,
    });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await session?.close();
    server?.stop(true);
    app?.[Symbol.dispose]();
  }, E2E_BROWSER_OPEN_MS);

  test(
    'no script: the menu opens onto its first entry, Escape hands focus back, a press outside closes',
    async () => {
      await go('/');
      expect(await isOpen()).toBe(false);
      await page().focus(TRIGGER);
      await page().press('Enter');
      expect(await isOpen()).toBe(true);
      expect(await focused()).toBe('Edit');
      await page().press('Tab');
      expect(await focused()).toBe('Duplicate');
      await page().press('Escape');
      expect(await isOpen()).toBe(false);
      expect(await focused()).toBe('Actions');
      await page().click(TRIGGER);
      await page().click('#outside');
      expect(await isOpen()).toBe(false);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'no script: an entry posts its own fields, and every entry is a full touch target',
    async () => {
      await go('/');
      await page().click(TRIGGER);
      const small =
        await read(`[...document.querySelectorAll(':popover-open a, :popover-open button')]
        .map((el) => el.getBoundingClientRect().height).filter((height) => height < 44)`);
      expect(small).toEqual([]);
      expect(await postOf(() => page().click(':popover-open form:last-child button'))).toBe('id=8');
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'no script: the Combobox posts what was typed, an option or not',
    async () => {
      await go('/');
      await page().type('#city', 'Atlantis');
      expect(await postOf(() => page().click('#send'))).toBe('city=Atlantis');
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'mounting moves nothing: the trigger and the field keep their boxes',
    async () => {
      const boxes = (): Promise<unknown> =>
        read(`['${TRIGGER}', '#city', '#send'].map((selector) => {
          const box = document.querySelector(selector).getBoundingClientRect();
          return [box.left, box.top, box.width, box.height].map(Math.round);
        })`);
      await go('/');
      const server = await boxes();
      await go('/js');
      expect(await boxes()).toEqual(server);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'mounted: menu roles, arrows past a disabled entry, typeahead, and Tab closing past the trigger',
    async () => {
      await go('/js');
      await page().click(TRIGGER);
      const [menu] = await page().accessibility(':popover-open');
      expect([menu?.role, menu?.name]).toEqual(['menu', 'Post actions']);
      const [entry] = await page().accessibility(':popover-open form button');
      expect([entry?.role, entry?.name]).toEqual(['menuitem', 'Duplicate']);
      await page().press('ArrowDown');
      await page().press('ArrowDown');
      expect(await focused()).toBe('Delete');
      await page().press('e');
      expect(await focused()).toBe('Edit');
      await page().press('Tab');
      expect(await isOpen()).toBe(false);
      expect(await focused()).toBe('After');
      expect(await read('window.__errors')).toEqual([]);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'mounted: choosing an entry closes the menu, and a post still posts',
    async () => {
      await go('/js');
      await page().click(TRIGGER);
      await page().click(':popover-open a');
      expect(await isOpen()).toBe(false);
      await page().click(TRIGGER);
      expect(await postOf(() => page().click(':popover-open form button'))).toBe('id=7');
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'mounted: typing keeps its text and narrows the list; a pick is heard and posted',
    async () => {
      await go('/js');
      await page().type('#city', 'ber');
      // Opening the list rewrites the input's attributes, and once put the prop back over the text.
      expect(await field()).toBe('ber');
      expect(await rows()).toEqual(['Berlin', 'Bern']);
      const [node] = await page().accessibility('#city');
      expect([node?.role, node?.name]).toEqual(['combobox', 'City']);
      await page().press('ArrowDown');
      await page().press('ArrowDown');
      await page().press('Enter');
      expect(await field()).toBe('Bern');
      expect(await rows()).toEqual([]);
      expect(await read('window.__heard.slice(-2)')).toEqual(['input', 'change']);
      expect(await read('window.__filtered.at(-1)')).toBe('Bern');
      expect(await read('window.__errors')).toEqual([]);
      expect(await postOf(() => page().press('Enter'))).toBe('city=Bern');
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'mounted: Enter with no row active submits the typed text, and a reset stays reset',
    async () => {
      await go('/js');
      const status = (): Promise<unknown> =>
        read(`document.querySelector('#search [role="status"]').textContent`);
      const untouched = await status();
      await page().type('#city', 'ber');
      await page().press('Escape');
      expect(await rows()).toEqual([]);
      await page().type('#city', 'zz');
      expect(await status()).not.toBe(untouched);
      await page().click('#reset');
      // A component answers a reset a task later, when no listener can cancel it any more.
      await page().evaluate('new Promise((done) => setTimeout(done))');
      // Unheard, "nothing matched" stayed on screen under an empty field.
      expect(await status()).toBe(untouched);
      expect(await field()).toBe('');
      await page().click('#city');
      expect(await field()).toBe('');
      expect(await rows()).toEqual(['Berlin', 'Bern', 'Oslo']);
      await page().type('#city', 'Atlantis');
      expect(await postOf(() => page().press('Enter'))).toBe('city=Atlantis');
    },
    HOOK_TIMEOUT_MS,
  );
});

// `SearchableSelect` in a real Chrome, a pick made in the server's `<select>` before the island
// mounts: the combobox that replaces it shows it, posts it, and the caller hears it once. A select
// nobody touched sends nothing, before the mount as after it.
// Skips with no Chrome, unless E2E_BROWSER_REQUIRED=1.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { SleepClock } from '@ultimat3/core';
import { hydrateRuntime } from '@ultimat3/render';
import { renderToHtml } from '@ultimat3/render/server';
import { findChrome } from '@ultimat3/scraping/cdp';
import { E2E_BROWSER_OPEN_MS } from '@ultimat3/testing';
import type { ShotSession } from '../src/browser-launcher-port';
import { cdpShotDriver } from '../src/cdp-shot-driver';
import { buildIslands } from '../src/island-bundle';
import type { FixtureApp } from '../src/templates/island-fixture';
import { fixtureAppRoot } from '../src/templates/island-fixture';

// After `@ultimat3/render/server`: its `.tsx` loader is what compiles the component below.
const { SearchableSelect } = await import('@ultimat3/ui');

const FILE = 'apps/web/site/zone-mount.island.tsx';
const OPTIONS = [
  { value: 'utc', label: 'UTC' },
  { value: 'cet', label: 'Berlin' },
  { value: 'jst', label: 'Tokyo' },
];
const VIEWS = {
  one: { name: 'tz', id: 'tz', options: OPTIONS, value: 'utc' },
  bare: { name: 'tz', id: 'tz', options: OPTIONS, required: true },
  many: { name: 'tz', id: 'tz', options: OPTIONS, multiple: true as const, value: ['utc'] },
  /** Given against the list's order. */
  pair: { name: 'tz', id: 'tz', options: OPTIONS, multiple: true as const, value: ['jst', 'utc'] },
};
type View = keyof typeof VIEWS;

const RUNTIME =
  'createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup, runWithOwner, untrack, useContext';
const ISLAND = `import { ${RUNTIME} } from 'solid-js';
import { render } from '@solidjs/web';
import { mountOver } from '@ultimat3/render/client';
import { SearchableSelect, setSolidRuntime } from '@ultimat3/ui';
const VIEWS = ${JSON.stringify(VIEWS)};
export function mount(el: HTMLElement, props: { view: keyof typeof VIEWS }): () => void {
  setSolidRuntime({ ${RUNTIME} });
  return mountOver(el, (root) => render(() => (
    <SearchableSelect {...VIEWS[props.view]} onChange={(v: unknown) => Reflect.get(window, '__heard').push(v)} />
  ), root));
}
`;

const clock: SleepClock = {
  now: () => new Date(),
  monotonic: () => performance.now(),
  // real-clock: the shot driver's waits are on Chrome's time, another process's.
  sleep: (ms) => Bun.sleep(ms),
};
const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const SHOT_TIMEOUT_MS = 20_000;
const HOOK_TIMEOUT_MS = E2E_BROWSER_OPEN_MS + 30_000 + 6 * SHOT_TIMEOUT_MS;

describe.skipIf(chrome === undefined && !required)('SearchableSelect, picked before mount', () => {
  let app: FixtureApp | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let session: ShotSession | undefined;
  /** The chunk answers only once this resolves: the visitor always gets there first. */
  let release = (): void => {};
  let gate: Promise<void> = Promise.resolve();
  const page = () => session?.page ?? expect.unreachable('the session never opened');
  const read = async (expression: string): Promise<unknown> =>
    JSON.parse(String(await page().evaluate(`JSON.stringify(${expression} ?? null)`)));
  const posts = (): Promise<unknown> =>
    read(`new FormData(document.querySelector('form')).getAll('tz')`);

  const visit = async (view: View): Promise<void> => {
    gate = new Promise((resolve) => {
      release = resolve;
    });
    await page().goto(`http://localhost:${String(server?.port)}/${view}`);
  };
  const mounted = async (): Promise<void> => {
    release();
    await page().waitFor('[data-mounted="true"] [role="combobox"]', { state: 'attached' });
    await page().evaluate(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))',
    );
    expect(await read('window.__errors')).toEqual([]);
  };

  beforeAll(async () => {
    app = await fixtureAppRoot('ui-searchable-mount', [{ path: FILE, contents: ISLAND }]);
    const bundle = await buildIslands(app.path, { only: FILE, development: true });
    const chunk = bundle.chunks[0] ?? expect.unreachable(`no chunk was built for ${FILE}`);
    const runtime = hydrateRuntime([{ islandId: 'z-1', strategy: 'visible', entry: chunk.url }]);
    const shells = new Map<string, string>();
    for (const [view, props] of Object.entries(VIEWS)) {
      shells.set(view, await renderToHtml(SearchableSelect(props)));
    }
    server = Bun.serve({
      port: 0,
      idleTimeout: 60,
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        const asset = bundle.assetAt(pathname);
        if (asset !== undefined) {
          await gate;
          return new Response(asset.code, {
            headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store' },
          });
        }
        const view = pathname.slice(1);
        const shell = shells.get(view);
        if (shell === undefined) return new Response('', { status: 404 });
        return new Response(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${view}</title><script>
window.__heard = []; window.__errors = [];
addEventListener('error', (event) => __errors.push(String(event.message)));
</script></head><body><form><label for="tz">Zone</label><div data-x-island="z-1" data-x-hydrate="visible" data-x-entry="${chunk.url}">${shell}<script type="application/json" data-x-props="z-1">{"view":"${view}"}</script></div></form>${runtime}</body></html>`,
          { headers: { 'content-type': 'text/html' } },
        );
      },
    });
    if (chrome === undefined) expect.unreachable('E2E_BROWSER_REQUIRED=1 and no Chrome was found');
    session = await cdpShotDriver({ executablePath: chrome }).open({
      name: 'ui searchable select mount',
      rules: { allowHosts: ['localhost'] },
      clock,
      timeoutMs: SHOT_TIMEOUT_MS,
    });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    release();
    await session?.close();
    server?.stop(true);
    app?.[Symbol.dispose]();
  }, E2E_BROWSER_OPEN_MS);

  test(
    'one pick: the field shows it with focus kept, the form posts it, `onChange` hears it once',
    async () => {
      await visit('one');
      await page().focus('select');
      await page().press('ArrowDown');
      expect(await posts()).toEqual(['cet']);
      await mounted();
      expect(await read(`document.querySelector('[role="combobox"]').value`)).toBe('Berlin');
      expect(await read(`document.activeElement.getAttribute('role')`)).toBe('combobox');
      expect(await posts()).toEqual(['cet']);
      expect(await read('window.__heard')).toEqual(['cet']);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'several picks survive together',
    async () => {
      await visit('many');
      // Real keys: a script that sets `selected` is nobody's pick.
      await page().focus('select');
      await page().press('Shift+ArrowDown');
      expect(await posts()).toEqual(['utc', 'cet']);
      await mounted();
      expect(await posts()).toEqual(['utc', 'cet']);
      expect(await read('window.__heard')).toEqual([['utc', 'cet']]);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'several are sent in the list’s order: before the mount, after it, picked again, and after a reset',
    async () => {
      await visit('pair');
      const pair = ['utc', 'jst'];
      expect(await posts()).toEqual(pair);
      await mounted();
      expect(await posts()).toEqual(pair);
      await page().focus('[role="combobox"]');
      for (const key of ['Backspace', 'Backspace']) await page().press(key);
      expect(await posts()).toEqual([]);
      for (const typed of ['Tok', 'Ber', 'UTC']) {
        await page().type('[role="combobox"]', typed);
        await page().press('Enter');
      }
      expect(await posts()).toEqual(['utc', 'cet', 'jst']);
      expect(
        await read(`(() => {
          const form = document.querySelector('form');
          form.reset();
          return new FormData(form).getAll('tz');
        })()`),
      ).toEqual(pair);
      expect(await read('window.__errors')).toEqual([]);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'an untouched select sends nothing, and a required one refuses the submit, before the mount as after',
    async () => {
      await visit('bare');
      const state = async () => [
        await posts(),
        await read(`document.querySelector('form').checkValidity()`),
      ];
      expect(await state()).toEqual([[], false]);
      await mounted();
      expect(await state()).toEqual([[], false]);
      expect(await read('window.__heard')).toEqual([]);
    },
    HOOK_TIMEOUT_MS,
  );
});

// `@ultimat3/ui`'s open layers in a real Chrome, by real key presses: one Escape closes the
// innermost and nothing around it, whoever holds that one open; a `Dialog` or `Drawer` whose owner
// refuses to close stays, past the Escape Chrome lets no page refuse; and the command palette's
// arrows name the row Enter will run. Skips with no Chrome, unless E2E_BROWSER_REQUIRED=1.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from '@ultimat3/testing';
import {
  DEFAULT_CDP_TIMEOUT_MS,
  E2E_BROWSER_OPEN_MS,
  openE2eBrowser,
  openE2eBrowserIfAvailable,
} from '@ultimat3/testing';
import { buildIslands } from '../src/island-bundle';
import type { FixtureApp } from '../src/templates/island-fixture';
import { fixtureAppRoot } from '../src/templates/island-fixture';

const FILE = 'apps/web/site/layers.island.tsx';

const ISLAND = `import {
  createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup,
  runWithOwner, untrack, useContext,
} from 'solid-js';
import { render } from '@solidjs/web';
import {
  CommandPalette, ConfirmDialog, Dialog, Drawer, Menu, NativePopover, Popover, SearchableSelect,
  setSolidRuntime, UiProvider, useCommandPalette,
} from '@ultimat3/ui';

const COMMANDS = Array.from({ length: 30 }, (_, n) => ({
  id: 'go to ' + n, label: 'Command ' + n, hint: '', group: n < 10 ? undefined : 'Group ' + (n % 2 === 0),
}));

function Page() {
  const page = window as unknown as Record<string, unknown>;
  page['__ran'] = [];
  const [panel, setPanel] = createSignal(false);
  page['__setPanel'] = setPanel;
  const [menu, setMenu] = createSignal(false);
  const [account, setAccount] = createSignal(false);
  const [edit, setEdit] = createSignal(false);
  const [dialog, setDialog] = createSignal(false);
  const [drawer, setDrawer] = createSignal(false);
  const [help, setHelp] = createSignal(false);
  // While it is busy its owner refuses to close, as an upload under way does.
  page['__busy'] = true;
  page['__asked'] = 0;
  const unlessBusy = (set: (open: boolean) => void) => () => {
    page['__asked'] = Number(page['__asked']) + 1;
    if (page['__busy'] !== true) set(false);
  };
  const palette = useCommandPalette({
    label: 'Commands',
    items: COMMANDS,
    onRun: (item) => (page['__ran'] as string[]).push(item.label),
  });
  return (
    <UiProvider locale="en">
      <Popover open={panel()} onOpenChange={setPanel} label="Filters"
        trigger={(control) => <button type="button" id="filters" aria-expanded={control['aria-expanded']} onClick={() => setPanel(!panel())}>Filters</button>}>
        <button type="button" id="edit" onClick={() => setEdit(true)}>Edit</button>
        <button type="button" id="ask" commandfor="beside" command="show-modal">Delete</button>
        <button type="button" id="tip" popovertarget="tip-text">Tip</button>
        <button type="button" id="pin" popovertarget="pin-text">Pin</button>
        <SearchableSelect name="zone" aria-label="Zone" options={[{ value: 'utc', label: 'UTC' }, { value: 'cet', label: 'CET' }]} />
        <Menu label="More" open={menu()} onOpenChange={setMenu}
          trigger={() => <button type="button" id="more" onClick={() => setMenu(!menu())}>More</button>}
          items={[{ id: 'a', label: 'Alpha', onSelect: () => undefined }]} />
        <NativePopover id="hint" trigger="Hint" label="Hint">A hint</NativePopover>
        <ConfirmDialog id="confirm" title="Clear them?" consequence="Every filter goes." confirmLabel="Clear"
          trigger="Clear" onConfirm={() => Promise.resolve(undefined)} />
        <Dialog open={edit()} title="Edit" onClose={() => setEdit(false)}><p id="edit-body">Edit</p></Dialog>
      </Popover>
      <ConfirmDialog id="beside" title="Delete it?" consequence="It is gone." confirmLabel="Delete"
        trigger="Delete" onConfirm={() => Promise.resolve(undefined)} />
      <div id="tip-text" popover="auto" tabindex={-1} autofocus>A tip</div>
      <div id="pin-text" popover="manual" tabindex={-1} autofocus>Stays</div>
      <div id="nav" popover="auto"><a id="nav-link" href="#nav">Home</a>
        <Popover open={account()} onOpenChange={setAccount} label="Account"
          trigger={() => <button type="button" id="account" onClick={() => setAccount(true)}>Account</button>}><p id="account-text">You</p></Popover>
      </div>
      <button type="button" id="open-dialog" onClick={() => setDialog(true)}>Upload</button>
      <Dialog open={dialog()} title="Upload" onClose={unlessBusy(setDialog)} class="busy-dialog">
        <input id="dialog-name" aria-label="Name" /><input type="file" id="dialog-file" aria-label="File" />
        <Popover open={help()} onOpenChange={setHelp} label="Help"
          trigger={() => <button type="button" id="help" onClick={() => setHelp(true)}>Help</button>}><p id="help-text">Help</p></Popover>
      </Dialog>
      <button type="button" id="open-drawer" onClick={() => setDrawer(true)}>Comments</button>
      <Drawer open={drawer()} title="Comments" onClose={unlessBusy(setDrawer)} class="busy-drawer">
        <input id="drawer-name" aria-label="Name" /><input type="file" id="drawer-file" aria-label="File" />
      </Drawer>
      <button type="button" id="commands" onClick={palette.show}>Commands</button>
      <CommandPalette {...palette.props} labels={{
        title: 'Commands', filterLabel: 'Find a command', filterPlaceholder: 'Find', emptyText: 'None', escHint: 'Esc',
      }} />
    </UiProvider>
  );
}

export function mount(el: HTMLElement): void {
  setSolidRuntime({ createContext, useContext, createSignal, createMemo, createEffect, onCleanup, createRoot, getOwner, runWithOwner, untrack });
  render(() => <Page />, el);
}
`;

/**
 * No stylesheet of the page's own. The palette gets a list with a height, so it scrolls, and lies
 * over the button that opens it, so the pointer that pressed that rests on a row.
 */
const documentFor = (url: string): string => `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><title>layers</title>
<style>[role="listbox"] { max-block-size: 120px; overflow-y: auto }
#commands { position: fixed; inset-block-start: 100px; inset-inline-start: 20px }
dialog[aria-label="Commands"][open] { position: fixed; inset: 0 auto auto 0; margin: 0; padding: 0 }</style><script>
window.__errors = [];
addEventListener('error', (event) => window.__errors.push(String(event.message)));
addEventListener('unhandledrejection', (event) => window.__errors.push(String(event.reason)));
</script></head><body><div id="root"></div><script type="module">
import(${JSON.stringify(url)})
  .then((island) => island.mount(document.getElementById('root'), {}))
  .catch((error) => window.__errors.push(String(error && error.stack ? error.stack : error)))
  .finally(() => { window.__done = true; });
</script></body></html>`;

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';

const BUILD_MS = 30_000;
const STEP_MS = 20_000;
const HOOK_TIMEOUT_MS = E2E_BROWSER_OPEN_MS + BUILD_MS + STEP_MS + 3 * DEFAULT_CDP_TIMEOUT_MS;

/** Two frames: Solid has drawn, and a `close` the browser queued has been heard. */
const SETTLED = `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done))))`;

describe.skipIf(chrome === undefined && !required)('open layers in a browser', () => {
  let app: FixtureApp | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let browser: E2eBrowser | undefined;

  const page = () => browser?.page ?? expect.unreachable('no browser session');
  const read = async (expression: string): Promise<unknown> =>
    JSON.parse(String(await page().evaluate(`JSON.stringify(${expression} ?? null)`)));
  const settled = (): Promise<unknown> => page().evaluate(SETTLED);
  const press = async (chord: string): Promise<void> => {
    await page().press(chord);
    await settled();
  };
  /** A pointer's click, which is what gives a page the right to refuse one Escape. */
  const click = async (selector: string): Promise<void> => {
    await page().pointerClick(selector);
    await settled();
  };
  const POPOVER = `document.querySelector('[role="dialog"][aria-label="Filters"]') !== null`;

  beforeAll(async () => {
    app = await fixtureAppRoot('ui-layers', [{ path: FILE, contents: ISLAND }]);
    const bundle = await buildIslands(app.path, { only: FILE });
    const chunk = bundle.chunks[0] ?? expect.unreachable(`no chunk was built for ${FILE}`);
    server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const asset = bundle.assetAt(new URL(request.url).pathname);
        return asset === undefined
          ? new Response(documentFor(chunk.url), { headers: { 'content-type': 'text/html' } })
          : new Response(asset.code, { headers: { 'content-type': 'text/javascript' } });
      },
    });
    browser = required ? await openE2eBrowser() : await openE2eBrowserIfAvailable();
    await page().goto(`http://localhost:${String(server.port)}/`);
    await page().waitFor('window.__done === true', 'the island to mount', STEP_MS);
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
    app?.[Symbol.dispose]();
  }, E2E_BROWSER_OPEN_MS);

  test(
    'mounting threw nothing',
    async () => {
      expect(await read('window.__errors')).toEqual([]);
    },
    STEP_MS,
  );

  for (const [name, open, isOpen] of [
    ['a Menu', '#more', `document.querySelector('[role="menu"]') !== null`],
    [
      'a SearchableSelect',
      '[role="combobox"]',
      `!document.querySelector('[role="listbox"]').hidden`,
    ],
    [
      'a NativePopover',
      '[popovertarget="hint"]',
      `document.getElementById('hint').matches(':popover-open')`,
    ],
    [
      'a native popover beside it, opened from it,',
      '#tip',
      `document.getElementById('tip-text').matches(':popover-open')`,
    ],
    ['a ConfirmDialog', '[commandfor="confirm"]', `document.getElementById('confirm').open`],
    ['a Dialog', '#edit', `document.getElementById('edit-body').closest('dialog').open`],
  ] as const) {
    test(
      `${name} in a Popover: one Escape closes it, the next closes the Popover`,
      async () => {
        await click('#filters');
        await click(open);
        expect(await read(`[${POPOVER}, ${isOpen}]`)).toEqual([true, true]);
        await press('Escape');
        expect(await read(`[${POPOVER}, ${isOpen}]`)).toEqual([true, false]);
        await press('Escape');
        expect(await read(POPOVER)).toBe(false);
        expect(await read('document.activeElement.id')).toBe('filters');
      },
      STEP_MS * 2,
    );
  }

  test(
    'a native popover opened over a Popover closes first with the focus nowhere; one no Escape closes, never',
    async () => {
      const shown = (id: string): string =>
        `document.getElementById('${id}').matches(':popover-open')`;
      const state = `[${POPOVER}, ${shown('tip-text')}, ${shown('pin-text')}]`;
      await click('#filters');
      await click('#tip');
      await page().evaluate('document.activeElement.blur()');
      expect(await read(state)).toEqual([true, true, false]);
      await press('Escape');
      expect(await read(state)).toEqual([true, false, false]);
      // `popover="manual"` hears no Escape, though the reader is in it: the key is the Popover's.
      await click('#pin');
      expect(await read('document.activeElement.id')).toBe('pin-text');
      await press('Escape');
      expect(await read(state)).toEqual([false, false, true]);
      await page().evaluate(`document.getElementById('pin-text').hidePopover()`);
    },
    STEP_MS * 2,
  );

  test(
    'a native popover open before a Popover closes first while the reader is in it',
    async () => {
      const state = `[${POPOVER}, document.getElementById('tip-text').matches(':popover-open')]`;
      await page().evaluate(`document.getElementById('tip-text').showPopover()`);
      await page().evaluate('window.__setPanel(true)');
      await settled();
      // The Popover took the focus as it opened; the reader goes back.
      await page().evaluate(`document.getElementById('tip-text').focus()`);
      expect(await read(state)).toEqual([true, true]);
      await press('Escape');
      expect(await read(state)).toEqual([true, false]);
      await press('Escape');
      expect(await read(state)).toEqual([false, false]);
    },
    STEP_MS * 2,
  );

  test(
    'a Popover in a native popover closes first, wherever in that one the reader is',
    async () => {
      const state = `[document.getElementById('account-text') !== null, document.getElementById('nav').matches(':popover-open')]`;
      await page().evaluate(`document.getElementById('nav').showPopover()`);
      await click('#account');
      await page().evaluate(`document.getElementById('nav-link').focus()`);
      expect(await read(state)).toEqual([true, true]);
      await press('Escape');
      expect(await read(state)).toEqual([false, true]);
      await press('Escape');
      expect(await read(state)).toEqual([false, false]);
    },
    STEP_MS * 2,
  );

  test(
    'a ConfirmDialog opened over a Popover it is not in has the keys: Tab, and the first Escape',
    async () => {
      const BESIDE = `document.getElementById('beside').open`;
      const at = `[...document.querySelectorAll('#beside button')].indexOf(document.activeElement)`;
      await click('#filters');
      await click('#ask');
      // Cancel first, then the confirming button.
      expect(await read(`[${POPOVER}, ${BESIDE}, ${at}]`)).toEqual([true, true, 0]);
      await press('Tab');
      expect(await read(at)).toBe(1);
      await press('Escape');
      expect(await read(`[${POPOVER}, ${BESIDE}]`)).toEqual([true, false]);
      await press('Escape');
      expect(await read(POPOVER)).toBe(false);
      expect(await read('document.activeElement.id')).toBe('filters');
    },
    STEP_MS * 2,
  );

  test(
    'a dialog closed and opened again over a Popover has the keys, though it was open before it',
    async () => {
      const BESIDE = `document.getElementById('beside')`;
      const at = `[...document.querySelectorAll('#beside button')].indexOf(document.activeElement)`;
      await page().evaluate(`${BESIDE}.showModal()`);
      await page().evaluate('window.__setPanel(true)');
      await settled();
      for (let time = 0; time < 2; time += 1) {
        expect(await read(`[${POPOVER}, ${BESIDE}.open]`)).toEqual([true, true]);
        await page().evaluate(`${BESIDE}.querySelector('button').focus()`);
        await press('Tab');
        expect(await read(at)).toBe(1);
        await press('Escape');
        expect(await read(`[${POPOVER}, ${BESIDE}.open]`)).toEqual([true, false]);
        if (time === 0) await page().evaluate(`${BESIDE}.showModal()`);
      }
      await press('Escape');
      expect(await read(POPOVER)).toBe(false);
    },
    STEP_MS * 2,
  );

  test(
    'a Popover in a Dialog has the first Escape, also when another was opened beneath the Dialog',
    async () => {
      const state = `[document.getElementById('help-text') !== null, document.querySelector('.busy-dialog').open, ${POPOVER}]`;
      await page().evaluate('window.__busy = false');
      // With the focus in it, then with the focus nowhere, as after a press on its text.
      for (const nowhere of [false, true]) {
        await click('#open-dialog');
        await click('#help');
        await page().evaluate('window.__setPanel(true)');
        await settled();
        if (nowhere) await page().evaluate('document.activeElement.blur()');
        expect(await read(state)).toEqual([true, true, true]);
        await press('Escape');
        expect(await read(state)).toEqual([false, true, true]);
        await press('Escape');
        expect(await read(state)).toEqual([false, false, true]);
        await press('Escape');
        expect(await read(state)).toEqual([false, false, false]);
      }
    },
    STEP_MS * 2,
  );

  test(
    'a dialog shown over another it is not in has the Escape, with the focus nowhere',
    async () => {
      const BESIDE = `document.getElementById('beside')`;
      const state = `[document.getElementById('help-text') !== null, document.querySelector('.busy-dialog').open, ${BESIDE}.open]`;
      await page().evaluate('window.__busy = false');
      await click('#open-dialog');
      await click('#help');
      await page().evaluate(`${BESIDE}.showModal()`);
      await page().evaluate('document.activeElement.blur()');
      await settled();
      expect(await read(state)).toEqual([true, true, true]);
      await press('Escape');
      expect(await read(state)).toEqual([true, true, false]);
      await press('Escape');
      expect(await read(state)).toEqual([false, true, false]);
      await press('Escape');
      expect(await read(state)).toEqual([false, false, false]);
    },
    STEP_MS * 2,
  );

  for (const kind of ['dialog', 'drawer'] as const) {
    const OPEN = `document.querySelector('.busy-${kind}').open`;

    test(
      `a ${kind} whose owner refuses stays open past every Escape, with its text and focus`,
      async () => {
        await page().evaluate('window.__busy = true');
        await click(`#open-${kind}`);
        await click(`#${kind}-name`);
        for (const key of ['a', 'b']) await press(key);
        const asked = Number(await read('window.__asked'));
        for (let time = 1; time <= 3; time += 1) {
          await press('Escape');
          expect(
            await read(
              `[${OPEN}, document.activeElement.id, document.getElementById('${kind}-name').value, window.__asked]`,
            ),
          ).toEqual([true, `${kind}-name`, 'ab', asked + time]);
        }
        // Done: it closes on one Escape, and opens again.
        await page().evaluate('window.__busy = false');
        await press('Escape');
        expect(await read(`[${OPEN}, document.activeElement.id]`)).toEqual([false, `open-${kind}`]);
        await click(`#open-${kind}`);
        expect(await read(OPEN)).toBe(true);
        await press('Escape');
        expect(await read(OPEN)).toBe(false);
      },
      STEP_MS * 2,
    );

    test(
      `a file picker dismissed in a ${kind} leaves it open`,
      async () => {
        await page().evaluate('window.__busy = false');
        await click(`#open-${kind}`);
        const asked = await read('window.__asked');
        // What the HTML spec has the input fire: no driver can press Cancel in the system's window.
        await page().evaluate(
          `document.getElementById('${kind}-file').dispatchEvent(new Event('cancel', { bubbles: true }))`,
        );
        await settled();
        expect(await read(`[${OPEN}, window.__asked]`)).toEqual([true, asked]);
        await press('Escape');
        expect(await read(OPEN)).toBe(false);
      },
      STEP_MS * 2,
    );
  }

  test(
    'the palette says which row Enter runs, and keeps that row in sight',
    async () => {
      const ACTIVE = `(() => {
        const field = document.activeElement;
        const row = document.getElementById(field.getAttribute('aria-activedescendant'));
        const list = document.getElementById(field.getAttribute('aria-controls'));
        const [at, box] = [row.getBoundingClientRect(), list.getBoundingClientRect()];
        return {
          field: field.getAttribute('role'), list: list.getAttribute('role'), row: row.getAttribute('role'),
          says: row.textContent, selected: [...list.querySelectorAll('[aria-selected="true"]')].map((r) => r.textContent),
          inSight: at.top >= box.top - 1 && at.bottom <= box.bottom + 1,
        };
      })()`;
      const named = (says: string) => ({
        field: 'combobox',
        list: 'listbox',
        row: 'option',
        says,
        selected: [says],
        inSight: true,
      });
      await click('#commands');
      const under = await read(
        `[...document.querySelectorAll('[role="option"]:hover')].map((r) => r.textContent)`,
      );
      expect(under).toHaveLength(1);
      expect(under).not.toEqual(['Command 0']);
      expect(await read(ACTIVE)).toEqual(named('Command 0'));
      for (let step = 0; step < 12; step += 1) await press('ArrowDown');
      // Ten with no group, then the even ones: twelve steps reach the third of those.
      expect(await read(ACTIVE)).toEqual(named('Command 14'));
      await press('Enter');
      expect(await read('window.__ran')).toEqual(['Command 14']);
    },
    STEP_MS * 3,
  );

  test(
    'the palette opened over a Popover: one Escape closes the palette alone',
    async () => {
      const PALETTE = `document.querySelector('dialog[aria-label="Commands"]').open`;
      await click('#filters');
      await press('Control+k');
      expect(await read(`[${POPOVER}, ${PALETTE}]`)).toEqual([true, true]);
      await press('Escape');
      expect(await read(`[${POPOVER}, ${PALETTE}]`)).toEqual([true, false]);
      await press('Escape');
      expect(await read(POPOVER)).toBe(false);
      expect(await read('window.__errors')).toEqual([]);
    },
    STEP_MS * 2,
  );
});

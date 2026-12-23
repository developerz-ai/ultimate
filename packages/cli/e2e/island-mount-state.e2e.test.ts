// What a visitor did before an island mounted, after it: `mountOver` in a real Chrome, under the
// real boot runtime, whose click replay would otherwise undo a restored tick. Each page is server
// markup plus one island drawn over it; the island counts every event its handlers hear.
// Skips with no Chrome, unless E2E_BROWSER_REQUIRED=1.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { SleepClock } from '@ultimat3/core';
import { hydrateRuntime } from '@ultimat3/render';
import type { CdpConnection } from '@ultimat3/scraping/cdp';
import { findChrome, launchChrome } from '@ultimat3/scraping/cdp';
import { E2E_BROWSER_OPEN_MS } from '@ultimat3/testing';
import type { ShotSession } from '../src/browser-launcher-port';
import { cdpShotDriver } from '../src/cdp-shot-driver';
import { buildIslands } from '../src/island-bundle';
import type { FixtureApp } from '../src/templates/island-fixture';
import { fixtureAppRoot } from '../src/templates/island-fixture';

const FILE = 'apps/web/site/visitor.island.tsx';

/** `name: [what the server sent, what the island draws]`; `on` counts what a handler hears. */
const VIEWS: Readonly<Record<string, readonly [string, string]>> = {
  controlled: [
    '<label>City <input id="city" name="city"></label>',
    '<label>City <input id="city" name="city" value={text()} onInput={on(setText)} onChange={on(setText)} /></label><p id="said">{text()}</p>',
  ],
  combobox: [
    '<label for="where">Where</label><input id="where" name="where">',
    '<label for="where">Where</label><Combobox id="where" name="where" onFilter={(q) => (window as any).__heard.push("filter:" + q)} options={[{ value: "Atlanta" }, { value: "Oslo" }]} />',
  ],
  uncontrolled: [
    '<textarea name="note">Hi</textarea>',
    '<textarea name="note" value="Hi" onInput={on()} />',
  ],
  newer: [
    '<input name="qty" value="1"><input type="range" name="level"><input name="mail" type="email" value=" a@b.c ">',
    '<input name="qty" value="2" onInput={on()} /><input type="range" name="level" value="9" onInput={on()} /><input name="mail" type="email" value="new@b.c" onInput={on()} />',
  ],
  picks: [
    '<select name="plan"><option value="free">Free</option><option value="pro">Pro</option></select><label><input type="checkbox" name="terms"> Terms</label><label><input type="radio" name="size" value="s" checked> S</label><label><input type="radio" name="size" value="m"> M</label>',
    '<select name="plan" value={plan()} onChange={on(setPlan)}><option value="free">Free</option><option value="pro">Pro</option></select><label><input type="checkbox" name="terms" checked={terms()} onChange={onCheck(setTerms)} /> Terms</label><label><input type="radio" name="size" value="s" checked={size() === "s"} onChange={on(setSize)} /> S</label><label><input type="radio" name="size" value="m" checked={size() === "m"} onChange={on(setSize)} /> M</label><p id="said">{plan()} {String(terms())} {size()}</p>',
  ],
  untouchedPicks: [
    '<select name="plan"><option value="free">Free</option><option value="pro">Pro</option></select><input type="checkbox" name="terms" checked>',
    '<select name="plan" value="pro" onChange={on()}><option value="free">Free</option><option value="pro">Pro</option></select><input type="checkbox" name="terms" onChange={on()} />',
  ],
  secrets: [
    '<input name="user"><input type="password" name="pass"><input name="code">',
    '<input name="user" onInput={on()} /><input type="password" name="pass" onInput={on()} /><input type="hidden" name="code" value="server" />',
  ],
  rows: [
    '<div><p>Ada <input name="qty"></p><p>Bob <input name="qty"></p></div>',
    '<div><p>Bob <input name="qty" /></p><p>Cy <input name="qty" /></p></div>',
  ],
  sameRows: [
    '<div><p>Ada <input name="qty"></p><p>Bob <input name="qty"></p></div>',
    '<div><p>Ada <input name="qty" /></p><p>Bob <input name="qty" /></p></div>',
  ],
  open: [
    '<button type="button" id="trigger" popovertarget="m">More</button><div id="m" popover><a href="#one" autofocus>One</a><a href="#two" id="two">Two</a></div><details><summary id="sum">Why</summary><input name="why"></details>',
    '<button type="button" id="trigger" popovertarget="m2">More</button><div id="m2" popover><a href="#one" autofocus>One</a><a href="#two" id="two">Two</a></div><details><summary id="sum">Why</summary><input name="why" /></details>',
  ],
  gone: [
    '<select name="plan"><option value="free">Free</option><option value="old">Old</option></select>',
    '<select name="plan" onChange={on()}><option value="new">New</option><option value="free" selected>Free</option></select>',
  ],
  many: [
    '<select name="tags" multiple><option value="a">A</option><option value="b">B</option><option value="c">C</option></select>',
    '<select name="tags" multiple onChange={on()}><option value="a">A</option><option value="b">B</option><option value="c">C</option></select>',
  ],
  saved: [
    '<input name="note" value="server"><select name="status"><option value="open">Open</option><option value="closed">Closed</option></select><input type="checkbox" name="done">',
    '<input name="note" value="server" onInput={on(save)} onChange={on(save)} /><select name="status" onChange={on(save)}><option value="open">Open</option><option value="closed">Closed</option></select><input type="checkbox" name="done" onChange={on(save)} />',
  ],
  scroller: [
    `<div style="height:60px;overflow:auto"><p style="height:900px">Long</p></div>`,
    `<div style="height:60px;overflow:auto"><p style="height:900px">Long</p></div>`,
  ],
};

const RUNTIME = `createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup, runWithOwner, untrack, useContext`;
const ISLAND = `import { ${RUNTIME} } from 'solid-js';
import { render } from '@solidjs/web';
import { mountOver } from '@ultimat3/render/client';
import { Combobox, setSolidRuntime } from '@ultimat3/ui';
export function mount(el: HTMLElement, props: { view: string }): () => void {
  setSolidRuntime({ ${RUNTIME} });
  const w = window as any;
  const [text, setText] = createSignal('');
  const [plan, setPlan] = createSignal('free');
  const [terms, setTerms] = createSignal(false);
  const [size, setSize] = createSignal('s');
  const say = (event: any) => w.__heard.push(event.type + ':' + (event.currentTarget.type === 'checkbox' ? event.currentTarget.checked : event.currentTarget.value));
  const on = (set?: (value: string) => void) => (event: any) => { say(event); set?.(event.currentTarget.value); };
  const save = () => void fetch('/store', { method: 'POST' });
  const onCheck = (set: (value: boolean) => void) => (event: any) => { say(event); set(event.currentTarget.checked); };
  const views: Record<string, () => any> = {
${Object.entries(VIEWS)
  .map(([name, [, live]]) => `    ${name}: () => <>${live}</>,`)
  .join('\n')}
  };
  const dispose = mountOver(el, (root) => render(views[props.view]!, root));
  w.__mounted = true;
  return dispose;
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

describe.skipIf(chrome === undefined && !required)('mountOver keeps what the visitor did', () => {
  let app: FixtureApp | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let session: ShotSession | undefined;
  let connection: CdpConnection | undefined;
  /** The chunk answers only once this resolves: the visitor always gets there first. */
  let release = (): void => {};
  let gate: Promise<void> = Promise.resolve();
  const page = () => session?.page ?? expect.unreachable('the session never opened');
  const read = async (expression: string): Promise<unknown> =>
    JSON.parse(String(await page().evaluate(`JSON.stringify(${expression} ?? null)`)));
  const heard = (): Promise<unknown> => read('window.__heard');

  const visit = async (view: string, strategy: 'visible' | 'idle'): Promise<void> => {
    gate = new Promise((resolve) => {
      release = resolve;
    });
    await page().goto(`http://localhost:${String(server?.port)}/${view}?hydrate=${strategy}`);
  };
  const mounted = async (): Promise<void> => {
    release();
    await page().waitFor('[data-x-mounted]', { state: 'attached' });
    // Two frames: the settle runs in the first one after the mount.
    await page().evaluate(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))',
    );
    expect(await read('window.__errors')).toEqual([]);
  };

  beforeAll(async () => {
    app = await fixtureAppRoot('island-mount-state', [{ path: FILE, contents: ISLAND }]);
    const bundle = await buildIslands(app.path, { only: FILE, development: true });
    const chunk = bundle.chunks[0] ?? expect.unreachable(`no chunk was built for ${FILE}`);
    server = Bun.serve({
      port: 0,
      idleTimeout: 60,
      fetch: async (request) => {
        const url = new URL(request.url);
        const asset = bundle.assetAt(url.pathname);
        if (asset !== undefined) {
          await gate;
          return new Response(asset.code, {
            headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store' },
          });
        }
        if (url.pathname === '/store') {
          return new Response('ok', { headers: { 'cache-control': 'no-store' } });
        }
        const view = url.pathname.slice(1);
        const strategy = url.searchParams.get('hydrate') === 'idle' ? 'idle' : 'visible';
        const shell = VIEWS[view]?.[0];
        if (shell === undefined) return new Response('', { status: 404 });
        const runtime = hydrateRuntime([{ islandId: 'v-1', strategy, entry: chunk.url }]);
        return new Response(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${view}</title><script>
window.__heard = []; window.__errors = [];
addEventListener('error', (event) => __errors.push(String(event.message)));
</script></head><body><div data-x-island="v-1" data-x-hydrate="${strategy}" data-x-entry="${chunk.url}">${shell}<script type="application/json" data-x-props="v-1">{"view":"${view}"}</script></div><button id="outside">out</button>${runtime}</body></html>`,
          // As a gated page is served: Back asks the server again, and the browser fills it in.
          { headers: { 'content-type': 'text/html', 'cache-control': 'no-store' } },
        );
      },
    });
    if (chrome === undefined) expect.unreachable('E2E_BROWSER_REQUIRED=1 and no Chrome was found');
    session = await cdpShotDriver({
      executablePath: chrome,
      launch: async (executable, timeoutMs) => {
        const launched = await launchChrome({ executable, timeoutMs });
        connection = launched.connection;
        return launched;
      },
    }).open({
      name: 'island mount state',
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

  for (const strategy of ['visible', 'idle'] as const) {
    describe(strategy, () => {
      test(
        'typed text, focus and caret survive, and a controlled field hears `input` once',
        async () => {
          await visit('controlled', strategy);
          await page().click('#city');
          await page().type('#city', 'Atl');
          await page().press('ArrowLeft');
          await mounted();
          expect(await read(`document.getElementById('city').value`)).toBe('Atl');
          expect(await read('document.activeElement.id')).toBe('city');
          expect(await read(`document.getElementById('city').selectionStart`)).toBe(2);
          // The island KNOWS: what it draws from its own signal says so.
          expect(await read(`document.getElementById('said').textContent`)).toBe('Atl');
          expect(await heard()).toEqual(['input:Atl']);
          // `change` is the browser's at the end of an edit; it owes one here, and only one.
          await page().click('#outside');
          expect(await heard()).toEqual(['input:Atl', 'change:Atl']);
        },
        HOOK_TIMEOUT_MS,
      );

      test(
        'typing on after the mount is the browser’s: one `change` on leaving, not two',
        async () => {
          await visit('controlled', strategy);
          await page().click('#city');
          await page().type('#city', 'Atl');
          await mounted();
          await page().press('x');
          await page().click('#outside');
          expect(await heard()).toEqual(['input:Atl', 'input:Atlx', 'change:Atlx']);
        },
        HOOK_TIMEOUT_MS,
      );

      test(
        'a pick, a tick and a radio survive and are each heard once',
        async () => {
          await visit('picks', strategy);
          await page().focus('select');
          await page().press('ArrowDown');
          await page().click('[name="terms"]');
          await page().click('[value="m"]');
          await mounted();
          expect(await read(`document.getElementById('said').textContent`)).toBe('pro true m');
          expect(
            await read(
              `[document.querySelector('select').value, document.querySelector('[name="terms"]').checked, document.querySelector('[value="m"]').checked]`,
            ),
          ).toEqual(['pro', true, true]);
          expect([...((await heard()) as string[])].sort()).toEqual([
            'change:m',
            'change:pro',
            'change:true',
          ]);
        },
        HOOK_TIMEOUT_MS,
      );

      test(
        'a tick made by its label ends ticked',
        async () => {
          await visit('picks', strategy);
          await page().evaluate(
            `document.querySelector('[name="terms"]').closest('label').click()`,
          );
          await mounted();
          expect(await read(`document.querySelector('[name="terms"]').checked`)).toBe(true);
          expect(await read(`document.getElementById('said').textContent`)).toBe('free true s');
        },
        HOOK_TIMEOUT_MS,
      );

      test(
        'an open popover stays open on the entry the visitor was on, and Escape goes to its button',
        async () => {
          await visit('open', strategy);
          await page().click('#trigger');
          await page().press('Tab');
          expect(await read('document.activeElement.id')).toBe('two');
          await mounted();
          expect(await read(`document.getElementById('m2').matches(':popover-open')`)).toBe(true);
          expect(await read('document.activeElement.id')).toBe('two');
          await page().press('Escape');
          expect(await read(`document.getElementById('m2').matches(':popover-open')`)).toBe(false);
          expect(await read('document.activeElement.id')).toBe('trigger');
        },
        HOOK_TIMEOUT_MS,
      );

      test(
        'a details the visitor is in stays open',
        async () => {
          await visit('open', strategy);
          await page().click('#sum');
          await page().type('[name="why"]', 'so');
          await mounted();
          expect(await read(`document.querySelector('details').open`)).toBe(true);
          expect(await read('[document.activeElement.name, document.activeElement.value]')).toEqual(
            ['why', 'so'],
          );
        },
        HOOK_TIMEOUT_MS,
      );
    });
  }

  for (const left of [false, true]) {
    test(
      `a real Combobox keeps "Atl" and filters by it once, its list ${left ? 'shut: the visitor left' : 'open under them'}`,
      async () => {
        await visit('combobox', 'visible');
        await page().click('#where');
        await page().type('#where', 'Atl');
        if (left) await page().click('#outside');
        await mounted();
        expect(await read(`document.getElementById('where').value`)).toBe('Atl');
        expect(await read('document.activeElement.id')).toBe(left ? 'outside' : 'where');
        expect(await read(`document.querySelector('[role="listbox"]').hidden`)).toBe(left);
        // real-clock: "filters once" has no event; only Chrome, past the debounce, could do it again
        await Bun.sleep(400);
        expect(await heard()).toEqual(['filter:Atl']);
      },
      HOOK_TIMEOUT_MS,
    );
  }

  test(
    'text left in an uncontrolled field stays, and it hears `input` once',
    async () => {
      await visit('uncontrolled', 'visible');
      await page().type('textarea', 'Oh ');
      await page().click('#outside');
      await mounted();
      expect(await read(`document.querySelector('textarea').value`)).toBe('Oh Hi');
      expect(await heard()).toEqual(['input:Oh Hi']);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'a field nobody touched is the island’s: a newer value stands and nothing is heard',
    async () => {
      await visit('newer', 'visible');
      await mounted();
      expect(await read(`[...document.querySelectorAll('input')].map((i) => i.value)`)).toEqual([
        '2',
        '9',
        'new@b.c',
      ]);
      await visit('untouchedPicks', 'visible');
      await mounted();
      expect(
        await read(
          `[document.querySelector('select').value, document.querySelector('input').checked]`,
        ),
      ).toEqual(['pro', false]);
      expect(await heard()).toEqual([]);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'Back: what the browser put into the server’s fresh fields is nobody’s edit, until somebody edits one',
    async () => {
      const VALUES = `(() => {
        const [note, done] = document.querySelectorAll('input');
        return [note.value, document.querySelector('select').value, done.checked];
      })()`;
      await visit('saved', 'visible');
      await mounted();
      await page().focus('[name="note"]');
      await page().press('End');
      await page().type('[name="note"]', ' mine');
      await page().focus('select');
      await page().press('ArrowDown');
      await page().click('[name="done"]');
      expect(await read(VALUES)).toEqual(['server mine', 'closed', true]);

      const back = async (): Promise<void> => {
        await page().goto(`http://localhost:${String(server?.port)}/untouchedPicks`);
        gate = new Promise((resolve) => {
          release = resolve;
        });
        await page().evaluate('void setTimeout(() => history.back(), 0)');
        await page().waitFor('[name="note"]', { state: 'attached' });
        await page().evaluate(
          `new Promise((r) => document.readyState === 'complete' ? r(1) : addEventListener('load', () => r(1)))`,
        );
        // Loaded again, not the old page woken up with its island still in it: that one has no mount.
        expect(
          await read(
            `[document.querySelectorAll('[data-x-mounted]').length, performance.getEntriesByType('navigation')[0].type]`,
          ),
        ).toEqual([0, 'back_forward']);
      };
      await back();
      // The browser's own doing, and the premise of the case: the server sent none of it.
      expect(await read(VALUES)).toEqual(['server mine', 'closed', true]);
      await mounted();
      expect(await read(VALUES)).toEqual(['server', 'open', false]);
      expect(await heard()).toEqual([]);

      // The same page once more, and this time a person is in one field before the mount.
      await page().focus('select');
      await page().press('ArrowDown');
      await back();
      expect(await read(VALUES)).toEqual(['server', 'closed', false]);
      await page().focus('[name="note"]');
      await page().press('End');
      await page().type('[name="note"]', ' now');
      await mounted();
      expect(await read(VALUES)).toEqual(['server now', 'open', false]);
      expect(await heard()).toEqual(['input:server now']);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'a pick the island no longer offers leaves its own; several picks all survive',
    async () => {
      const chosen = (): Promise<unknown> =>
        read(`[...document.querySelector('select').selectedOptions].map((o) => o.value)`);
      await visit('gone', 'visible');
      await page().focus('select');
      await page().press('ArrowDown');
      expect(await chosen()).toEqual(['old']);
      await mounted();
      expect(await chosen()).toEqual(['free']);
      expect(await heard()).toEqual([]);
      await visit('many', 'visible');
      // Real keys: a script that sets `selected` is nobody's pick.
      await page().focus('select');
      await page().press('ArrowDown');
      await page().press('Shift+ArrowDown');
      expect(await chosen()).toEqual(['a', 'b']);
      await mounted();
      expect(await chosen()).toEqual(['a', 'b']);
      expect(await heard()).toEqual(['change:a']);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'never into a password or a hidden field',
    async () => {
      await visit('secrets', 'visible');
      await page().type('[name="user"]', 'ada');
      await page().type('[name="code"]', '123');
      await page().type('[name="pass"]', 'hunter2');
      await mounted();
      expect(await read(`[...document.querySelectorAll('input')].map((i) => i.value)`)).toEqual([
        'ada',
        '',
        'server',
      ]);
      expect(await heard()).toEqual(['input:ada']);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'fields that share a name are told apart by where they sit, or left alone',
    async () => {
      const typeIn = async (view: string): Promise<unknown> => {
        await visit(view, 'visible');
        await page().type('p:nth-child(2) input', '4');
        await mounted();
        return read(`[...document.querySelectorAll('input')].map((i) => i.value)`);
      };
      expect(await typeIn('sameRows')).toEqual(['', '4']);
      // Ada and Bob became Bob and Cy: Bob's 4 must not become Cy's.
      expect(await typeIn('rows')).toEqual(['', '']);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'an inner scroller stays where it was read to',
    async () => {
      await visit('scroller', 'visible');
      await page().evaluate(`document.querySelector('[data-x-island] div').scrollTop = 240`);
      await mounted();
      expect(await read(`document.querySelector('[data-x-island] div').scrollTop`)).toBe(240);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'a mount during an IME composition loses no text',
    async () => {
      await visit('controlled', 'visible');
      await page().click('#city');
      const cdp = connection ?? expect.unreachable('no connection');
      const targets = (await cdp.send('Target.getTargets')).result as {
        targetInfos: { targetId: string; url: string }[];
      };
      const target = targets.targetInfos.find((info) =>
        info.url.endsWith('/controlled?hydrate=visible'),
      );
      const attached = (await cdp.send('Target.attachToTarget', {
        targetId: target?.targetId,
        flatten: true,
      })) as { result: { sessionId: string } };
      const ime = (text: string): Promise<unknown> =>
        cdp.send(
          'Input.imeSetComposition',
          { text, selectionStart: text.length, selectionEnd: text.length },
          attached.result.sessionId,
        );
      await ime('に');
      await ime('にほ');
      expect(await read(`document.getElementById('city').value`)).toBe('にほ');
      await mounted();
      expect(await read(`document.getElementById('city').value`)).toBe('にほ');
      expect(await read('document.activeElement.id')).toBe('city');
      // The next composition starts after it, in the live field, and is not disturbed.
      await ime('ん');
      expect(await read(`document.getElementById('said').textContent`)).toBe('にほん');
    },
    HOOK_TIMEOUT_MS,
  );
});

// The README's `useForm` form in a real Chrome, its submit refused: what was typed, the caret and
// the control itself are still there, the error is named by the field, and the next key goes in.
// Then what no micro-DOM can say of the other fields: a form reset, a date half typed, text entered
// before the island mounted, and where the focus is after a key turned the month, the sort or the
// page. Skips with no Chrome, unless E2E_BROWSER_REQUIRED=1.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path API — nothing native joins paths.
import { join } from 'node:path';
import type { SleepClock } from '@ultimat3/core';
import { hydrateRuntime } from '@ultimat3/render';
import { renderToHtml, stylesFor } from '@ultimat3/render/server';
import { findChrome } from '@ultimat3/scraping/cdp';
import { E2E_BROWSER_OPEN_MS } from '@ultimat3/testing';
import type { ShotSession } from '../src/browser-launcher-port';
import { cdpShotDriver } from '../src/cdp-shot-driver';
import { buildIslands } from '../src/island-bundle';
import type { FixtureApp } from '../src/templates/island-fixture';
import { fixtureAppRoot } from '../src/templates/island-fixture';

// After `@ultimat3/render/server`: its `.tsx` loader is what compiles the components below.
const { Checkbox, Input, Select, Slider, Textarea } = await import('@ultimat3/ui');

const README = join(import.meta.dir, '..', '..', 'ui', 'README.md');
/** The documented form, word for word: the block that exports it. */
const documented = (await Bun.file(README).text())
  .split('```tsx\n')
  .map((block) => block.split('\n```')[0] ?? '')
  .filter((block) => block.includes('export function CreatePostForm('));

const RUNTIME =
  'createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup, runWithOwner, untrack, useContext';
const island = (imports: string, body: string): string => `import { ${RUNTIME} } from 'solid-js';
import { render } from '@solidjs/web';
import { mountOver } from '@ultimat3/render/client';
import * as UI from '@ultimat3/ui';
${imports}
export function mount(el: HTMLElement): () => void {
  UI.setSolidRuntime({ ${RUNTIME} });
  ${body}
}
`;

const OPTIONS = [
  { value: 'a', label: 'A' },
  { value: 'b', label: 'B' },
];
/** Drawn by the server, then by the island over it: `error` and `label` are what changes beside. */
const FIELDS = {
  title: { name: 'title', id: 'title', value: 'stored' },
  body: { name: 'body', value: 'stored' },
  agree: { name: 'agree', label: 'Agree', checked: true },
  pick: { name: 'pick', value: 'a', options: OPTIONS },
  level: { name: 'level', label: 'Level', value: 10 },
};

const FILES = {
  form: 'apps/web/site/readme-form.island.tsx',
  fields: 'apps/web/site/fields.island.tsx',
  keys: 'apps/web/site/keys.island.tsx',
} as const;
type Page = keyof typeof FILES;

const ISLANDS: Readonly<Record<Page, string>> = {
  form: island(
    "import { CreatePostForm } from './create-post-form';",
    `const refused = { code: 'X_INPUT_INVALID', meta: { issues: [{ path: 'title', message: 'too long', rule: 'string.max' }] } };
  Object.assign(globalThis, { createPost: {}, api: { createPost: () => Promise.reject(refused) } });
  return mountOver(el, (root) => render(() => <UI.UiProvider locale="en"><CreatePostForm /></UI.UiProvider>, root));`,
  ),
  fields: island(
    '',
    `const F: any = ${JSON.stringify(FIELDS)};
  const [error, setError] = createSignal<string | undefined>(undefined);
  const [day, setDay] = createSignal('2026-01-30');
  const [max, setMax] = createSignal(100);
  Object.assign(window, { setError, setDay, setMax });
  const bad = () => error() !== undefined;
  return mountOver(el, (root) => render(() => <UI.UiProvider locale="en">
    <UI.Input {...F.title} aria-invalid={bad()} />
    <UI.Textarea {...F.body} aria-invalid={bad()} />
    <UI.Checkbox {...F.agree} aria-invalid={bad()} />
    <UI.Select {...F.pick} aria-invalid={bad()} />
    <UI.Radio name="tone" legend="Tone" value="a" options={F.pick.options} required={bad()} />
    <UI.Slider {...F.level} max={max()} format={(n) => n + ' dB'} />
    <UI.Combobox name="city" value="Bern" options={[{ value: 'Bern' }, { value: 'Oslo' }]} aria-invalid={bad()} />
    <UI.Input name="due" type="date" aria-label="Due" aria-invalid={bad()} />
    <UI.DatePicker name="day" aria-label="Day" value={day()} aria-invalid={bad()} />
  </UI.UiProvider>, root));`,
  ),
  keys: island(
    '',
    `const all = Array.from({ length: 12 }, (_, i) => ({ id: 'r' + i, name: 'Row ' + i }));
  const [at, setAt] = createSignal(0);
  const [sort, setSort] = createSignal<any>(undefined);
  const [day, setDay] = createSignal<string | undefined>(undefined);
  const [broken, setBroken] = createSignal<unknown>(undefined);
  Object.assign(window, { setBroken });
  const cursor = (to: number) => (to >= 0 && to < 12 ? String(to) : undefined);
  return mountOver(el, (root) => render(() => <UI.UiProvider locale="en">
    <UI.Calendar value={day() ?? '2026-01-30'} onSelect={setDay}
      isDisabled={(date) => day() !== undefined && date < day()!} />
    <UI.DataTable caption="Rows" emptyTitle="None" rowKey={(row: any) => row.id} rows={all.slice(at(), at() + 5)}
      columns={[{ key: 'name', header: 'Name', sortable: true, cell: (row: any) => row.name }]}
      error={broken()} onRetry={() => {}} sort={sort()} onSortChange={setSort} onCursor={(to: string) => setAt(Number(to))}
      nextCursor={cursor(at() + 5)} prevCursor={cursor(at() - 5)} />
    <UI.SearchableSelect id="tags" name="tags" multiple value={['a', 'b']} options={${JSON.stringify(OPTIONS)}} />
  </UI.UiProvider>, root));`,
  ),
};

interface Sass {
  compileString(source: string, options: { readonly url: URL }): { readonly css: string };
}
const sass = (await import(
  Bun.resolveSync('sass', join(import.meta.dir, '..', '..', 'render'))
)) as Sass;
const THEME = join(import.meta.dir, '..', '..', 'ui', 'src', 'global.scss');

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

/** What a mouse has, so the date picker draws its calendar whatever machine this runs on. */
const FINE_POINTER = `(() => {
  const real = window.matchMedia.bind(window);
  window.matchMedia = (query) =>
    query === '(pointer: fine)' ? { matches: true, media: query, addEventListener() {}, removeEventListener() {} } : real(query);
})();`;

describe.skipIf(chrome === undefined && !required)('form fields in a browser', () => {
  let app: FixtureApp | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let session: ShotSession | undefined;
  /** Every chunk answers only once this resolves: a visitor can always be there first. */
  let release = (): void => {};
  let gate: Promise<void> = Promise.resolve();
  const page = () => session?.page ?? expect.unreachable('the session never opened');
  const read = async (expression: string): Promise<unknown> =>
    JSON.parse(String(await page().evaluate(`JSON.stringify(${expression} ?? null)`)));
  const settle = (): Promise<unknown> =>
    page().evaluate(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))',
    );
  const press = async (...keys: readonly string[]): Promise<void> => {
    for (const key of keys) await page().press(key);
    await settle();
  };
  const run = async (script: string): Promise<void> => {
    await page().evaluate(script);
    await settle();
  };
  const visit = async (which: Page): Promise<void> => {
    gate = new Promise((resolve) => {
      release = resolve;
    });
    await page().goto(`http://localhost:${String(server?.port)}/${which}`);
  };
  const mounted = async (): Promise<void> => {
    release();
    await page().waitFor('[data-x-island][data-x-mounted]', { state: 'attached' });
    await settle();
    expect(await read('window.__errors')).toEqual([]);
  };

  beforeAll(async () => {
    app = await fixtureAppRoot('ui-form-fields-e2e', [
      { path: 'apps/web/site/create-post-form.tsx', contents: documented[0] ?? '' },
      ...Object.entries(FILES).map(([name, path]) => ({ path, contents: ISLANDS[name as Page] })),
    ]);
    const root = app.path;
    const built = new Map<string, Awaited<ReturnType<typeof buildIslands>>>();
    for (const [name, only] of Object.entries(FILES)) {
      built.set(name, await buildIslands(root, { only, development: true }));
    }
    const drawn = [
      Input(FIELDS.title),
      Textarea(FIELDS.body),
      Checkbox(FIELDS.agree),
      Select(FIELDS.pick),
      Slider(FIELDS.level),
    ];
    const shell = (await Promise.all(drawn.map((node) => renderToHtml(node)))).join('');
    const theme = sass.compileString(await Bun.file(THEME).text(), {
      url: Bun.pathToFileURL(THEME),
    });
    const css = `${theme.css}\n${stylesFor('site')}`;
    server = Bun.serve({
      port: 0,
      idleTimeout: 60,
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        for (const bundle of built.values()) {
          const asset = bundle.assetAt(pathname);
          if (asset === undefined) continue;
          await gate;
          return new Response(asset.code, {
            headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store' },
          });
        }
        const name = pathname.slice(1);
        const entry = built.get(name)?.chunks[0]?.url;
        if (entry === undefined) return new Response('', { status: 404 });
        const inside = `<div data-x-island="f-1" data-x-hydrate="visible" data-x-entry="${entry}">${
          name === 'fields' ? shell : '<p>loading</p>'
        }<script type="application/json" data-x-props="f-1">{}</script></div>`;
        return new Response(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${name}</title><style>${css}</style><script>
window.__errors = [];
addEventListener('error', (event) => __errors.push(String(event.message)));
addEventListener('unhandledrejection', (event) => __errors.push(String(event.reason)));
</script></head><body>${name === 'fields' ? `<form>${inside}<button type="reset">Reset</button></form>` : inside}${hydrateRuntime(
            [{ islandId: 'f-1', strategy: 'visible', entry }],
          )}</body></html>`,
          { headers: { 'content-type': 'text/html' } },
        );
      },
    });
    if (chrome === undefined) expect.unreachable('E2E_BROWSER_REQUIRED=1 and no Chrome was found');
    session = await cdpShotDriver({ executablePath: chrome }).open({
      name: 'ui form fields',
      rules: { allowHosts: ['localhost'] },
      clock,
      timeoutMs: SHOT_TIMEOUT_MS,
    });
    await session.page.prepare(FINE_POINTER);
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    release();
    await session?.close();
    server?.stop(true);
    app?.[Symbol.dispose]();
  }, E2E_BROWSER_OPEN_MS);

  test(
    'the README’s form, refused: the text, the caret and the control stay, and typing goes on',
    async () => {
      expect(documented).toHaveLength(1);
      await visit('form');
      await mounted();
      const title = `document.querySelector('[name="title"]')`;
      await page().focus('[name="title"]');
      await press(...'long', 'ArrowLeft');
      await run(`${title}.dataset.first = 'yes'`);
      // Enter in the one field submits: the block has no button.
      await press('Enter');
      await page().waitFor('[role="alert"]', { state: 'attached' });
      await settle();
      const state = `[${title}.value, ${title}.selectionStart, ${title}.dataset.first,
        document.activeElement === ${title}, ${title}.getAttribute('aria-invalid'),
        ${title}.getAttribute('aria-describedby') === document.querySelector('[role="alert"]').id]`;
      expect(await read(state)).toEqual(['long', 3, 'yes', true, 'true', true]);
      await press('x');
      expect(await read(`[${title}.value, document.activeElement === ${title}]`)).toEqual([
        'lonxg',
        true,
      ]);
    },
    HOOK_TIMEOUT_MS,
  );

  /** Puts each value in as a hand does, and picks the second tone. */
  const enter = (values: Readonly<Record<string, string>>): Promise<void> =>
    run(`(() => {
      for (const [name, value] of Object.entries(${JSON.stringify(values)})) {
        const el = document.querySelector('[name="' + name + '"]');
        el.value = value;
        for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
      }
      document.querySelector('[name="tone"][value="b"]').click();
    })()`);
  const VALUES = `(() => {
    const at = (name) => document.querySelector('[name="' + name + '"]');
    return {
      title: at('title').value, body: at('body').value, agree: at('agree').checked,
      pick: at('pick').value, tone: document.querySelector('[name="tone"]:checked')?.value,
      level: at('level').value + ' ' + document.querySelector('output').textContent,
      city: at('city').value, day: at('day').value,
    };
  })()`;
  const DRAWN = {
    title: 'stored',
    body: 'stored',
    agree: true,
    pick: 'a',
    tone: 'a',
    level: '10 10 dB',
    city: 'Bern',
    day: '2026-01-30',
  };

  test(
    'entered before the mount and after it, kept past an error; a reset gives the drawn values',
    async () => {
      await visit('fields');
      // Before any script of the island: the server's own controls.
      await page().type('[name="title"]', 'early');
      await page().click('label:has([name="agree"])');
      await mounted();
      expect(await read(`[${VALUES}.title, ${VALUES}.agree]`)).toEqual(['earlystored', false]);
      await page().type('[name="body"]', 'typed');
      await enter({ pick: 'b', city: 'Oslo', day: '2026-03-04' });
      await page().focus('[name="level"]');
      // One step each: a value written back under the key took every second one off again.
      await press('ArrowRight', 'ArrowRight', 'ArrowRight');
      const entered = {
        // The server's field has its caret before the text, a drawn one after it.
        title: 'earlystored',
        body: 'storedtyped',
        agree: false,
        pick: 'b',
        tone: 'b',
        level: '13 13 dB',
        city: 'Oslo',
        day: '2026-03-04',
      };
      expect(await read(VALUES)).toEqual(entered);
      await run(`window.setError('refused')`);
      expect(await read(VALUES)).toEqual(entered);
      await page().click('button[type="reset"]');
      await settle();
      expect(await read(VALUES)).toEqual(DRAWN);
      // Nothing a control drew beside itself brings the old entry back.
      await run('window.setError(undefined)');
      expect(await read(VALUES)).toEqual(DRAWN);
      expect(await read('window.__errors')).toEqual([]);
    },
    HOOK_TIMEOUT_MS,
  );

  // A page's own "Discard your changes?", asked by a listener before the fields' or after them.
  test.each(['before', 'after'] as const)(
    'a reset cancelled by a listener that comes %s the fields’ own takes nothing away',
    async (when) => {
      await visit('fields');
      const refuse = `document.querySelector('form').addEventListener('reset', (event) => {
        if (window.__refuse) event.preventDefault();
      })`;
      if (when === 'before') await page().evaluate(refuse);
      await mounted();
      if (when === 'after') await page().evaluate(refuse);
      const typed = { title: 'typed', body: 'typed', pick: 'b', city: 'Oslo', day: '2026-03-04' };
      await enter({ ...typed, level: '40' });
      await run(`window.__refuse = true; document.querySelector('[name="agree"]').click()`);
      const entered = { ...typed, agree: false, tone: 'b', level: '40 40 dB' };
      expect(await read(VALUES)).toEqual(entered);
      await page().click('button[type="reset"]');
      await settle();
      // What is drawn again beside a field shows what the field was left with.
      await run(`window.setError('refused')`);
      expect(await read(VALUES)).toEqual(entered);
      // Not cancelled, and the first level is above the highest one by now.
      await run('window.__refuse = false; window.setMax(5)');
      await page().click('button[type="reset"]');
      await settle();
      expect(await read(VALUES)).toEqual({ ...DRAWN, level: '5 5 dB' });
      expect(await read('window.__errors')).toEqual([]);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'a date half typed is kept when its error goes: the parts typed so far count when it is whole',
    async () => {
      await visit('fields');
      await mounted();
      await run(`window.setError('refused')`);
      await page().focus('[name="due"]');
      await press('0', '3');
      await run('window.setError(undefined)');
      await press('0', '4', '2', '0', '2', '6');
      expect(await read(`document.querySelector('[name="due"]').value`)).toBe('2026-03-04');
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'a date picker’s calendar opens on a value changed from outside, and on the first after a reset',
    async () => {
      await visit('fields');
      await mounted();
      const opened = async (): Promise<unknown> => {
        await page().focus('button[aria-haspopup="dialog"]');
        await press('Enter');
        const day = await read(
          `document.querySelector('[role="dialog"] [aria-selected="true"] button')?.dataset.date`,
        );
        await press('Escape');
        return day;
      };
      expect(await opened()).toBe('2026-01-30');
      await run(`window.setDay('2026-06-15')`);
      expect(await opened()).toBe('2026-06-15');
      await page().click('button[type="reset"]');
      await settle();
      expect(await opened()).toBe('2026-01-30');
    },
    HOOK_TIMEOUT_MS,
  );

  const FOCUS = `(() => {
    const el = document.activeElement;
    return el === document.body ? 'BODY' : (el.dataset.date ?? el.textContent.trim());
  })()`;

  test(
    'a key that leaves the month keeps the focus on the day, and so does a pick that disables days',
    async () => {
      await visit('keys');
      await mounted();
      await page().focus('[data-date="2026-01-30"]');
      const walked: unknown[] = [];
      for (const key of ['ArrowRight', 'ArrowRight', 'ArrowRight', 'PageDown', 'PageUp', 'Enter']) {
        await press(key);
        walked.push(await read(FOCUS));
      }
      expect(walked).toEqual([
        '2026-01-31',
        '2026-02-01',
        '2026-02-02',
        '2026-03-02',
        '2026-02-02',
        '2026-02-02',
      ]);
      expect(await read(`document.querySelector('[data-date="2026-02-01"]').disabled`)).toBe(true);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'sorting and paging by keyboard keep the focus, and an end of the list hands it over',
    async () => {
      await visit('keys');
      await mounted();
      const first = `document.querySelector('tr[data-row] td').textContent`;
      await page().focus('thead button');
      const sorted = `document.querySelector('th[aria-sort]').getAttribute('aria-sort')`;
      await press('Enter');
      expect(await read(`[document.activeElement.closest('thead') !== null, ${sorted}]`)).toEqual([
        true,
        'ascending',
      ]);
      await press('Enter');
      expect(await read(`[document.activeElement.closest('thead') !== null, ${sorted}]`)).toEqual([
        true,
        'descending',
      ]);
      // The sort's answer is a failure: the table is gone, and its reader is at the way out of it.
      await run(`window.setBroken({ code: 'X_TEST', cause: 'the query failed', fix: 'retry' })`);
      expect(
        await read(
          `[document.activeElement.tagName, document.querySelector('thead th[aria-sort]')]`,
        ),
      ).toEqual(['BUTTON', null]);
      await run('window.setBroken(undefined)');
      const buttons = `[...document.querySelectorAll('nav button')]`;
      const pressed = (): Promise<unknown> => read(`${buttons}.indexOf(document.activeElement)`);
      await run(`${buttons}[0].focus()`);
      // 0..4 -> 5..9: Previous is drawn before Next, which is still the one pressed.
      await press('Enter');
      expect([await pressed(), await read(first)]).toEqual([1, expect.stringContaining('Row 5')]);
      // 10, 11: the last page, so Next is disabled and Previous takes the focus.
      await press('Enter');
      expect([await pressed(), await read(first)]).toEqual([0, expect.stringContaining('Row 10')]);
      await press('Enter');
      expect([await pressed(), await read(first)]).toEqual([0, expect.stringContaining('Row 5')]);
      // The first page draws no Previous: Next takes it.
      await press('Enter');
      expect([await pressed(), await read(first)]).toEqual([0, expect.stringContaining('Row 0')]);
      expect(await read('window.__errors')).toEqual([]);
    },
    HOOK_TIMEOUT_MS,
  );

  test(
    'taking a chip off, or all of them, by keyboard goes on in the field',
    async () => {
      await visit('keys');
      await mounted();
      const left = `[document.activeElement.id, document.querySelectorAll('[data-remove]').length]`;
      await run(`document.querySelector('[data-remove="a"]').focus()`);
      await press('Enter');
      expect(await read(left)).toEqual(['tags', 1]);
      await run(`document.querySelector('[data-clear]').focus()`);
      await press('Enter');
      expect(await read(left)).toEqual(['tags', 0]);
    },
    HOOK_TIMEOUT_MS,
  );
});

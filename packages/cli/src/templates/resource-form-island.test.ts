// `x g resource` emits a client entry, and this is what proves it is one. The form it used to emit
// was an ordinary `.tsx` with `createSignal`, `onSubmit` and `onInput` that no build ever compiled
// for a browser — server-rendered it loses every `on*` prop and reads each signal once, and nothing
// in the app imported it at all. So the assertions here are the ones a string test cannot make:
// the chunk builds, `mount` renders, the field tracks, and the submit posts what was typed.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no path API; `dirname`/`join` place the fixture's files under its app root.
import { dirname, join } from 'node:path';
import { mountIsland } from '@ultimat3/testing';
import { buildIslands, islandBundle } from '../island-bundle';
import { fixtureAppRoot } from './island-fixture';
import { names } from './naming';
import { resourceFiles } from './resource';
import { formIslandFiles } from './resource-form-island';

const DIR = 'apps/web/app/invoice';
/** Where the same `x g resource invoice` puts its page. Plural, so never the island's own folder. */
const PAGE = 'apps/web/app/invoices/page.tsx';
const ENTRY = `${DIR}/invoice-form.island.tsx`;
const ENDPOINT = '/api/invoice/create-invoice';
const LABELS = {
  title: 'Title',
  price: 'Price',
  submit: 'Save',
  saved: 'Saved',
  retry: 'Try again',
};
const PROPS = { endpoint: ENDPOINT, locale: 'en', currency: 'USD', labels: LABELS };
/** The registration — ten named imports, in the order the contract lists them, as Biome prints it. */
const REGISTRATION =
  'setSolidRuntime({\n    createContext,\n    useContext,\n    createSignal,\n    createMemo,\n    createEffect,\n    onCleanup,\n    createRoot,\n    getOwner,\n    runWithOwner,\n    untrack,\n  })';
/**
 * A string only an UN-SHAKEN solid-js carries: the live-source stream's symbol description, which
 * no island here reaches. `setSolidRuntime(solidRuntime)` from `import * as solidRuntime` kept it —
 * and the 100 kB around it, measured on 2.0.5 — in every chunk; the ten-pick registration lets
 * the bundler drop it. A string literal, so it survives minification; the negative control below
 * proves `dist/solid.js` really contains it.
 */
const NAMESPACE_ONLY = 'solid.LiveSource';

const emitted = (): readonly { path: string; contents: string }[] =>
  formIslandFiles(names('invoice'), DIR, 'apps/web/app/invoices').map((file) => ({
    path: file.path,
    contents: String(file.contents),
  }));

/** The slice's own stylesheet, which the form island imports. `x g resource` writes it; this test
 *  builds the island alone, so it supplies the one file the entry reaches outside its own. */
const withStylesheet = (
  files: readonly { path: string; contents: string }[],
): readonly { path: string; contents: string }[] => [
  ...files,
  { path: `${DIR}/ui.module.scss`, contents: '.item {\n  padding: 1rem;\n}\n' },
];

/**
 * Until the status line says something, a bounded number of macrotasks. The send is several awaits
 * deep inside `clientTransport` (dispatch, `response.text()`, the decode), so counting microtasks
 * pins the transport's internals rather than the form's outcome.
 */
async function statusSettled(mounted: { text(selector: string): string }): Promise<void> {
  for (let tick = 0; tick < 50; tick += 1) {
    if (mounted.text('[data-role="status"]') !== '') return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

const fetchStub = (
  calls: { url: string; body: unknown }[],
  ok = true,
): Readonly<Record<string, unknown>> => ({
  // The form sends through `clientTransport`, which calls `globalThis.fetch` — this stub — and
  // reads a real `Response`: status, headers, text.
  fetch: (url: string, init: { body: string }): Promise<Response> => {
    calls.push({ url, body: JSON.parse(init.body) as unknown });
    return Promise.resolve(Response.json(ok ? { id: 'created' } : {}, { status: ok ? 200 : 500 }));
  },
});

describe('unit · x g resource emits its form as a client entry', () => {
  // The states file ships WITH the entry, never after it: `x verify`'s `boundaries` step refuses an
  // island that declares none (`guards/island-without-states.ts`), so a generator that wrote only
  // the component would scaffold a slice that fails the app's own gate on the next command.
  test('the three files are the island, the states it can be photographed in, and its test', () => {
    expect(emitted().map((file) => file.path)).toEqual([
      `${DIR}/invoice-form.island.tsx`,
      `${DIR}/invoice-form.island.states.ts`,
      `${DIR}/invoice-form.island.test.ts`,
    ]);
  });

  /**
   * The `island({ src })` this file prints, RESOLVED — through `islandBundle`'s own resolver, the
   * one a real render uses. It said `'./invoice-form.island.tsx'`, which from the page the same
   * command writes resolves to `apps/web/app/invoices/invoice-form.island.tsx`: a path no build
   * ever bundles, so an author following the scaffold's own instruction got `X_ISLAND_INVALID`.
   */
  test('the src it tells the page to write resolves to the island it writes', () => {
    const files = resourceFiles('invoice', { surfaceDir: 'apps/web/app', feature: 'invoice' });
    const paths = files.map((file) => file.path);
    // The two files the specifier has to join, asserted present, or this test resolves a path
    // against a page or an island the generator stopped writing.
    expect(paths).toContain(ENTRY);
    expect(paths).toContain(PAGE);

    const source = String(files.find((file) => file.path === ENTRY)?.contents ?? '');
    const src = /src: '(?<src>[^']+)'/.exec(source)?.groups?.['src'] ?? '';
    const bundle = islandBundle([
      {
        file: ENTRY,
        moduleId: 'invoice-form',
        url: '/islands/invoice-form-0.js',
        code: '',
        bytes: 0,
        imports: [],
      },
    ]);
    expect(bundle.resolverFor(PAGE)(src)).toBe('/islands/invoice-form-0.js');
  });

  test('the entry registers the Solid runtime before it renders anything', () => {
    const source = emitted()[0]?.contents ?? '';
    // Order is the whole assertion: `<UiProvider>` reads the registration at render time, so a
    // `setSolidRuntime` below the `render()` call is a line that exists and never runs in time.
    expect(source.indexOf(REGISTRATION)).toBeGreaterThan(-1);
    expect(source.indexOf(REGISTRATION)).toBeLessThan(source.indexOf('render('));
    // Named imports, never the namespace: `setSolidRuntime(solidRuntime)` from
    // `import * as solidRuntime` keeps every export of solid-js alive in the chunk (108.8 kB
    // minified, measured), and the bundle case below is what proves the shaking actually happens.
    expect(source).not.toMatch(/^import \* as /m);
  });

  test('the island sends through clientTransport and never calls fetch itself', () => {
    const source = emitted()[0]?.contents ?? '';
    // Plan 101: every browser request crosses the one seam. A raw `fetch(` here is a scaffolded
    // app shipping the bypass on its first command.
    expect(source).toContain("import { clientTransport } from '@ultimat3/core';");
    expect(source).not.toMatch(/\bfetch\(/);
  });
});

describe('unit · the form x g resource emits ships a shaken solid-js', () => {
  // The build is the whole cost of this case: a `Bun.build` with the Solid transform, seconds and
  // not milliseconds — 3.9 s alone, over 5 s under the gate's three workers, where Bun's 5 s
  // default fails a test about what the chunk CONTAINS. The file's own budget, as the mounting
  // cases below declare.
  test('the chunk carries the ten the contract names and not the exports nothing calls', async () => {
    using root = await fixtureAppRoot('resource-form-shaken', withStylesheet(emitted()));
    const chunk = (await buildIslands(root.path, { only: ENTRY })).chunks[0];
    expect(chunk?.code).not.toContain(NAMESPACE_ONLY);
    // The negative control: the marker IS in Solid's production core, so the line above asserts
    // something a namespace registration would fail rather than a string in neither file.
    const solid = Bun.resolveSync('solid-js/package.json', import.meta.dir);
    expect(await Bun.file(join(dirname(solid), 'dist/solid.js')).text()).toContain(NAMESPACE_ONLY);
  }, 60_000);
});

describe('unit · the form x g resource emits actually mounts', () => {
  test('it replaces the shell, tracks the fields and posts the create input', async () => {
    const calls: { url: string; body: unknown }[] = [];
    using root = await fixtureAppRoot('resource-form', withStylesheet(emitted()));
    using mounted = await mountIsland({
      build: buildIslands,
      root: root.path,
      file: ENTRY,
      props: PROPS,
      shell: '<article>server</article>',
      globals: fetchStub(calls),
    });

    expect(mounted.find('article')).toBeNull();
    expect(mounted.code).not.toMatch(/\bReact\b/);

    const title = mounted.find('input[aria-label="Title"]');
    const price = mounted.find('input[aria-label="Price"]');
    expect(title).not.toBeNull();
    expect(price).not.toBeNull();
    if (title !== null) title.value = 'First invoice';
    if (price !== null) price.value = '12.50';
    // `false` means no handler ran — an island whose onInput never reached the DOM is
    // indistinguishable from a selector typo otherwise.
    expect(mounted.fire(title, 'input')).toBe(true);
    expect(mounted.fire(price, 'input')).toBe(true);
    expect(mounted.fire('form', 'submit', { preventDefault: (): void => {} })).toBe(true);
    await statusSettled(mounted);

    // The create action's input: `$view(['title', 'price'])`, the price as integer minor units.
    // It posted `{ title }` to an action taking `{ id, orgId }` — a 400 on the first submit.
    const body = { title: 'First invoice', price: { minor: 1250, currency: 'USD' } };
    expect(calls).toEqual([{ url: ENDPOINT, body }]);
    // The signal reached the DOM: an eager JSX factory renders '' here and never runs again.
    expect(mounted.text('[data-role="status"]')).toBe(LABELS.saved);
  }, 60_000);

  /**
   * A rejected `fetch` is the whole reason `labels.retry` exists, and it was the one outcome the
   * form could not reach: `setState(response.ok ? …)` runs only where a RESPONSE arrived, so
   * offline, a DNS failure or an aborted request left `state` at `'idle'`, the status line empty,
   * and the rejection escaping `void send()` with nothing to catch it. Every app that ever ran
   * `x g resource` inherited it.
   */
  test('a fetch that REJECTS still reaches the retry label', async () => {
    using root = await fixtureAppRoot('resource-form-offline', withStylesheet(emitted()));
    using mounted = await mountIsland({
      build: buildIslands,
      root: root.path,
      file: ENTRY,
      props: PROPS,
      // A `TypeError` is what a browser rejects `fetch` with. Input to the code under test, never
      // this test's own verdict.
      globals: { fetch: (): Promise<never> => Promise.reject(new TypeError('Failed to fetch')) },
    });

    expect(mounted.fire('form', 'submit', { preventDefault: (): void => {} })).toBe(true);
    await statusSettled(mounted);

    expect(mounted.text('[data-role="status"]')).toBe(LABELS.retry);
  }, 60_000);

  // A double click stored two rows. What it is: the same text again within a moment, whether or not
  // the first was answered in between. Everything else a person does is sent.
  test('a double click writes once; an edit, and a second try at a stalled save, are sent', async () => {
    const calls: unknown[] = [];
    let now = 5_000;
    let stalls = false;
    using root = await fixtureAppRoot('resource-form-double', withStylesheet(emitted()));
    using mounted = await mountIsland({
      build: buildIslands,
      root: root.path,
      file: ENTRY,
      props: PROPS,
      globals: {
        performance: { now: () => now },
        fetch: (_url: string, init: { body: string }): Promise<Response> => {
          calls.push((JSON.parse(init.body) as { title: unknown }).title);
          return stalls ? new Promise(() => {}) : Promise.resolve(Response.json({ id: 'x' }));
        },
      },
    });
    const type = (label: string, value: string): void => {
      const field = mounted.find(`input[aria-label="${label}"]`);
      if (field !== null) field.value = value;
      expect(mounted.fire(field, 'input')).toBe(true);
    };
    const submit = async (): Promise<void> => {
      mounted.fire('form', 'submit', { preventDefault: () => {} });
      for (let turn = 0; turn < 10; turn += 1) await new Promise((next) => setTimeout(next, 0));
    };
    type(LABELS.price, '12.50');
    type(LABELS.title, 'first');

    // Answered between the two clicks, as a server beside the browser does.
    await submit();
    now += 300;
    await submit();
    expect(calls).toEqual(['first']);

    // Edited at once: another row, never dropped.
    stalls = true;
    type(LABELS.title, 'second');
    await submit();
    expect(calls).toEqual(['first', 'second']);

    // That one never answers. Clicked again after a while, it is sent again.
    now += 300;
    await submit();
    expect(calls).toHaveLength(2);
    now += 2_000;
    await submit();
    expect(calls).toEqual(['first', 'second', 'second']);
  }, 60_000);

  // "Not saved", then the same text again at once: that is a second try, and it was dropped in silence.
  test('after a save that failed the same text is sent again; the double click beside it is not', async () => {
    const saves: { title: unknown; settle: ReturnType<typeof Promise.withResolvers<Response>> }[] =
      [];
    let now = 5_000;
    using root = await fixtureAppRoot('resource-form-retry', withStylesheet(emitted()));
    using mounted = await mountIsland({
      build: buildIslands,
      root: root.path,
      file: ENTRY,
      props: PROPS,
      globals: {
        performance: { now: () => now },
        fetch: (_url: string, init: { body: string }): Promise<Response> => {
          const settle = Promise.withResolvers<Response>();
          saves.push({ title: (JSON.parse(init.body) as { title: unknown }).title, settle });
          return settle.promise;
        },
      },
    });
    const turns = async (): Promise<void> => {
      for (let turn = 0; turn < 10; turn += 1) await new Promise((next) => setTimeout(next, 0));
    };
    const save = async (title: string): Promise<void> => {
      for (const [label, value] of [
        [LABELS.price, '12.50'],
        [LABELS.title, title],
      ]) {
        const field = mounted.find(`input[aria-label="${label}"]`);
        if (field !== null) field.value = value ?? '';
        mounted.fire(field, 'input');
      }
      mounted.fire('form', 'submit', { preventDefault: () => {} });
      await turns();
    };
    const offline = async (at: number): Promise<void> => {
      saves[at]?.settle.reject(new TypeError('Failed to fetch'));
      await turns();
    };

    await save('first');
    await offline(0);
    expect(mounted.text('[data-role="status"]')).toBe(LABELS.retry);
    now += 400;
    await save('first');
    expect(saves.map(({ title }) => title)).toEqual(['first', 'first']);

    // An older save that fails between the two clicks of a newer one opens nothing for them.
    await save('second');
    await offline(1);
    now += 100;
    await save('second');
    expect(saves.map(({ title }) => title)).toEqual(['first', 'first', 'second']);
  }, 60_000);

  // The mutation, run rather than described. `setSolidRuntime` had zero non-test callers when this
  // template was written (issue #246), so the line most likely to be "tidied away" is the one that
  // makes the rest work — and what it must produce when it goes is the CODE, not a stack trace.
  test('deleting setSolidRuntime from the entry throws X_UI_RUNTIME_MISSING', async () => {
    const mutated = withStylesheet(emitted()).map((file) =>
      file.path === ENTRY
        ? { ...file, contents: file.contents.replace(`${REGISTRATION};`, '') }
        : file,
    );
    using root = await fixtureAppRoot('resource-form-no-runtime', mutated);

    await expect(
      mountIsland({ build: buildIslands, root: root.path, file: ENTRY, props: PROPS }),
    ).rejects.toBeUltimateError('X_UI_RUNTIME_MISSING');
  }, 60_000);
});

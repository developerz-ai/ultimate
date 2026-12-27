// `drawToasts` beside `Toaster` in a real Chrome, both over the regions a server render left: the
// same HTML for the same toasts, the same names and politeness for a screen reader, the same place
// on the screen, and the same answer to the keyboard. The note a write leaves on the next page is
// in the list when `mount()` returns. Skips with no Chrome, unless E2E_BROWSER_REQUIRED=1.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path API — nothing native joins paths.
import { join } from 'node:path';
import type { SleepClock } from '@ultimat3/core';
import { renderToHtml, stylesFor } from '@ultimat3/render/server';
import { findChrome } from '@ultimat3/scraping/cdp';
import { DEFAULT_CDP_TIMEOUT_MS, E2E_BROWSER_OPEN_MS } from '@ultimat3/testing';
import type { ShotSession } from '../src/browser-launcher-port';
import { cdpShotDriver } from '../src/cdp-shot-driver';
import { buildIslands } from '../src/island-bundle';
import type { FixtureApp } from '../src/templates/island-fixture';
import { fixtureAppRoot } from '../src/templates/island-fixture';
import { documentFor, PLAIN_ISLAND, SOLID_ISLAND } from './ui-draw-toasts-fixture';

// After `@ultimat3/render/server`: its `.tsx` loader is what compiles the component below.
const { INERT_TOAST_ENV, Toaster, toastStore } = await import('@ultimat3/ui');

const ISLANDS = { plain: PLAIN_ISLAND, solid: SOLID_ISLAND } as const;
type Kind = keyof typeof ISLANDS;
const KINDS = ['plain', 'solid'] as const;
/** A note as a write leaves it on the page: what `show()` takes, as JSON. */
type Note = Readonly<Record<string, string>>;
const fileOf = (kind: Kind): string => `apps/web/site/${kind}.island.tsx`;

interface SassApi {
  compileString(source: string, options: { readonly url: URL }): { readonly css: string };
}
const sass = (await import(
  Bun.resolveSync('sass', join(import.meta.dir, '..', '..', 'render'))
)) as SassApi;
const global = async (relative: string): Promise<string> => {
  const path = join(import.meta.dir, '..', '..', 'ui', 'src', relative);
  return sass.compileString(await Bun.file(path).text(), { url: Bun.pathToFileURL(path) }).css;
};

const clock: SleepClock = {
  now: () => new Date(),
  monotonic: () => performance.now(),
  // real-clock: the poll waits on Chrome, another process, which no fake timer moves.
  sleep: (ms) => Bun.sleep(ms),
};

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const STEP_MS = 20_000;
const HOOK_TIMEOUT_MS = E2E_BROWSER_OPEN_MS + 30_000 + 4 * DEFAULT_CDP_TIMEOUT_MS;

describe.skipIf(chrome === undefined && !required)('a toast region with and without Solid', () => {
  let app: FixtureApp | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let session: ShotSession | undefined;

  const page = () => session?.page ?? expect.unreachable('no browser session');
  const read = async (expression: string): Promise<unknown> =>
    JSON.parse(String(await page().evaluate(`JSON.stringify(${expression} ?? null)`)));
  const visit = async (kind: Kind, note: Note | null = null): Promise<void> => {
    const search = `note=${encodeURIComponent(JSON.stringify(note))}`;
    await page().goto(`http://localhost:${String(server?.port)}/${kind}?${search}`);
    const started = clock.monotonic();
    while ((await read('window.__done')) !== true) {
      if (clock.monotonic() - started > STEP_MS) expect.unreachable(`${kind} never mounted`);
      await clock.sleep(25);
    }
    expect(await read('window.__errors')).toEqual([]);
  };
  /** Runs `body` on the page of each kind, and answers what each page said. */
  const onBoth = async (
    body: () => Promise<unknown>,
    note?: Note,
  ): Promise<Record<Kind, unknown>> => {
    const answers: Partial<Record<Kind, unknown>> = {};
    for (const kind of KINDS) {
      await visit(kind, note);
      answers[kind] = await body();
      // A measuring that upsets the browser says so here, and in an app's error reports.
      expect([kind, await read('window.__errors')]).toEqual([kind, []]);
    }
    return answers as Record<Kind, unknown>;
  };

  beforeAll(async () => {
    app = await fixtureAppRoot(
      'ui-draw-toasts',
      KINDS.map((kind) => ({ path: fileOf(kind), contents: ISLANDS[kind] })),
    );
    const bundle = await buildIslands(app.path);
    const region = (props: Partial<Parameters<typeof Toaster>[0]> & { label: string }) =>
      renderToHtml(
        Toaster({ store: toastStore(INERT_TOAST_ENV), dismissLabel: 'Dismiss', ...props }),
      );
    const regions = [
      await region({ label: 'Notifications' }),
      await region({
        label: 'Alerts',
        politeness: 'assertive',
        placement: 'block-start-inline-end',
      }),
    ].join('');
    const css = [
      await global('tokens/theme.scss'),
      await global('tokens/reset.scss'),
      stylesFor('site'),
    ].join('\n');
    server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const { pathname, searchParams } = new URL(request.url);
        const asset = bundle.assetAt(pathname);
        if (asset !== undefined) {
          return new Response(asset.code, { headers: { 'content-type': 'text/javascript' } });
        }
        const kind = KINDS.find((one) => pathname === `/${one}`);
        const chunk = bundle.chunks.find((one) => kind !== undefined && one.file === fileOf(kind));
        if (chunk === undefined) return new Response(null, { status: 404 });
        const note = searchParams.get('note') ?? 'null';
        return new Response(documentFor({ url: chunk.url, css, regions, note }), {
          headers: { 'content-type': 'text/html' },
        });
      },
    });
    if (chrome === undefined) expect.unreachable('E2E_BROWSER_REQUIRED=1 and no Chrome was found');
    session = await cdpShotDriver({
      executablePath: chrome,
      viewport: { width: 1024, height: 900 },
    }).open({
      name: 'ui draw toasts',
      rules: { allowHosts: ['localhost'] },
      clock,
      timeoutMs: DEFAULT_CDP_TIMEOUT_MS,
    });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await session?.close();
    server?.stop(true);
    app?.[Symbol.dispose]();
  }, E2E_BROWSER_OPEN_MS);

  /** Three toasts below, three above: every tone, a title, an action. None runs out. */
  const SIX = `[
    ['__polite', { message: 'Saved', tone: 'success' }],
    ['__polite', { message: 'It is <b>live</b>', title: 'Published', tone: 'info' }],
    ['__polite', { message: 'Deleted', action: { label: 'Undo', onAction: () => { window.__undone = true; } } }],
    ['__alerts', { message: 'Refused', tone: 'danger' }],
    ['__alerts', { message: 'Nearly full', tone: 'warning' }],
    ['__alerts', { message: 'New', tone: 'accent', title: 'Look' }],
  ].forEach(([store, toast]) => window[store].show({ dwell: 'sticky', ...toast }))`;
  /** The elements and texts under a node: attributes by name, and none of a runtime's markers. */
  const TREE = `function tree(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.data;
    const attributes = [...node.attributes].map(({ name, value }) => name + '=' + value).sort();
    const inside = [...node.childNodes].filter((one) => one.nodeType !== Node.COMMENT_NODE);
    return [node.localName, attributes, inside.map(tree).filter((one) => one !== '')];
  }`;
  /** The next frame is painted and every toast has moved in. */
  const settled = `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
    .then(() => Promise.allSettled(document.getAnimations().map((one) => one.finished))).then(() => true)`;
  const show = async (toasts: string): Promise<void> => {
    await page().evaluate(`(${toasts}, ${settled})`);
  };

  test(
    'the same toasts are the same HTML, in the same place',
    async () => {
      const { plain, solid } = await onBoth(async () => {
        await show(SIX);
        return read(`{
          html: (${TREE})(document.getElementById('toasts')),
          boxes: [...document.querySelectorAll('#toasts li, #toasts button')].map((el) => {
            const { x, y, width, height } = el.getBoundingClientRect();
            return [x, y, width, height];
          }),
        }`);
      });
      expect(JSON.stringify(solid)).toContain('It is <b>live</b>');
      // Clear of the bar at its own edge: the upper stack under 48px, the lower one above 80px.
      for (const rests of ['48px', '80px'])
        expect(JSON.stringify(solid)).toContain(`style=--toast-rests: ${rests}`);
      expect(plain).toEqual(solid);
    },
    STEP_MS * 3,
  );

  test(
    'a screen reader meets the same regions, toasts and buttons',
    async () => {
      const { plain, solid } = await onBoth(async () => {
        await show(SIX);
        const nodes = await page().accessibility(
          ['section', 'ol', 'li', 'button'].map((tag) => `#toasts ${tag}`).join(', '),
        );
        return nodes.map(({ role, name }) => `${role} ${name}`);
      });
      // Two regions with a list each, three toasts in both, a button to close each and one Undo.
      expect(solid).toHaveLength(2 + 2 + 6 + 7);
      for (const said of ['region Notifications', 'region Alerts', 'button Undo', 'button Dismiss'])
        expect(solid).toContain(said);
      expect(plain).toEqual(solid);
    },
    STEP_MS * 3,
  );

  test(
    'a toast takes no focus, a new one leaves it on the button it is on, and Enter closes',
    async () => {
      const where = `(document.activeElement?.closest('li')?.textContent ?? document.activeElement?.id)`;
      const { plain, solid } = await onBoth(async () => {
        const steps: unknown[] = [];
        await page().focus('#before');
        await show(SIX);
        steps.push(await read(where));
        await page().press('Tab');
        steps.push(await read(where));
        await show(`window.__polite.dismiss(window.__polite.queue().items[1].id)`);
        steps.push(await read(where));
        await page().press('Tab');
        await page().press('Enter');
        steps.push(await read('window.__undone'));
        steps.push(await read(`document.querySelectorAll('#toasts li').length`));
        return steps;
      });
      expect(solid).toEqual(['before', 'Saved×', 'Saved×', true, 4]);
      expect(plain).toEqual(solid);
    },
    STEP_MS * 4,
  );

  test(
    'the pointer or the focus on a toast stops its time, and closing the toast lets go of both',
    async () => {
      const { plain, solid } = await onBoth(async () => {
        await page().evaluate(`(() => {
          window.__held = new Set();
          const { hold, release } = window.__polite;
          window.__polite.hold = (reason) => { window.__held.add(reason); hold(reason); };
          window.__polite.release = (reason) => { window.__held.delete(reason); release(reason); };
          return true;
        })()`);
        const held = `[...window.__held]`;
        const steps: unknown[] = [];
        await page().focus('#before');
        await show(`window.__polite.show({ message: 'one', dwell: 'sticky' })`);
        await page().press('Tab');
        steps.push(await read(held));
        await page().press('Enter');
        steps.push(await read(held));
        await show(`window.__polite.show({ message: 'two', dwell: 'sticky' })`);
        await page().click('#toasts li button');
        await show('0');
        steps.push(await read(held));
        return steps;
      });
      expect(solid).toEqual([['focus'], [], []]);
      expect(plain).toEqual(solid);
    },
    STEP_MS * 4,
  );

  test(
    'a write’s note is in the list when mount() returns, a toast when show() does, none after the stop',
    async () => {
      const count = `document.querySelectorAll('#toasts li').length`;
      const { plain, solid } = await onBoth(
        async () => ({
          atMount: await read('window.__mounted'),
          // One expression, so one task: nothing the page put off has run when the list is read.
          atShow: await read(`(window.__polite.show({ message: 'Again' }), ${count})`),
          later: await read(count),
          stopped: await read(`(window.__stop(), ${count})`),
        }),
        { message: 'Saved', tone: 'success' },
      );
      expect(plain).toEqual({ atMount: 1, atShow: 2, later: 2, stopped: 0 });
      // Solid draws at its own flush, after both: 0 and 1 where the line above has 1 and 2.
      expect(solid).toMatchObject({ later: 2, stopped: 0 });
    },
    STEP_MS * 3,
  );
});

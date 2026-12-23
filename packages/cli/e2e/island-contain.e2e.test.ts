// The islands of one page's group in a real Chrome, on the one Solid they share: whatever one of
// them throws is reported once through the framework's client error script, and the others still
// answer a click and still share a module's signal. Skips with no Chrome, unless
// E2E_BROWSER_REQUIRED=1.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { clearRoutes, defineRoute, island, registerRoute } from '@ultimat3/render';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from '@ultimat3/testing';
import {
  DEFAULT_CDP_TIMEOUT_MS,
  E2E_BROWSER_OPEN_MS,
  openE2eBrowser,
  openE2eBrowserIfAvailable,
} from '@ultimat3/testing';
import {
  CLIENT_ERRORS_PATH,
  CLIENT_ERRORS_SCRIPT_PATH,
  clientErrorsScript,
} from '../src/client-errors-script';
import { buildIslands } from '../src/island-bundle';
import { islandRoutes } from '../src/island-routes';
import { appRoutes } from '../src/runtime-render';
import type { FixtureApp } from '../src/templates/island-fixture';
import { fixtureAppRoot } from '../src/templates/island-fixture';

const BUILD_ID = 'contain-build';
/** Where an island can throw once it is up: each is a button that makes it happen. */
const SITES = ['effect', 'expression', 'component', 'async', 'inner-root', 'handler'] as const;

const FAILS = `
import { createEffect, createMemo, createRoot, createSignal, Show } from 'solid-js';
import { render } from '@solidjs/web';
const boom = (at: string): never => { throw new TypeError('broke in ' + at); };
const Boom = () => boom('component');
function Fails() {
  const [at, setAt] = createSignal('');
  createEffect(() => at(), (now) => { if (now === 'effect') boom(now); });
  createRoot(() => { createEffect(() => at(), (now) => { if (now === 'inner-root') boom(now); }); });
  const later = createMemo(async () => { const now = at(); await 0; if (now === 'async') boom(now); return now; });
  return (
    <div>
      {${JSON.stringify(SITES)}.map((site) => (
        <button id={site} onClick={() => (site === 'handler' ? boom(site) : setAt(site))}>{site}</button>
      ))}
      <p>{at() === 'expression' ? boom('expression') : at()}</p>
      <Show when={at() === 'component'}><Boom /></Show>
      <i>{later()}</i>
    </div>
  );
}
export function mount(el: HTMLElement): () => void {
  el.textContent = '';
  return render(() => <Fails />, el);
}
`;
const COUNTER = (name: string): string => `
import { createSignal } from 'solid-js';
import { render } from '@solidjs/web';
import { picked } from './picked';
export function mount(el: HTMLElement): () => void {
  el.textContent = '';
  const [count, setCount] = createSignal(0);
  return render(() => <button id="${name}" onClick={() => setCount((n) => n + 1)}>{count()} {picked[0]()}</button>, el);
}
`;
const PICKER = `
import { render } from '@solidjs/web';
import { picked } from './picked';
export function mount(el: HTMLElement): () => void {
  el.textContent = '';
  return render(() => <button id="picker" onClick={() => picked[1]('blue')}>pick</button>, el);
}
`;
const FIRST = `
import { createSignal } from 'solid-js';
import { render } from '@solidjs/web';
import { mountOver } from '@ultimat3/render/client';
const [missing] = createSignal<{ name: string } | undefined>(undefined);
export const mount = (el: HTMLElement) =>
  mountOver(el, (root) => render(() => <p>{(missing() as { name: string }).name}</p>, root));
`;
const PICKED = `import { createSignal } from 'solid-js';\nexport const picked = createSignal('none');\n`;
const declares = (names: readonly string[]): string =>
  names.map((name) => `island({ src: './${name}.island.tsx' });\n`).join('');

const PAGES = { post: ['fails', 'counter', 'picker'], first: ['first', 'other'] } as const;
const FILES = [
  { path: 'apps/web/app/post/fails.island.tsx', contents: FAILS },
  { path: 'apps/web/app/post/counter.island.tsx', contents: COUNTER('counter') },
  { path: 'apps/web/app/post/picker.island.tsx', contents: PICKER },
  { path: 'apps/web/app/post/picked.ts', contents: PICKED },
  { path: 'apps/web/app/post/page.tsx', contents: declares(PAGES.post) },
  { path: 'apps/web/app/first/first.island.tsx', contents: FIRST },
  { path: 'apps/web/app/first/other.island.tsx', contents: COUNTER('other') },
  { path: 'apps/web/app/first/picked.ts', contents: PICKED },
  { path: 'apps/web/app/first/page.tsx', contents: declares(PAGES.first) },
];

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const BUILD_MS = 30_000;
const WAIT_MS = 15_000;

// At file scope: a hook in a skipped block never runs, and what was registered would stay.
afterAll(() => {
  clearRoutes();
});

interface Report {
  readonly kind: string;
  readonly message: string;
}

describe.skipIf(chrome === undefined && !required)('an uncaught error in a grouped island', () => {
  let app: FixtureApp | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let browser: E2eBrowser | undefined;
  let reports: Report[] = [];

  const page = () => browser?.page ?? expect.unreachable('no browser was opened');
  const reads = (id: string, text: string) =>
    page().waitFor(
      `document.getElementById(${JSON.stringify(id)})?.textContent === ${JSON.stringify(text)}`,
      `#${id} to read ${text}`,
      WAIT_MS,
    );
  const click = (id: string) =>
    page().evaluate(`void document.getElementById(${JSON.stringify(id)}).click()`);
  const open = async (path: string, booted: number): Promise<void> => {
    await page().goto(`http://localhost:${String(server?.port)}${path}`);
    await page().waitFor(
      `document.querySelectorAll('[data-x-mounted],[data-x-failed]').length === ${String(booted)}`,
      `${String(booted)} islands to boot on ${path}`,
      WAIT_MS,
    );
  };
  const reported = async (): Promise<readonly Report[]> => {
    const until = performance.now() + WAIT_MS;
    // real-clock: the report crosses from Chrome, another process, which no fake timer moves
    while (reports.length === 0 && performance.now() < until) await Bun.sleep(10);
    // real-clock: "reported once" has no event; only Chrome, given time, could report it again
    await Bun.sleep(100);
    return reports;
  };

  beforeAll(async () => {
    clearRoutes();
    app = await fixtureAppRoot('contain-e2e', FILES);
    const bundle = await buildIslands(app.path);
    for (const [name, islands] of Object.entries(PAGES)) {
      const rendered = islands.map((one) => island({ src: `./${one}.island.tsx` }));
      registerRoute({
        file: `apps/web/app/${name}/page.tsx`,
        config: defineRoute({
          render: 'ssr',
          hydrate: 'idle',
          offline: 'network-only',
          budget: { js: '500kb' },
          meta: () => ({ title: name, description: name }),
        }),
        component: (() => rendered.map((One) => One({ children: 'from the server' }))) as never,
      });
    }
    const handler = httpServer({
      routes: [
        ...islandRoutes(() => bundle),
        ...appRoutes({
          buildId: BUILD_ID,
          resolveIsland: (file) => bundle.resolverFor(file),
          appHead: `<script src="${CLIENT_ERRORS_SCRIPT_PATH}" data-build="${BUILD_ID}"></script>`,
        }),
      ],
      role: 'web',
      config: defineHttpConfig({ dev: true, buildId: BUILD_ID, rateLimit: { scope: 'process' } }),
    });
    server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === CLIENT_ERRORS_SCRIPT_PATH) {
          return new Response(clientErrorsScript(), {
            headers: { 'content-type': 'text/javascript' },
          });
        }
        if (pathname !== CLIENT_ERRORS_PATH) return handler.fetch(request);
        reports.push((await request.json()) as Report);
        return new Response(null, { status: 204 });
      },
    });
    browser = await (required ? openE2eBrowser() : openE2eBrowserIfAvailable());
    if (browser === undefined) expect.unreachable('E2E_BROWSER_REQUIRED=1 and no Chrome was found');
  }, E2E_BROWSER_OPEN_MS + BUILD_MS);

  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
    app?.[Symbol.dispose]();
  }, E2E_BROWSER_OPEN_MS);

  const TIMEOUT_MS = 8 * DEFAULT_CDP_TIMEOUT_MS + 2 * WAIT_MS;

  test.each([...SITES])(
    'in its %s: reported once, and the other islands keep working',
    async (site) => {
      reports = [];
      await open('/post', 3);
      await click('counter');
      await reads('counter', '1 none');
      await click(site);
      const [report, ...more] = await reported();
      expect(report?.kind).toBe('error');
      expect(report?.message).toContain(`broke in ${site}`);
      expect(more).toEqual([]);
      await click('counter');
      await click('picker');
      await reads('counter', '2 blue');
    },
    TIMEOUT_MS,
  );

  test(
    'on its first render: the server markup is back, the island is marked, the other works',
    async () => {
      reports = [];
      await open('/first', 2);
      const failed = String(
        await page().evaluate(`document.querySelector('[data-x-failed]').textContent`),
      );
      expect(failed).toContain('from the server');
      expect((await reported()).map((one) => one.kind)).toEqual(['island']);
      await click('other');
      await reads('other', '1 none');
    },
    TIMEOUT_MS,
  );
});

// A frame's island beside a page's in a real Chrome (#1773): the page the handler renders, booted by
// the hydration runtime it carries. It downloads one Solid, both islands answer a click, and an
// error in one leaves the other working. Skips with no Chrome, unless E2E_BROWSER_REQUIRED=1.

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
import type { IslandBundle } from '../src/island-bundle';
import { buildIslands } from '../src/island-bundle';
import { islandRoutes } from '../src/island-routes';
import { appRoutes } from '../src/runtime-render';
import type { FixtureApp } from '../src/templates/island-fixture';
import { fixtureAppRoot } from '../src/templates/island-fixture';

const BUILD_ID = 'route-share-build';
const BELL = '~/apps/web/shared/bell.island.tsx';

const counter = (name: string, onThird = ''): string => `
import { createEffect, createSignal } from 'solid-js';
import { render } from '@solidjs/web';
export function mount(el: HTMLElement): () => void {
  el.textContent = '';
  return render(() => {
    const [count, setCount] = createSignal(0);
    createEffect(() => count(), (now) => { if (now === 3) { ${onThird} } });
    return <button id="${name}" onClick={() => setCount((n) => n + 1)}>{'${name} ' + count()}</button>;
  }, el);
}
`;
const FILES = [
  { path: BELL.slice(2), contents: counter('bell', "throw new TypeError('the bell broke');") },
  {
    path: 'apps/web/shared/frame.tsx',
    contents: `const Bell = island({ src: '${BELL}' });\nexport const Frame = (p: { children: unknown }) => <div><Bell />{p.children}</div>;\n`,
  },
  { path: 'apps/web/app/feed/list.island.tsx', contents: counter('list') },
  {
    path: 'apps/web/app/feed/page.tsx',
    contents: `import { Frame } from '../../shared/frame';\nconst List = island({ src: './list.island.tsx' });\nexport const Page = () => <Frame><List /></Frame>;\n`,
  },
  {
    path: 'apps/web/app/about/page.tsx',
    contents: `import { Frame } from '../../shared/frame';\nexport const Page = () => <Frame>about</Frame>;\n`,
  },
];

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const BUILD_MS = 30_000;
const WAIT_MS = 15_000;

// At file scope: a hook in a skipped block never runs, and what was registered would stay.
afterAll(() => {
  clearRoutes();
});

describe.skipIf(chrome === undefined && !required)('islands sharing one Solid download', () => {
  let app: FixtureApp | undefined;
  let bundle: IslandBundle | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let browser: E2eBrowser | undefined;
  /** Every `/islands/*` file the server answered since the last `open`. */
  let served: string[] = [];

  const page = () => browser?.page ?? expect.unreachable('no browser was opened');
  const text = async (id: string): Promise<string> =>
    String(await page().evaluate(`document.getElementById('${id}')?.textContent ?? ''`));
  const click = async (id: string, then: string): Promise<void> => {
    await page().evaluate(`document.getElementById('${id}').click()`);
    await page().waitFor(
      `document.getElementById('${id}')?.textContent === ${JSON.stringify(then)}`,
      `#${id} to read ${then}`,
      WAIT_MS,
    );
  };
  const open = async (path: string, islands: number): Promise<void> => {
    served = [];
    await page().goto(`http://localhost:${String(server?.port)}${path}`);
    await page().waitFor(
      `document.querySelectorAll('[data-x-mounted]').length === ${String(islands)}`,
      `${String(islands)} mounted islands on ${path}`,
      WAIT_MS,
    );
  };

  beforeAll(async () => {
    clearRoutes();
    app = await fixtureAppRoot('route-share-e2e', FILES);
    const built = await buildIslands(app.path);
    bundle = built;
    const Bell = island({ src: BELL });
    const List = island({ src: './list.island.tsx' });
    for (const [name, body] of [
      ['feed', () => [Bell({ children: 'bell' }), List({ children: 'list' })]],
      ['about', () => [Bell({ children: 'bell' }), 'about']],
    ] as const) {
      registerRoute({
        file: `apps/web/app/${name}/page.tsx`,
        config: defineRoute({
          render: 'ssr',
          hydrate: 'idle',
          offline: 'network-only',
          budget: { js: '500kb' },
          meta: () => ({ title: name, description: name }),
        }),
        component: body as never,
      });
    }
    const handler = httpServer({
      routes: [
        ...islandRoutes(() => built),
        ...appRoutes({ buildId: BUILD_ID, resolveIsland: (file) => built.resolverFor(file) }),
      ],
      role: 'web',
      config: defineHttpConfig({ dev: true, buildId: BUILD_ID, rateLimit: { scope: 'process' } }),
    });
    server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const { pathname } = new URL(request.url);
        if (pathname.startsWith('/islands/')) served.push(pathname);
        return handler.fetch(request);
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

  const TIMEOUT_MS = 6 * DEFAULT_CDP_TIMEOUT_MS + WAIT_MS;

  test(
    'the page downloads one Solid, and each island answers a click',
    async () => {
      await open('/feed', 2);
      expect(new Set(served).size).toBe(3);
      expect(served.filter((path) => path.startsWith('/islands/vendor-solid.'))).toHaveLength(1);
      await click('bell', 'bell 1');
      await click('list', 'list 1');
      expect(await text('bell')).toBe('bell 1');
    },
    TIMEOUT_MS,
  );

  test(
    'an error one island never catches leaves the other working',
    async () => {
      await open('/feed', 2);
      await click('bell', 'bell 1');
      await click('bell', 'bell 2');
      await page().evaluate(`document.getElementById('bell').click()`);
      await click('list', 'list 1');
      await click('list', 'list 2');
    },
    TIMEOUT_MS,
  );

  test(
    'a page with the frame alone boots the self-contained file and loads no vendor',
    async () => {
      await open('/about', 1);
      const own = bundle?.chunks.find((one) => one.file === BELL.slice(2) && !one.routes);
      expect([...new Set(served)]).toEqual([own?.url ?? '']);
      await click('bell', 'bell 1');
    },
    TIMEOUT_MS,
  );
});

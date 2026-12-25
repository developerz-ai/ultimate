// An app no island of which queues a write is served a page boot without the outbox. What that must
// never cost is a write: one made on an earlier build of the app, the moment the network went, is on
// this browser's disk, and the page of the later build sends it, once. A real Chrome, the framework's
// own document and both boots as the CLI builds them. Skips with no Chrome, unless E2E_BROWSER_REQUIRED=1.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { actionPath, userActor } from '@ultimat3/core';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { clearRoutes, defineRoute, island, registerRoute } from '@ultimat3/render';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser, E2eTab } from '@ultimat3/testing';
import {
  DEFAULT_CDP_TIMEOUT_MS,
  E2E_BROWSER_OPEN_MS,
  openE2eBrowser,
  openE2eBrowserIfAvailable,
} from '@ultimat3/testing';
import { buildIslands, type IslandBundle } from '../src/island-bundle';
import { type PageSync, pageSync } from '../src/page-sync';
import { appRoutes } from '../src/runtime-render';
import type { FixtureApp } from '../src/templates/island-fixture';
import { fixtureAppRoot } from '../src/templates/island-fixture';

const FILE = 'apps/web/app/notes/note.island.tsx';
const BUILD_ID = 'b1';
const SAVE = actionPath('saveNote');
const Note = island({ src: './note.island.tsx' });
const ADA = userActor({ id: 'ada@example.com', permissions: ['notes.read'] });

/** The earlier build: `__save(text)` answers what became of the write as far as the page knows. */
const WRITES = `import { createRoot } from 'solid-js';
import { useMutation } from '@ultimat3/realtime';
export function mount(el: HTMLElement): void {
  createRoot(() => {
    const save = useMutation({ name: 'saveNote' });
    (window as any).__save = (text: string) =>
      save({ text }).then((out: any) => (out === undefined ? 'queued' : 'saved'), (e: any) => 'refused ' + e.code);
  });
  el.textContent = 'writes';
}
`;

/** The later one: the same island, which only reads. */
const READS = `import { createRoot } from 'solid-js';
import { useRecord } from '@ultimat3/realtime';
export function mount(el: HTMLElement): void {
  createRoot(() => useRecord('note', 'n1'));
  el.textContent = 'reads';
}
`;

/** Every write on this browser's disk, whatever became of it. */
const ON_DISK = `new Promise((resolve) => {
  const open = indexedDB.open('ultimate-client');
  open.onsuccess = () => {
    const read = open.result.transaction('outbox').objectStore('outbox').getAll();
    read.onsuccess = () => {
      open.result.close();
      resolve(read.result.filter((value) => typeof value === 'object').length);
    };
  };
})`;

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const STEP_MS = 20_000;

// A skipped suite still evaluates this module: the reset runs at file scope either way.
afterAll(() => {
  clearRoutes();
});

interface Deploy {
  readonly bundle: IslandBundle;
  readonly fetch: (request: Request) => Promise<Response>;
}

describe.skipIf(chrome === undefined && !required)('a page boot without the outbox', () => {
  const apps: FixtureApp[] = [];
  let server: ReturnType<typeof Bun.serve> | undefined;
  let browser: E2eBrowser | undefined;
  let sync: PageSync | undefined;
  let writes: Deploy | undefined;
  let reads: Deploy | undefined;
  let serving: Deploy | undefined;
  /** What the action was sent: the key of each request, and each key's text once. */
  const sent: string[] = [];
  const saved = new Map<string, string>();

  async function deploy(label: string, source: string): Promise<Deploy> {
    const app = await fixtureAppRoot(label, [{ path: FILE, contents: source }]);
    apps.push(app);
    const bundle = await buildIslands(app.path, { reuse: false, persists: async () => false });
    const head = sync?.head ?? expect.unreachable('realtime is on, so there is a head');
    const pages = httpServer({
      routes: [
        ...(sync?.routes ?? []),
        ...appRoutes({
          buildId: BUILD_ID,
          sync: head,
          resolveIsland: (file) => bundle.resolverFor(file),
          realtimeIslands: () => bundle.realtime,
          islandsQueue: () => bundle.queuesWrites,
        }),
      ],
      role: 'web',
      config: defineHttpConfig({ dev: true, buildId: BUILD_ID, rateLimit: { scope: 'process' } }),
      hooks: { authenticate: () => ADA, authorize: () => ({ allowed: true }) },
    });
    return {
      bundle,
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        // Either build's, whichever is deployed: an old tab, and a script of another build.
        const asset = bundle.assetAt(pathname) ?? writes?.bundle.assetAt(pathname);
        if (asset === undefined) return pages.fetch(request);
        return new Response(asset.code, { headers: { 'content-type': 'text/javascript' } });
      },
    };
  }

  /** As `@ultimat3/action` answers a keyed write: run once per key, and naming the replay. */
  async function save(request: Request): Promise<Response> {
    const key = request.headers.get('idempotency-key') ?? 'no key';
    const { text } = (await request.json()) as { readonly text: string };
    sent.push(key);
    const replayed = saved.has(key);
    saved.set(key, text);
    return Response.json(
      { text },
      { headers: { 'x-ultimate-build': BUILD_ID, 'x-ultimate-replayed': replayed ? '1' : '0' } },
    );
  }

  const chromeOf = (): E2eBrowser => browser ?? expect.unreachable('no browser was opened');
  /** The page boots the browser asked for since `mark`, as the document of either build names them. */
  function bootsSince(mark: number): readonly string[] {
    const { bootUrl, readerBootUrl } = sync?.head ?? {};
    const named = new Map([
      [bootUrl, 'with outbox'],
      [readerBootUrl, 'reader'],
    ]);
    return chromeOf()
      .session.requests()
      .slice(mark)
      .flatMap((line) => {
        const path = /\/_x\/assets\/page-boot\/[0-9a-f]+\.js/.exec(line)?.[0];
        return path === undefined ? [] : [named.get(path) ?? path];
      });
  }

  /** Until this browser's disk holds no write. */
  async function gone(tab: E2eTab): Promise<void> {
    // `waitFor` takes a promise for a yes, so each look asks the disk and reads the last answer.
    await tab.waitFor(
      `(${ON_DISK}.then((left) => { globalThis.__left = left; }), globalThis.__left === 0)`,
      'the disk to hold no write',
      STEP_MS,
    );
  }

  async function open(shows: string): Promise<E2eTab> {
    const tab = await chromeOf().session.newTab();
    await tab.goto(`http://localhost:${String(server?.port)}/notes`);
    await tab.waitFor(
      `document.querySelector('[data-x-island]')?.textContent.includes('${shows}')`,
      `the island that ${shows} to mount`,
      STEP_MS,
    );
    return tab;
  }

  beforeAll(async () => {
    sync = await pageSync(`${import.meta.dir}/../../realtime`, {}, BUILD_ID, { enabled: true });
    registerRoute({
      file: 'apps/web/app/notes/page.tsx',
      config: defineRoute({
        render: 'ssr',
        offline: 'network-only',
        hydrate: 'idle',
        budget: { js: '500kb' },
        meta: () => ({ title: 'notes', description: 'two builds of one page' }),
        policy: { permission: 'notes.read' },
      }),
      component: (() => Note({ children: 'server' })) as never,
    });
    writes = await deploy('boot-reader-writes', WRITES);
    reads = await deploy('boot-reader-reads', READS);
    serving = writes;
    server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === SAVE
          ? save(request)
          : (serving ?? expect.unreachable('nothing is deployed')).fetch(request),
    });
    browser = await (required ? openE2eBrowser() : openE2eBrowserIfAvailable());
  }, E2E_BROWSER_OPEN_MS + 60_000);

  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
    for (const app of apps) app[Symbol.dispose]();
  }, E2E_BROWSER_OPEN_MS);

  test(
    'a write queued as the network went is sent once, by a page that queues nothing',
    async () => {
      const { session } = chromeOf();
      const start = session.requests().length;
      const writer = await open('writes');
      expect(bootsSince(start)).toEqual(['with outbox']);

      // The first write of this page, in the moment the network is gone.
      await session.offline(true);
      expect(await writer.evaluate("__save('first')")).toBe('queued');
      expect(await writer.evaluate(ON_DISK)).toBeGreaterThan(0);
      await writer.close();
      expect(sent).toEqual([]);

      serving = reads;
      await session.offline(false);
      const mark = session.requests().length;
      const reader = await open('reads');
      await gone(reader);
      expect([...saved.values()]).toEqual(['first']);
      expect(sent).toHaveLength(1);
      expect(bootsSince(mark)).toEqual(['reader', 'with outbox']);

      // Nothing is left, so the next page of this build carries no outbox and asks for none.
      const after = session.requests().length;
      await reader.reload();
      await reader.waitFor(
        "document.querySelector('[data-x-island]')?.textContent.includes('reads')",
        'the island to mount again',
        STEP_MS,
      );
      expect(await reader.evaluate(ON_DISK)).toBe(0);
      expect(bootsSince(after).filter((boot) => boot !== 'reader')).toEqual([]);
      expect(sent).toHaveLength(1);
      await reader.close();
    },
    4 * STEP_MS + 12 * DEFAULT_CDP_TIMEOUT_MS,
  );

  test(
    'a hook the build never saw finds an outbox all the same, and queues in it',
    async () => {
      const { session } = chromeOf();
      serving = reads;
      const mark = session.requests().length;
      const tab = await open('reads');
      const already = saved.size;
      // Another build's script on this page: its copy of the hook, reading the page as every copy does.
      const theirs =
        writes?.bundle.chunks[0]?.url ?? expect.unreachable('the other build has no island');
      await tab.evaluate(
        `import(${JSON.stringify(theirs)}).then((theirs) => { theirs.mount(document.createElement('div'), {}); return true; })`,
      );
      await tab.waitFor(
        "Object.getOwnPropertyDescriptor(globalThis, Symbol.for('ultimate.outbox'))?.value !== undefined",
        'the outbox to be fetched for it',
        STEP_MS,
      );
      expect(bootsSince(mark)).toEqual(['reader', 'with outbox']);

      await session.offline(true);
      expect(await tab.evaluate("__save('second')")).toBe('queued');
      expect(saved.size).toBe(already);
      await session.offline(false);
      await gone(tab);
      expect([...saved.values()].slice(already)).toEqual(['second']);
      expect(sent).toHaveLength(already + 1);
      await tab.close();
    },
    4 * STEP_MS + 12 * DEFAULT_CDP_TIMEOUT_MS,
  );
});

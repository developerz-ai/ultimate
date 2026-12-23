// One Solid for the routes that render two or more islands built apart (#1773), against real
// builds: a frame's island beside a page's shares a vendor on that route alone. A route with one
// Solid group keeps every byte and every URL it has without sharing.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
// why: Bun ships no recursive delete or utimes; `rm(…, { force: true })` removes a root that may
// not exist, and `utimes` backdates a fixture so the cache's mtime race guard lets it be written.
import { rm, utimes } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import { contentHash } from '@ultimat3/render/server';
import { measureDocumentJs } from './budgets-measure';
import type { IslandBundle } from './island-bundle';
import { buildIslands, writeIslands } from './island-bundle';
import { clearIslandChunkCache } from './island-identity';
import { sharedForms } from './island-route-share';
import { readIslandStore, writeIslandStore } from './island-store';
import { isVendorChunk } from './island-vendor';
import { vendorPlaceholder } from './island-vendor-imports';
import { processRoot } from './process-root-fixture';

/** Solid's reactive core, by a registered symbol key its minified production build keeps verbatim. */
const SOLID_INTERNAL = 'solid-js/root-error-hook';

const BELL = 'apps/web/shared/bell.island.tsx';
const page = (name: string): string => `apps/web/app/${name}/page.tsx`;
const own = (name: string): string => `apps/web/app/${name}/${name}.island.tsx`;

const solidIsland = (label: string, extra = ''): string => `
import { createMemo, createSignal } from 'solid-js';
import { render } from '@solidjs/web';
export function mount(el: HTMLElement): () => void {
  const [count, setCount] = createSignal(0);
  const text = createMemo(() => '${label}' + String(count()));
  el.textContent = '';${extra}
  return render(() => <button onClick={() => setCount((n) => n + 1)}>{text()}</button>, el);
}
`;
const PLAIN = `export function mount(el: { textContent: string }): void { el.textContent = 'plain'; }\n`;
const NAMESPACE = `
import * as solid from 'solid-js';
import { render } from '@solidjs/web';
const pick = (name: string): unknown => Reflect.get(solid, name);
export const mount = (el: HTMLElement) => render(() => typeof pick('createSignal'), el);
`;
/** One Solid symbol, tens of bytes: less than what loading it from a shared file takes. */
const SYMBOL = `
import { $TRACK } from 'solid-js';
export const mount = (el: { textContent: string }): void => { el.textContent = typeof $TRACK; };
`;
const framed = (body: string, island = ''): string =>
  `import { Frame } from '../../shared/frame';\n${island}export const Page = () => <Frame>${body}</Frame>;\n`;
const declares = (name: string): string => `const Own = island({ src: './${name}.island.tsx' });\n`;

/** `feed` and `board`: frame + own Solid. `about`: frame alone. `solo`: own alone. `plain`: frame + plain DOM. `whole`: frame + a namespace import. `tiny`: two groups that each take one symbol of Solid. */
async function fixture(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
  const write = (path: string, source: string) => Bun.write(join(root, path), source);
  await write('package.json', JSON.stringify({ name: 'route-share-fixture' }));
  await write(BELL, solidIsland('bell'));
  await write(
    'apps/web/shared/frame.tsx',
    `const Bell = island({ src: '~/${BELL}' });\nexport const Frame = (p: { children: unknown }) => <div><Bell />{p.children}</div>;\n`,
  );
  for (const name of ['feed', 'board']) {
    await write(own(name), solidIsland(name));
    await write(page(name), framed('<Own />', declares(name)));
  }
  await write(page('about'), framed('about'));
  await write(own('solo'), solidIsland('solo'));
  await write(page('solo'), `${declares('solo')}export const Page = () => <Own />;\n`);
  await write(own('plain'), PLAIN);
  await write(page('plain'), framed('<Own />', declares('plain')));
  await write(own('whole'), NAMESPACE);
  await write(page('whole'), framed('<Own />', declares('whole')));
  await write(own('tiny'), SYMBOL);
  await write(own('tinier'), SYMBOL);
  await write(
    page('tiny'),
    `${declares('tiny')}const Other = island({ src: '../tinier/tinier.island.tsx' });\nexport const Page = () => <Own />;\n`,
  );
  await write(page('tinier'), `${declares('tinier')}export const Page = () => <Own />;\n`);
}

const ISLANDS: Readonly<Record<string, readonly string[]>> = {
  feed: [BELL, own('feed')],
  board: [BELL, own('board')],
  about: [BELL],
  solo: [own('solo')],
  plain: [BELL, own('plain')],
  whole: [BELL, own('whole')],
  tiny: [own('tiny'), own('tinier')],
};

/** The entry URLs a document of `name` carries, through the resolver its renderer is handed. */
const entriesOf = (bundle: IslandBundle, name: string): readonly string[] => {
  const resolve = bundle.resolverFor(page(name));
  return (ISLANDS[name] ?? []).map((file) => resolve(`~/${file}`));
};

/** What `budget.js` weighs for that document: the files on disk, walked from the entries. */
async function budgetOf(bundle: IslandBundle, out: string, name: string): Promise<number> {
  const html = entriesOf(bundle, name)
    .map((url) => `<div data-x-island="i" data-x-hydrate="idle" data-x-entry="${url}"></div>`)
    .join('');
  return (await measureDocumentJs(html, out)).jsBytes;
}

const vendorsOf = (bundle: IslandBundle, name: string): readonly string[] => [
  ...new Set(
    entriesOf(bundle, name)
      .flatMap((url) => bundle.chunkAt(url)?.imports ?? [])
      .filter(isVendorChunk),
  ),
];

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'route-share'));
let shared: IslandBundle;
let apart: IslandBundle;
const out = (which: string): string => join(ROOT, 'out', which);

beforeAll(async () => {
  clearIslandChunkCache();
  await fixture(ROOT);
  shared = await buildIslands(ROOT, { reuse: false });
  apart = await buildIslands(ROOT, { reuse: false, vendorSolid: false });
  await writeIslands(shared, out('shared'));
  await writeIslands(apart, out('apart'));
}, 60_000);

afterAll(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
});

describe('a route rendering two Solid groups', () => {
  test('loads one vendor and no second Solid, and weighs less than two copies', async () => {
    for (const name of ['feed', 'board']) {
      const [vendor, ...more] = vendorsOf(shared, name);
      expect(more).toEqual([]);
      expect(shared.assetAt(vendor ?? '')?.code).toContain(SOLID_INTERNAL);
      for (const url of entriesOf(shared, name)) {
        expect(shared.chunkAt(url)?.code).not.toContain(SOLID_INTERNAL);
      }
      const before = await budgetOf(apart, out('apart'), name);
      const after = await budgetOf(shared, out('shared'), name);
      // One copy of the runtime, whatever Solid's own size is on the day.
      expect(before - after).toBeGreaterThan(25_000);
    }
  });

  test('every served file is named by its bytes, the vendor included', () => {
    for (const one of [...shared.chunks, ...shared.shared]) {
      expect(one.url).toContain(contentHash(one.code));
    }
  });

  test('two routes needing the same Solid share one vendor and one form of the frame island', () => {
    expect(vendorsOf(shared, 'feed')).toEqual(vendorsOf(shared, 'board'));
    expect(entriesOf(shared, 'feed')[0]).toBe(entriesOf(shared, 'board')[0] ?? '');
    const urls = [...shared.chunks, ...shared.shared].map((one) => one.url);
    expect(new Set(urls).size).toBe(urls.length);
  });
});

describe('a route with fewer than two Solid groups to share, or where sharing is more bytes', () => {
  test.each(['about', 'solo', 'plain', 'whole', 'tiny'])(
    '%s costs what it costs unshared, byte for byte',
    async (name) => {
      expect(entriesOf(shared, name)).toEqual(entriesOf(apart, name));
      expect(vendorsOf(shared, name)).toEqual([]);
      expect(await budgetOf(shared, out('shared'), name)).toBe(
        await budgetOf(apart, out('apart'), name),
      );
    },
  );

  test('a file no route is: the self-contained form', () => {
    const resolve = shared.resolverFor('apps/web/app/elsewhere/page.tsx');
    expect(resolve(`~/${BELL}`)).toBe(entriesOf(apart, 'about')[0] ?? '');
  });

  test('the first form of an island in the table is its self-contained one', () => {
    for (const file of [BELL, own('feed')]) {
      const first = shared.chunks.find((chunk) => chunk.file === file);
      expect(first?.url).toBe(apart.chunks.find((chunk) => chunk.file === file)?.url ?? '');
    }
  });
});

describe('across builds', () => {
  const CACHED = processRoot(join(import.meta.dir, '..', '.island-fixture', 'route-share-cache'));
  afterAll(async () => {
    await rm(CACHED, { recursive: true, force: true });
  });

  const urls = (bundle: IslandBundle): readonly string[] =>
    [...bundle.chunks, ...bundle.shared].map((one) => one.url);

  test('a build with nothing changed is the same files, and bundles nothing', async () => {
    await fixture(CACHED);
    const old = new Date(Date.now() - 3_600_000);
    for await (const path of new Bun.Glob('**').scan({ cwd: CACHED, onlyFiles: false })) {
      await utimes(join(CACHED, path), old, old);
    }
    await utimes(CACHED, old, old);
    const first = await buildIslands(CACHED);
    const builds = spyOn(Bun, 'build');
    let entries: readonly string[];
    let second: IslandBundle;
    try {
      second = await buildIslands(CACHED);
      entries = builds.mock.calls.flatMap(([config]) => config.entrypoints);
    } finally {
      builds.mockRestore();
    }
    expect(vendorsOf(first, 'feed')).toHaveLength(1);
    expect(urls(second)).toEqual(urls(first));
    // Nor the vendor: what it is built from did not move either.
    expect(entries).toEqual([]);
  }, 60_000);

  test('the image store reads back every form, and the route each is for', async () => {
    await writeIslandStore(ROOT, shared);
    const read = await readIslandStore(ROOT);
    expect(read.stale).toBeUndefined();
    for (const name of Object.keys(ISLANDS)) {
      expect(read.bundle && entriesOf(read.bundle, name)).toEqual(entriesOf(shared, name));
      expect(read.bundle && vendorsOf(read.bundle, name)).toEqual(vendorsOf(shared, name));
    }
  });
});

describe('what the app declared', () => {
  /** `sharedForms` over two groups of one app/ page, each weighing far more than its shared form. */
  const formsOf = (routed: readonly string[], on = [BELL, own('feed')], opened: string[] = []) => {
    const islands = [BELL, own('feed')];
    const chunk = (file: string, code: string, bytes: number) => ({
      file,
      moduleId: 'one',
      url: `/islands/one-${contentHash(file + code)}.js`,
      code,
      bytes,
      imports: [],
    });
    return sharedForms({
      root: ROOT,
      groups: islands.map((file) => [file]),
      built: islands.map((file) => ({
        chunks: [chunk(file, '', 60_000)],
        shared: [],
        solid: true,
      })),
      references: { pages: new Map([[page('feed'), new Set(on)]]), frames: new Map() },
      routed,
      development: false,
      environment: '',
      width: 1,
      open: async ({ nonce }, [file = '']) => {
        opened.push(file);
        const solid = JSON.stringify(vendorPlaceholder('solid-js', nonce));
        const code = `import{flush as a}from${solid};export{a as mount};`;
        return { chunks: [chunk(file, code, code.length)], shared: [], vendorNonce: nonce };
      },
    });
  };

  test('a surface the client router moves between keeps one form of every island', async () => {
    // The tab keeps an island's module, by URL, across swaps: a second form is a second instance,
    // and a module-scope signal would answer differently on two pages of one session.
    const routes = async (routed: readonly string[]) =>
      (await formsOf(routed)).flatMap((one) => one.chunks.map((chunk) => chunk.routes));
    expect(await routes([])).toEqual([[page('feed')], [page('feed')]]);
    expect(await routes(['site'])).toEqual([[page('feed')], [page('feed')]]);
    expect(await routes(['app'])).toEqual([]);
  });

  test('a group no route would share is never built a second time', async () => {
    const opened: string[] = [];
    await formsOf([], [BELL], opened);
    expect(opened).toEqual([]);
    await formsOf([], undefined, opened);
    expect(opened.sort()).toEqual([own('feed'), BELL].sort());
  });

  // The resolved config reads `vendorSolid: false` when nobody chose, and that is no app's `false`.
  test('an app.config.ts that says nothing of vendorSolid shares as no config does', async () => {
    const config = join(ROOT, 'app.config.ts');
    await Bun.write(
      config,
      "import { defineConfig } from '@ultimat3/core';\nexport const config = defineConfig({ name: 'route-share-fixture' });\n",
    );
    try {
      const configured = await buildIslands(ROOT, { reuse: false });
      expect(vendorsOf(configured, 'feed')).toHaveLength(1);
      expect(entriesOf(configured, 'feed')).toEqual(entriesOf(shared, 'feed'));
    } finally {
      await rm(config, { force: true });
    }
  }, 60_000);

  test('vendorSolid: true is one vendor for every route; false is none', async () => {
    const all = await buildIslands(ROOT, { reuse: false, vendorSolid: true });
    expect(vendorsOf(all, 'solo').length).toBeGreaterThan(0);
    expect(all.chunks).toHaveLength(new Set(all.chunks.map((one) => one.file)).size);
    expect(apart.shared.filter((one) => isVendorChunk(one.url))).toEqual([]);
  }, 60_000);
});

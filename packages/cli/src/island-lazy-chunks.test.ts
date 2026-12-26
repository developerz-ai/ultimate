// What an island defers with `import()` is a file it fetches when it asks for it: never inlined
// into a lone island's chunk, and never preloaded with the ones booting needs. When it asks, every
// address the browser is given is one the build serves. Real builds.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no recursive delete; `rm(…, { force: true })` removes a root that may not exist.
import { rm } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import type { IslandBundle } from './island-bundle';
import { buildIslands, writeIslands } from './island-bundle';
import { clearIslandChunkCache } from './island-identity';
import { readIslandStore, writeIslandStore } from './island-store';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'lazy-chunks'));
const DRAW = 'apps/web/app/draw/draw.island.tsx';
const PLAIN = 'apps/web/app/plain/plain.island.tsx';
const LEFT = 'apps/web/app/pair/left.island.tsx';
const RIGHT = 'apps/web/app/pair/right.island.tsx';
const DEEP = 'apps/web/app/deep/deep.island.tsx';
const SIGNAL = 'apps/web/app/signal/signal.island.tsx';

/** ~20 kB that survives the minifier: a string literal is emitted as written. */
const preset = (name: string): string => `export const paint = '${name}:${'p'.repeat(20_000)}';\n`;
/** One helper the entry AND a preset import, so splitting also makes a chunk that boots with it. */
const HELPER = `export const label = (name: string): string => 'drawn by ' + name;\n`;
const DEFERS = `
import { label } from './label';
const load = (name: string) =>
  name === 'mesh' ? import('./mesh').then((m) => m.paint) : import('./dots').then((m) => m.paint);
export async function mount(el: { textContent: string }, props: { name: string }): Promise<void> {
  el.textContent = label(props.name) + (await load(props.name)).slice(0, 5);
}
`;

let bundle: IslandBundle;
const chunkOf = (file: string) => bundle.chunks.find((one) => one.file === file);
const codeAt = (url: string): string => bundle.assetAt(url)?.code ?? '';

beforeAll(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
  const write = (path: string, source: string) => Bun.write(join(ROOT, path), source);
  await write('package.json', JSON.stringify({ name: 'lazy-chunks-fixture' }));
  await write(DRAW, DEFERS);
  await write('apps/web/app/draw/label.ts', HELPER);
  await write(
    'apps/web/app/draw/mesh.ts',
    `import { label } from './label';\n${preset('mesh')}export const by = label('mesh');\n`,
  );
  await write('apps/web/app/draw/dots.ts', preset('dots'));
  await write(
    PLAIN,
    `import { label } from '../draw/label';\nexport const mount = (el: { textContent: string }) => { el.textContent = label('plain'); };\n`,
  );
  // A group of two, which has always been split: what it defers was preloaded with the rest.
  await write(
    'apps/web/app/pair/page.tsx',
    "island({ src: './left.island.tsx' });\nisland({ src: './right.island.tsx' });\n",
  );
  await write('apps/web/app/pair/later.ts', preset('later'));
  await write(LEFT, `export const mount = () => import('./later').then((m) => m.paint);\n`);
  await write(RIGHT, `export const mount = () => 'right';\n`);
  // A part that loads a further part, each with a file the island itself never needs: those are what
  // a browser is told to preload. On Solid, as a second island is: with `vendorSolid` that is one
  // file for both, and every file of the island is renamed a second time.
  await write(
    DEEP,
    `import { createSignal } from 'solid-js';
export async function mount(el: { textContent: string }, props: { third?: boolean }) {
  if (props.third) return import('./third').then((m) => m.third());
  el.textContent = typeof createSignal + (await (await import('./outer')).outer());
}
`,
  );
  await write(
    'apps/web/app/deep/ring.ts',
    `export const ring = (name: string) => '<ring>' + name;\n`,
  );
  await write(
    'apps/web/app/deep/core.ts',
    `export const core = (name: string) => '<core>' + name;\n`,
  );
  await write(
    'apps/web/app/deep/outer.ts',
    `import { ring } from './ring';
export const outer = async () => ring('outer') + (await import('./inner')).inner();
`,
  );
  await write(
    'apps/web/app/deep/inner.ts',
    `import { createMemo } from 'solid-js';
import { core } from './core';
import { ring } from './ring';
export const inner = () => ring('inner') + core(typeof createMemo);
`,
  );
  await write(
    'apps/web/app/deep/third.ts',
    `import { core } from './core';\nexport const third = () => core('third');\n`,
  );
  await write(
    SIGNAL,
    `import { createSignal } from 'solid-js';\nexport const mount = () => typeof createSignal;\n`,
  );
  bundle = await buildIslands(ROOT, { reuse: false });
}, 60_000);

afterAll(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
});

describe('a lone island with a dynamic import()', () => {
  test('carries none of what it defers; each is a file of its own', () => {
    const entry = chunkOf(DRAW);
    expect(entry?.bytes).toBeLessThan(2_000);
    for (const name of ['mesh', 'dots']) {
      const holding = (entry?.imports ?? []).filter((url) => codeAt(url).includes(`${name}:ppp`));
      expect(holding).toHaveLength(1);
    }
  });

  test('preloads what booting needs, and nothing it only may ask for', () => {
    const entry = chunkOf(DRAW);
    const preloaded = bundle
      .resolverFor('apps/web/app/draw/page.tsx')
      .importsOf?.(entry?.url ?? '');
    expect(preloaded?.length).toBeGreaterThan(0);
    for (const url of preloaded ?? []) expect(codeAt(url)).toContain('drawn by ');
    for (const url of preloaded ?? []) expect(codeAt(url)).not.toContain(':ppp');
  });

  test('runs from the exported files, fetching the one it asks for', async () => {
    const out = join(ROOT, 'out');
    await writeIslands(bundle, out);
    const { mount } = (await import(join(out, chunkOf(DRAW)?.url.slice(1) ?? ''))) as {
      mount: (el: { textContent: string }, props: { name: string }) => Promise<void>;
    };
    const el = { textContent: '' };
    await mount(el, { name: 'dots' });
    expect(el.textContent).toBe('drawn by dotsdots:');
  });

  test('the image store reads the difference back', async () => {
    await writeIslandStore(ROOT, bundle);
    const read = await readIslandStore(ROOT);
    const url = chunkOf(DRAW)?.url ?? '';
    const page = 'apps/web/app/draw/page.tsx';
    expect(read.bundle?.resolverFor(page).importsOf?.(url)).toEqual(
      bundle.resolverFor(page).importsOf?.(url) ?? [],
    );
    expect(read.bundle?.chunkAt(url)?.imports).toEqual(chunkOf(DRAW)?.imports ?? []);
  });
});

test('a lone island with none is byte for byte one unsplit build', async () => {
  const plain = chunkOf(PLAIN);
  const alone = await Bun.build({
    entrypoints: [join(ROOT, PLAIN)],
    target: 'browser',
    format: 'esm',
    minify: true,
  });
  expect(plain?.imports).toEqual([]);
  expect(plain?.code.trim()).toBe((await alone.outputs[0]?.text())?.trim());
});

test('an island of a group preloads nothing it defers either', () => {
  const left = chunkOf(LEFT);
  const later = (left?.imports ?? []).filter((url) => codeAt(url).includes('later:ppp'));
  expect(later).toHaveLength(1);
  const preloaded = bundle.resolverFor('apps/web/app/pair/page.tsx').importsOf?.(left?.url ?? '');
  expect(preloaded).not.toContain(later[0] ?? '');
});

describe('the addresses a browser is given for what an island defers', () => {
  /**
   * Mounts the exported island in a document that writes down each file it is told to preload. From a
   * folder of its own each time: a file is asked for ahead once for each page, and a module imported
   * again from the same path is the same page still (`bun test --rerun-each`).
   */
  const asked = async (built: IslandBundle): Promise<readonly string[]> => {
    const out = join(ROOT, `asked-${Bun.randomUUIDv7()}`);
    await writeIslands(built, out);
    const hrefs: string[] = [];
    const head = { appendChild: (link: { href: URL }) => hrefs.push(link.href.href) };
    const page = { head, querySelector: () => null, createElement: () => ({}) };
    const before = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { value: page, configurable: true });
    try {
      const url = built.chunks.find((one) => one.file === DEEP)?.url ?? '';
      const { mount } = (await import(join(out, url.slice(1)))) as {
        mount: (el: { textContent: string }, props: object) => Promise<void>;
      };
      const el = { textContent: '' };
      await mount(el, {});
      expect(el.textContent).toBe('function<ring>outer<ring>inner<core>function');
    } finally {
      if (before === undefined) Reflect.deleteProperty(globalThis, 'document');
      else Object.defineProperty(globalThis, 'document', before);
    }
    const root = Bun.pathToFileURL(out).href;
    // What lies outside the exported files is shown whole: no URL of the build has that name.
    return hrefs.map((href) => (href.startsWith(root) ? href.slice(root.length) : href));
  };

  for (const [how, options] of Object.entries({
    'built alone': {},
    'one build for every island': { sharedChunks: true },
    'renamed again for a shared Solid': { vendorSolid: true },
  })) {
    test(`each is served, also what a part's own part needs: ${how}`, async () => {
      clearIslandChunkCache();
      const built = await buildIslands(ROOT, { reuse: false, ...options });
      const hrefs = await asked(built);
      expect(hrefs.filter((href) => built.assetAt(href) === undefined)).toEqual([]);
      // `ring` with the outer part, `core` with the inner one: the parts themselves are imported.
      for (const part of ['<ring>', '<core>']) {
        const holding = hrefs.filter((href) => built.assetAt(href)?.code.includes(part));
        expect(holding).toHaveLength(1);
      }
    });
  }

  test('a late import() of another island is refused at build: it is served to pages only', async () => {
    const file = join(ROOT, 'apps/web/app/pair/later.ts');
    const kept = await Bun.file(file).text();
    await Bun.write(file, `export const paint = () => import('./right.island');\n`);
    clearIslandChunkCache();
    try {
      await expect(buildIslands(ROOT, { reuse: false, sharedChunks: true })).rejects.toThrow(
        /X_BUILD_FAILED.*loads the island apps\/web\/app\/pair\/right\.island\.tsx with import\(\)/,
      );
    } finally {
      await Bun.write(file, kept);
    }
  });
});

// Solid as one shared output, against real `Bun.build`s of two islands no route renders together:
// with `vendorSolid` both load `vendor-solid.<hash>.js` and neither inlines Solid; off (the
// default) each is self-contained, byte for byte what it was.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
// why: Bun ships no recursive delete or utimes; `rm(…, { force: true })` removes a root that may
// not exist, and `utimes` backdates a fixture so the cache's mtime race guard lets it be written.
import { readdir, rm, utimes } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import { contentHash } from '@ultimat3/render/server';
import { mountIsland } from '@ultimat3/testing';
import type { IslandBundle } from './island-bundle';
import { buildIslands } from './island-bundle';
import { groupKey, ISLAND_CACHE_DIR } from './island-group-cache';
import { clearIslandChunkCache } from './island-identity';
import { isVendorChunk, VENDOR_SPECIFIER } from './island-vendor';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'vendor-solid'));

/** Solid's reactive core, by a registered symbol key its minified production build keeps verbatim. */
const SOLID_INTERNAL = 'solid-js/root-error-hook';

const counter = (label: string): string => `
import { createSignal } from 'solid-js';
import { render } from '@solidjs/web';
export function mount(el: HTMLElement): () => void {
  const [count] = createSignal(0);
  return render(() => '${label}' + String(count()), el);
}
`;
/** Every file and directory under `root` an hour old: written well before any build started. */
async function backdate(root: string): Promise<void> {
  const old = new Date(Date.now() - 3_600_000);
  for await (const path of new Bun.Glob('**').scan({ cwd: root, onlyFiles: false, dot: true })) {
    await utimes(join(root, path), old, old);
  }
  await utimes(root, old, old);
}

const PLAIN = `export function mount(el: { textContent: string }): void { el.textContent = 'plain'; }\n`;

let on: IslandBundle;
let off: IslandBundle;

beforeAll(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
  await Bun.write(join(ROOT, 'package.json'), JSON.stringify({ name: 'vendor-solid-fixture' }));
  await Bun.write(join(ROOT, 'apps/web/app/one/first.island.tsx'), counter('first'));
  await Bun.write(join(ROOT, 'apps/web/app/two/second.island.tsx'), counter('second'));
  await Bun.write(join(ROOT, 'apps/web/app/three/plain.island.tsx'), PLAIN);
  on = await buildIslands(ROOT, { reuse: false, vendorSolid: true });
  off = await buildIslands(ROOT, { reuse: false });
});

afterAll(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
});

const solidIslands = (bundle: IslandBundle) =>
  bundle.chunks.filter((chunk) => !chunk.file.endsWith('plain.island.tsx'));

describe('vendorSolid', () => {
  test('two islands built apart import one vendor file, and neither inlines Solid', () => {
    const vendors = on.shared.filter((one) => isVendorChunk(one.url));
    expect(vendors).toHaveLength(1);
    const [vendor] = vendors;
    expect(vendor?.url).toMatch(/^\/islands\/vendor-solid\.[0-9a-z]+\.js$/);
    // Named by its bytes (#1075): the name is a promise about exactly this code.
    expect(vendor?.url).toBe(`/islands/vendor-solid.${contentHash(vendor?.code ?? '')}.js`);
    expect(vendor?.code).toContain(SOLID_INTERNAL);
    expect(vendor?.importers).toEqual([
      'apps/web/app/one/first.island.tsx',
      'apps/web/app/two/second.island.tsx',
    ]);
    for (const chunk of solidIslands(on)) {
      expect(chunk.imports).toEqual([vendor?.url ?? '']);
      expect(chunk.code).toContain(`"./${vendor?.url.split('/').at(-1)}"`);
      expect(chunk.code).not.toContain(SOLID_INTERNAL);
    }
  });

  test('a page rendering both makes three script requests: two entries and the vendor', () => {
    const urls = new Set(solidIslands(on).flatMap((chunk) => [chunk.url, ...chunk.imports]));
    expect(urls.size).toBe(3);
  });

  test('an entry linked to the vendor boots: Solid renders through the shared file', async () => {
    using mounted = await mountIsland({
      build: async () => on,
      root: ROOT,
      file: 'apps/web/app/one/first.island.tsx',
    });
    expect(mounted.el.textContent).toBe('first0');
  });

  test('an island that imports no Solid loads no vendor', () => {
    const plain = on.chunks.find((chunk) => chunk.file.endsWith('plain.island.tsx'));
    expect(plain?.imports).toEqual([]);
  });

  test('the vendor answers exactly the Solid names the islands import, and nothing else', async () => {
    const vendor = on.shared.find((one) => isVendorChunk(one.url));
    const path = join(ROOT, 'out', 'vendor.js');
    await Bun.write(path, vendor?.code ?? '');
    const { default: solidOf } = (await import(path)) as { default: (key: string) => object };
    // Tree-shaken to the islands' union (#1773): a whole-package vendor was 180 kB on Solid 2.
    expect(Object.keys(solidOf('group')).sort()).toEqual(['createSignal', 'render']);
    // One download, a Solid per group that asks: what one island throws halts no other.
    expect(solidOf('group')).toBe(solidOf('group'));
    expect(solidOf('another')).not.toBe(solidOf('group'));
  });

  test('off by default: each island carries its own tree-shaken Solid and no vendor ships', () => {
    expect(off.shared.filter((one) => isVendorChunk(one.url))).toEqual([]);
    for (const chunk of solidIslands(off)) {
      expect(chunk.imports).toEqual([]);
      expect(chunk.code).toContain(SOLID_INTERNAL);
    }
  });
});

describe('the vendor across builds', () => {
  const ROOT2 = processRoot(join(import.meta.dir, '..', '.island-fixture', 'vendor-solid-grow'));
  const first = 'apps/web/app/one/first.island.tsx';

  afterAll(async () => {
    await rm(ROOT2, { recursive: true, force: true });
  });

  test('a cached group links to the vendor of THIS build, never the one it was cached beside', async () => {
    await rm(ROOT2, { recursive: true, force: true });
    await Bun.write(join(ROOT2, 'package.json'), JSON.stringify({ name: 'vendor-grow-fixture' }));
    await Bun.write(join(ROOT2, first), counter('first'));
    await backdate(ROOT2);
    const before = await buildIslands(ROOT2, { vendorSolid: true });
    expect(await readdir(join(ROOT2, ISLAND_CACHE_DIR))).toHaveLength(1);
    // A second island, built apart, importing a Solid name the first does not: the vendor grows
    // and is renamed, while the first island's group is read back from the cache unchanged.
    await Bun.write(
      join(ROOT2, 'apps/web/app/two/memo.island.tsx'),
      `import { createMemo } from 'solid-js';
import { render } from '@solidjs/web';
export function mount(el: HTMLElement): () => void {
  const doubled = createMemo(() => 2);
  return render(() => String(doubled()), el);
}
`,
    );
    const builds = spyOn(Bun, 'build');
    let after: IslandBundle;
    let entries: readonly string[];
    try {
      after = await buildIslands(ROOT2, { vendorSolid: true });
      // Read before the restore, which clears what the spy recorded.
      entries = builds.mock.calls.flatMap(([config]) => config.entrypoints);
    } finally {
      builds.mockRestore();
    }
    // A hit, proven: no bundler run of this build had the first island as an entry point.
    expect(entries.some((one) => one.endsWith('first.island.tsx'))).toBe(false);
    expect(entries.some((one) => one.endsWith('memo.island.tsx'))).toBe(true);
    const vendorOf = (bundle: IslandBundle) => bundle.shared.find((one) => isVendorChunk(one.url));
    expect(vendorOf(after)?.url).not.toBe(vendorOf(before)?.url);
    const entry = after.chunks.find((chunk) => chunk.file === first);
    expect(entry?.imports).toEqual([vendorOf(after)?.url ?? '']);
    expect(entry?.code).toContain(`"./${vendorOf(after)?.url.split('/').at(-1)}"`);
    expect(entry?.url).not.toBe(before.chunks.find((chunk) => chunk.file === first)?.url);
    using mounted = await mountIsland({ build: async () => after, root: ROOT2, file: first });
    expect(mounted.el.textContent).toBe('first0');
  }, 30_000);

  test('a name both packages export links once, through solid-js', async () => {
    await Bun.write(
      join(ROOT2, 'apps/web/app/three/both.island.tsx'),
      `import { Show, createSignal } from 'solid-js';
import { Show as WebShow, render } from '@solidjs/web';
export function mount(el: HTMLElement): () => void {
  const [on] = createSignal(true);
  return render(() => <Show when={on()}><WebShow when={on()}>both</WebShow></Show>, el);
}
`,
    );
    const bundle = await buildIslands(ROOT2, { vendorSolid: true, reuse: false });
    using mounted = await mountIsland({
      build: async () => bundle,
      root: ROOT2,
      file: 'apps/web/app/three/both.island.tsx',
    });
    expect(mounted.el.textContent).toBe('both');
  }, 30_000);
});

describe('imports the vendor cannot name', () => {
  const ROOT4 = processRoot(join(import.meta.dir, '..', '.island-fixture', 'vendor-solid-forms'));
  let bundle: IslandBundle;

  beforeAll(async () => {
    await rm(ROOT4, { recursive: true, force: true });
    const write = (path: string, source: string) => Bun.write(join(ROOT4, path), source);
    await write('package.json', JSON.stringify({ name: 'vendor-forms-fixture' }));
    await write(
      'apps/web/app/bare/bare.island.tsx',
      `import 'solid-js';
export function mount(el: HTMLElement): void { el.textContent = 'bare'; }
`,
    );
    await write(
      'apps/web/app/ns/ns.island.tsx',
      `import * as solid from 'solid-js';
import * as web from '@solidjs/web';
export function mount(el: HTMLElement): void {
  el.textContent = [typeof web.heldRead, 'render' in solid, typeof solid.createSignal].join(',');
}
`,
    );
    await write(
      'apps/web/app/text/text.island.tsx',
      `import { createSignal } from 'solid-js';
export function mount(el: HTMLElement): void {
  const [text] = createSignal(String.raw${'`'}import("x-vendor-solid:solid-js") from"x-vendor-solid:@solidjs/web"${'`'});
  el.textContent = text();
}
`,
    );
    bundle = await buildIslands(ROOT4, { vendorSolid: true, reuse: false });
  });

  afterAll(async () => {
    await rm(ROOT4, { recursive: true, force: true });
  });

  test('a bare import links to an emitted vendor file, never a placeholder', async () => {
    // Built alone: no other island's names make a vendor for it.
    const file = 'apps/web/app/bare/bare.island.tsx';
    const alone = await buildIslands(ROOT4, { vendorSolid: true, reuse: false, only: file });
    const entry = alone.chunks.find((chunk) => chunk.file === file);
    expect(entry?.code).not.toContain('x-vendor-solid:');
    const served = new Set(alone.shared.map((one) => one.url));
    expect(entry?.imports.length).toBeGreaterThan(0);
    for (const url of entry?.imports ?? []) expect(served.has(url)).toBe(true);
    using mounted = await mountIsland({ build: async () => alone, root: ROOT4, file });
    expect(mounted.el.textContent).toBe('bare');
  }, 30_000);

  test('text spelling a placeholder import is text: kept as written, and the island links', async () => {
    using mounted = await mountIsland({
      build: async () => bundle,
      root: ROOT4,
      file: 'apps/web/app/text/text.island.tsx',
    });
    expect(mounted.el.textContent).toBe(
      'import("x-vendor-solid:solid-js") from"x-vendor-solid:@solidjs/web"',
    );
  }, 30_000);

  test("each package's namespace is its own: heldRead through web, no render in solid-js", async () => {
    using mounted = await mountIsland({
      build: async () => bundle,
      root: ROOT4,
      file: 'apps/web/app/ns/ns.island.tsx',
    });
    expect(mounted.el.textContent).toBe('function,false,function');
  }, 30_000);
});

describe('a group of islands one page renders together', () => {
  const ROOT3 = processRoot(join(import.meta.dir, '..', '.island-fixture', 'vendor-solid-group'));

  afterAll(async () => {
    await rm(ROOT3, { recursive: true, force: true });
  });

  test('its shared chunk is renamed by its linked bytes and both entries boot', async () => {
    await rm(ROOT3, { recursive: true, force: true });
    const write = (path: string, source: string) => Bun.write(join(ROOT3, path), source);
    await write('package.json', JSON.stringify({ name: 'vendor-group-fixture' }));
    await write(
      'apps/web/app/pair/page.tsx',
      "const A = island({ src: './a.island.tsx' });\nconst B = island({ src: './b.island.tsx' });\n",
    );
    // A helper both import, itself importing Solid: the shared chunk holds a placeholder too.
    await write(
      'apps/web/app/pair/label.ts',
      `import { createSignal } from 'solid-js';
export const label = (text: string) => { const [value] = createSignal(text); return value; };
`,
    );
    for (const name of ['a', 'b']) {
      await write(
        `apps/web/app/pair/${name}.island.tsx`,
        `import { render } from '@solidjs/web';
import { label } from './label';
export function mount(el: HTMLElement): () => void {
  const value = label('${name}');
  return render(() => value(), el);
}
`,
      );
    }
    const bundle = await buildIslands(ROOT3, { vendorSolid: true, reuse: false });
    const vendor = bundle.shared.find((one) => isVendorChunk(one.url));
    const chunk = bundle.shared.find((one) => /\/chunk-[0-9a-z]+\.js$/.test(one.url));
    expect(chunk?.url).toBe(`/islands/chunk-${contentHash(chunk?.code ?? '')}.js`);
    expect(chunk?.code).toContain(`"./${vendor?.url.split('/').at(-1)}"`);
    for (const entry of bundle.chunks) {
      expect(entry.imports).toEqual([chunk?.url ?? '', vendor?.url ?? ''].sort());
      expect(entry.url).toBe(`/islands/${entry.moduleId}-${contentHash(entry.code)}.js`);
      using mounted = await mountIsland({
        build: async () => bundle,
        root: ROOT3,
        file: entry.file,
      });
      expect(mounted.el.textContent).toBe(entry.moduleId);
    }
  }, 30_000);
});

describe('islands.vendorSolid in app.config.ts', () => {
  test('turns it on for a build that passes no option, and an option overrides it', async () => {
    const config = join(ROOT, 'app.config.ts');
    await Bun.write(
      config,
      "export const config = { name: 'vendor-solid-fixture', islands: { vendorSolid: true } };\n",
    );
    try {
      const configured = await buildIslands(ROOT, { reuse: false });
      expect(configured.shared.filter((one) => isVendorChunk(one.url))).toHaveLength(1);
      const overridden = await buildIslands(ROOT, { reuse: false, vendorSolid: false });
      expect(overridden.shared.filter((one) => isVendorChunk(one.url))).toEqual([]);
    } finally {
      await rm(config, { force: true });
    }
  }, 30_000);
});

describe('VENDOR_SPECIFIER', () => {
  test('answers solid-js and @solidjs/web, and leaves the rest to the island', () => {
    for (const one of ['solid-js', '@solidjs/web']) {
      expect(VENDOR_SPECIFIER.test(one)).toBe(true);
    }
    for (const one of [
      'solid-js/internal',
      '@solidjs/web/storage',
      'solid-js-extra',
      '@solidjs/webx',
    ]) {
      expect(VENDOR_SPECIFIER.test(one)).toBe(false);
    }
  });

  test('isVendorChunk is the file name, never a prefix', () => {
    expect(isVendorChunk('/islands/vendor-solid.abc123.js')).toBe(true);
    expect(isVendorChunk('/islands/vendor-solid-abc123.js')).toBe(false);
    expect(isVendorChunk('/islands/vendor-solid.abc123.js.map')).toBe(false);
  });
});

describe('the group cache key', () => {
  const parts = {
    group: ['a.island.tsx'],
    splitting: false,
    environment: 'e',
    compiler: 'c',
    persists: undefined,
  };

  test('a vendored build is another entry; an unvendored one keeps the key it always had', () => {
    expect(groupKey({ ...parts, vendor: true })).not.toBe(groupKey(parts));
    expect(groupKey({ ...parts, vendor: false })).toBe(groupKey(parts));
  });
});

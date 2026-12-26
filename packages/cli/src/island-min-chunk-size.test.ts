// `islands.minChunkSize` (#1956): a split build folds a small shared chunk into one that is loaded
// wherever it is, so a page asks for fewer files. Off, the bundler is asked exactly what it always
// was. Real builds: what folds, and into what, is the bundler's to decide.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
// why: Bun ships no recursive delete or utimes; `utimes` backdates a fixture so the cache's mtime
// race guard lets it be written.
import { rm, utimes } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import type { IslandBundle } from './island-bundle';
import { buildIslands, writeIslands } from './island-bundle';
import { clearIslandChunkCache } from './island-identity';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'min-chunk-size'));
const SHARED = { sharedChunks: true } as const;

/** Bun folds only where it costs a page next to nothing (about 1.5%): the file folded into is big. */
const BIG = `const PAYLOAD = '${'u'.repeat(20_000)}';\nexport const wide = (s: string): string => s + PAYLOAD.length;\nexport const raw = (): string => PAYLOAD;\n`;
const SMALL = "export function other(s: string): string { return s + ':other'; }\n";
const island = (name: string, small: boolean): string =>
  `import { raw, wide } from '../../shared/big';
${small ? "import { other } from '../../shared/small';\n" : ''}export function mount(el: { textContent: string; raw: number }): void {
  el.raw = raw().length;
  el.textContent = ${small ? `other('${name}') + ` : ''}wide('${name}');
}
`;

const write = (path: string, source: string): Promise<number> =>
  Bun.write(join(ROOT, path), source);

/** `a` and `b` load the big file; `c` and `d` load it and the small one: two shared chunks. */
beforeEach(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
  await write('package.json', JSON.stringify({ name: 'min-chunk-size-fixture' }));
  await write('apps/web/shared/big.ts', BIG);
  await write('apps/web/shared/small.ts', SMALL);
  for (const name of ['a', 'b', 'c', 'd']) {
    await write(`apps/web/app/${name}/${name}.island.tsx`, island(name, name > 'b'));
  }
});

afterEach(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
});

/** Every file of a bundle, by URL: the URL is a hash of the bytes, and the bytes are beside it. */
const filesOf = (bundle: IslandBundle): readonly (readonly [string, string])[] =>
  [...bundle.chunks, ...bundle.shared].map((one) => [one.url, one.code] as const);

/** What `Bun.build` was handed for each group, while `run` built. */
async function asked(run: () => Promise<unknown>): Promise<readonly Bun.BuildConfig[]> {
  const builds = spyOn(Bun, 'build');
  try {
    await run();
    return builds.mock.calls.map(([config]) => config);
  } finally {
    builds.mockRestore();
  }
}

describe('a split build with minChunkSize', () => {
  test('folds the small chunk into the one its importers load already, and each island runs', async () => {
    const plain = await buildIslands(ROOT, { ...SHARED, reuse: false });
    const folded = await buildIslands(ROOT, { ...SHARED, reuse: false, minChunkSize: 3_000 });
    expect(plain.shared).toHaveLength(2);
    expect(folded.shared).toHaveLength(1);
    expect(folded.chunks.map((one) => one.imports.length)).toEqual([1, 1, 1, 1]);

    const out = join(ROOT, 'out');
    await writeIslands(folded, out);
    for (const chunk of folded.chunks) {
      const built = (await import(join(out, chunk.url.slice(1)))) as {
        mount: (el: { textContent: string; raw: number }) => void;
      };
      const el = { textContent: '', raw: 0 };
      built.mount(el);
      const name = chunk.moduleId;
      expect(el).toEqual({
        textContent: `${name > 'b' ? `${name}:other` : ''}${name}20000`,
        raw: 20_000,
      });
    }
  });

  test('app.config.ts turns it on for every build that reads the app', async () => {
    await write(
      'app.config.ts',
      "export const config = { name: 'fold', islands: { sharedChunks: true, minChunkSize: 3000 } };\n",
    );
    expect((await buildIslands(ROOT, { reuse: false })).shared).toHaveLength(1);
  });

  test('a changed size is another cache entry, never the old files', async () => {
    const old = new Date(performance.timeOrigin + performance.now() - 3_600_000);
    for await (const one of new Bun.Glob('**/*').scan({ cwd: ROOT, onlyFiles: false })) {
      await utimes(join(ROOT, one), old, old);
    }
    const build = async (minChunkSize: number) =>
      (await buildIslands(ROOT, { ...SHARED, minChunkSize })).shared.length;
    expect(await build(0)).toBe(2);
    expect(await build(3_000)).toBe(1);
    // Each answered from the entry its own build wrote: the premise of the two lines above.
    for (const [size, files] of [
      [0, 2],
      [3_000, 1],
    ] as const) {
      expect(await asked(async () => expect(await build(size)).toBe(files))).toEqual([]);
    }
  });

  // Bun throws on the option without `splitting`, and an island on its own route set has none.
  test('an island built alone has no chunk to fold: the same files as without it', async () => {
    const alone = await buildIslands(ROOT, { sharedChunks: false, reuse: false });
    const sized = await buildIslands(ROOT, {
      sharedChunks: false,
      reuse: false,
      minChunkSize: 3_000,
    });
    expect(filesOf(sized)).toEqual(filesOf(alone));
  });
});

describe('without it — the default', () => {
  test.each([true, false])(
    'the bundler is not handed the option (sharedChunks: %p)',
    async (on) => {
      for (const said of [{}, { minChunkSize: 0 }]) {
        const configs = await asked(() =>
          buildIslands(ROOT, { sharedChunks: on, reuse: false, ...said }),
        );
        expect(configs.length).toBeGreaterThan(0);
        for (const config of configs) expect(config).not.toHaveProperty('minChunkSize');
      }
    },
  );
});

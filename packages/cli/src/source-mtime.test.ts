// `newestSourceMtime`: what moves `budgets`' freshness and what does not. Every path is pinned with
// `utimes`, so each case states the clock it reads.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
// why: Bun has no temp-directory, recursive-remove or set-mtime native.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
// why: Bun lists no directory by its entries' kinds; read here to count how often each is listed.
import * as files from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { dirname, join } from 'node:path';
import { newestSourceMtime } from './source-mtime';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const at = (root: string, path: string, seconds: number): void =>
  utimesSync(join(root, path), seconds, seconds);

/** `apps/web/site/page.tsx` and its test, every file and directory at 1000 s. */
const tree = async (): Promise<string> => {
  const root = mkdtempSync(join(tmpdir(), 'source-mtime-'));
  roots.push(root);
  mkdirSync(join(root, 'apps', 'web', 'site'), { recursive: true });
  await Bun.write(join(root, 'apps/web/site/page.tsx'), 'export {};\n');
  await Bun.write(join(root, 'apps/web/site/page.test.tsx'), 'export {};\n');
  for (const path of ['apps/web/site/page.tsx', 'apps/web/site/page.test.tsx', 'apps/web/site']) {
    at(root, path, 1000);
  }
  at(root, 'apps/web', 1000);
  at(root, 'apps', 1000);
  return root;
};

describe('unit · newestSourceMtime', () => {
  test('a source file, in milliseconds', async () => {
    const root = await tree();
    at(root, 'apps/web/site/page.tsx', 2000);
    expect(await newestSourceMtime(root)).toBe(2_000_000);
  });

  test('a test file ships no bytes, so it moves nothing', async () => {
    const root = await tree();
    at(root, 'apps/web/site/page.test.tsx', 3000);
    expect(await newestSourceMtime(root)).toBe(1_000_000);
  });

  test('a source directory counts: it is what a deletion moves', async () => {
    const root = await tree();
    at(root, 'apps/web', 4000);
    expect(await newestSourceMtime(root)).toBe(4_000_000);
  });

  // An island's imported JSON grew to 88 KB in place, and `budgets` was green on the old 93 KB.
  test.each([
    'apps/web/app/map/countries.json',
    'apps/web/app/map/map.css',
    'apps/web/app/map/pin.svg',
    'apps/web/public/font.woff2',
    'packages/i18n/catalogs/en.json',
    'packages/maps/data/tiles.txt',
    'site/content/hello.md',
    'tsconfig.json',
    'package.json',
    'apps/web/package.json',
  ])('%s is an input of the build, edited in place', async (path) => {
    const root = await tree();
    await Bun.write(join(root, path), 'x\n');
    at(root, path, 6000);
    for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) at(root, dir, 1000);
    expect(await newestSourceMtime(root)).toBe(6_000_000);
  });

  test('what no build reads moves nothing: installs, output, dot directories, declarations', async () => {
    const root = await tree();
    for (const path of [
      'apps/web/node_modules/pkg/index.js',
      'packages/ui/dist/index.js',
      'apps/web/.cache/a.json',
      'apps/web/site/types.d.ts',
      'docs/notes.md',
    ]) {
      await Bun.write(join(root, path), 'x\n');
      at(root, path, 7000);
      for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) at(root, dir, 1000);
    }
    expect(await newestSourceMtime(root)).toBe(1_000_000);
  });

  // In the framework's own repository an edit of `packages/ui` moved the bytes of every app there,
  // and `budgets` answered with the build before it.
  test('a framework linked to its source is an input, one from the registry is not', async () => {
    const root = await tree();
    const beside = await tree();
    const [page, test] = ['src/page.ts', 'src/page.test.ts'];
    for (const path of [page, test]) await Bun.write(join(beside, path), 'export {};\n');
    const scope = join(root, 'node_modules', '@ultimat3');
    await Bun.write(join(scope, 'core', page), 'export {};\n');
    at(root, 'node_modules/@ultimat3/core/src/page.ts', 8000);
    symlinkSync(beside, join(scope, 'ui'), 'dir');
    for (const path of [page, 'src']) at(beside, path, 1000);
    at(beside, test, 9000);
    expect(await newestSourceMtime(root)).toBe(1_000_000);
    at(beside, page, 5000);
    expect(await newestSourceMtime(root)).toBe(5_000_000);
  });

  // Beside `src`, a build reads catalogs and styles. What a tool leaves there is none of its inputs,
  // and moves the folder: each gate would build again.
  test('a linked package is one whole, less what installs and tools leave in it', async () => {
    const root = await tree();
    const beside = await tree();
    const [catalog, ...left] = [
      'catalogs/en.json',
      'node_modules/pkg/index.js',
      'dist/index.js',
      '.x/a.json',
      'coverage/lcov.info',
      'tsconfig.tsbuildinfo',
    ];
    for (const path of [catalog, ...left]) await Bun.write(join(beside, path), '{}\n');
    mkdirSync(join(root, 'node_modules', '@ultimat3'), { recursive: true });
    symlinkSync(beside, join(root, 'node_modules', '@ultimat3', 'ui'), 'dir');
    for (const path of [catalog, 'catalogs']) at(beside, path, 1000);
    for (const path of [...left, 'dist', '.x', 'coverage', '.']) at(beside, path, 9000);
    expect(await newestSourceMtime(root)).toBe(1_000_000);
    at(beside, catalog, 5000);
    expect(await newestSourceMtime(root)).toBe(5_000_000);
  });

  test('a package that is the app’s own and linked besides is walked once', async () => {
    const root = await tree();
    await Bun.write(join(root, 'packages/ui/src/page.ts'), 'export {};\n');
    mkdirSync(join(root, 'node_modules', '@ultimat3'), { recursive: true });
    symlinkSync(join(root, 'packages/ui'), join(root, 'node_modules', '@ultimat3', 'ui'), 'dir');
    // As it is asked for: a root behind a link is the same folders.
    const asked = join(await tree(), 'root');
    symlinkSync(root, asked, 'dir');
    const spy = spyOn(files, 'readdir');
    try {
      expect(await newestSourceMtime(asked)).toBeDefined();
      const real = realpathSync(root);
      // From the root on: what the system names a temporary folder may hold `ui` itself.
      const listed = spy.mock.calls
        .map(([dir]) => String(dir))
        .filter((dir) => dir.replace(real, '').includes('ui'));
      expect(listed.filter((dir) => !dir.includes('node_modules')).sort()).toEqual([
        join(real, 'packages/ui'),
        join(real, 'packages/ui/src'),
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test('app.config.ts and bun.lock count, outside every source glob', async () => {
    const root = await tree();
    await Bun.write(join(root, 'bun.lock'), '{}\n');
    at(root, 'bun.lock', 5000);
    expect(await newestSourceMtime(root)).toBe(5_000_000);
  });

  test('an app with no source has none', async () => {
    const root = mkdtempSync(join(tmpdir(), 'source-mtime-'));
    roots.push(root);
    expect(await newestSourceMtime(root)).toBeUndefined();
  });
});

// The compiler keeps what it checked last time. What must hold: an error is reported the run it
// appears and gone the run it is fixed, wherever the edit was, and a cache that is damaged, or
// written by two runs at once, costs time and never a verdict.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun creates no symlink and lists no directory; the fixture borrows this checkout's compiler.
import { chmodSync, mkdirSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tempTrees } from '../../packages/testing/src/temp-tree';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './run';
import { runTestTypecheck, TESTS_BUILD_INFO, TESTS_TSCONFIG } from './test-typecheck';

// Each case starts the real compiler several times.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const trees = tempTrees();
afterAll(() => trees.dispose());

let root = '';
const write = (path: string, text: string): Promise<number> => Bun.write(`${root}/${path}`, text);
const files = async (): Promise<readonly string[]> => {
  const { diagnostics, failure } = await runTestTypecheck(root);
  expect(failure).toBeUndefined();
  return diagnostics.map((one) => `${one.file}:${String(one.line)}`);
};
const cacheDir = (): string => `${root}/${TESTS_BUILD_INFO.replace(/\/[^/]+$/, '')}`;

const USE = "import { width } from './width';\nexport const wide: number = width;\n";

beforeAll(async () => {
  root = trees.make('test-typecheck-');
  mkdirSync(`${root}/node_modules`);
  // `typescript` too: a Windows shim in `.bin` starts the compiler beside it, not where the link leads.
  // A junction needs no privilege there; elsewhere the type is ignored.
  for (const name of ['.bin', 'typescript'])
    symlinkSync(`${repoRoot()}/node_modules/${name}`, `${root}/node_modules/${name}`, 'junction');
  await write(
    TESTS_TSCONFIG,
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        incremental: false,
        types: [],
        lib: ['es2022'],
      },
      include: ['packages/*/src/**/*.test.ts'],
    }),
  );
  await write('packages/a/src/width.ts', 'export const width = 1;\n');
  await write('packages/a/src/a.test.ts', USE);
  await write('packages/b/src/b.test.ts', 'export const b: string = "b";\n');
});

describe('live process · the second run answers what a first run would', () => {
  test('an error in a file nothing edited is found, stays found, and goes when it is fixed', async () => {
    expect(await files()).toEqual([]);
    expect(await Bun.file(`${root}/${TESTS_BUILD_INFO}`).exists()).toBe(true);
    await write('packages/a/src/width.ts', "export const width = 'one';\n");
    expect(await files()).toEqual(['packages/a/src/a.test.ts:2']);
    // Nothing changed since: the kept answer is still the error, never "nothing to check".
    expect(await files()).toEqual(['packages/a/src/a.test.ts:2']);
    await write('packages/a/src/width.ts', 'export const width = 1;\n');
    expect(await files()).toEqual([]);
  });

  test('a deleted module and a new test file are both seen', async () => {
    await Bun.file(`${root}/packages/a/src/width.ts`).delete();
    expect(await files()).toEqual(['packages/a/src/a.test.ts:1']);
    await write('packages/a/src/width.ts', 'export const width = 1;\n');
    await write('packages/b/src/new.test.ts', 'export const n: number = "n";\n');
    expect(await files()).toEqual(['packages/b/src/new.test.ts:1']);
    await Bun.file(`${root}/packages/b/src/new.test.ts`).delete();
    expect(await files()).toEqual([]);
  });

  test('a damaged cache costs a full check, never the verdict', async () => {
    await write('packages/b/src/b.test.ts', 'export const b: string = 2;\n');
    for (const damage of ['', '{"version":', '{"version":"0.0.0"}', 'not json']) {
      await write(TESTS_BUILD_INFO, damage);
      expect(await files(), damage).toEqual(['packages/b/src/b.test.ts:1']);
    }
    await write('packages/b/src/b.test.ts', 'export const b: string = "b";\n');
  });

  // The cache saves time. Where it cannot be read, written or put back, the answer is still the
  // compiler's: it was lost with the copy, or with the rename after the compile.
  test('a cache that cannot be written costs a full check, never the verdict', async () => {
    await write('packages/b/src/b.test.ts', 'export const b: string = 4;\n');
    const wrong = ['packages/b/src/b.test.ts:1'];
    const shared = `${root}/${TESTS_BUILD_INFO}`;
    const dir = cacheDir();
    if (process.getuid?.() !== 0) {
      expect(await files()).toEqual(wrong);
      chmodSync(dir, 0o555);
      try {
        expect(await files(), 'a read-only directory').toEqual(wrong);
      } finally {
        chmodSync(dir, 0o755);
      }
    }
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(`${shared}/held`, { recursive: true });
    expect(await files(), 'its name taken by a directory').toEqual(wrong);
    expect(readdirSync(dir)).toEqual([shared.split('/').at(-1) ?? '']);
    rmSync(dir, { recursive: true, force: true });
    await Bun.write(dir, 'a file where the directory belongs');
    expect(await files(), 'no directory to be had').toEqual(wrong);
    rmSync(dir);
    await write('packages/b/src/b.test.ts', 'export const b: string = "b";\n');
  });

  test('two runs at once both answer, and leave one whole cache and nothing else', async () => {
    rmSync(cacheDir(), { recursive: true, force: true });
    await write('packages/b/src/b.test.ts', 'export const b: string = 3;\n');
    const both = await Promise.all([files(), files()]);
    expect(both).toEqual([['packages/b/src/b.test.ts:1'], ['packages/b/src/b.test.ts:1']]);
    expect(readdirSync(cacheDir())).toEqual([TESTS_BUILD_INFO.split('/').at(-1) ?? '']);
    expect(await files()).toEqual(['packages/b/src/b.test.ts:1']);
  });
});

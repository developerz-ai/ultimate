// #1408, reproduced with the real compiler: a referenced project whose `.tsbuildinfo` says "up to
// date" while a declaration it promised is gone. `tsc -b` skips the project and blames the file
// downstream that imports it (TS6305); the pre-check names the project, the output and the rebuild.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no `Bun.*` equivalent — `mkdtemp`/`rm` own the throwaway root.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { exec } from './exec';
import { declarationOutputs, incompleteReferenceFindings } from './typecheck-references';

const TSC = join(import.meta.dir, '../../../node_modules/.bin/tsc');
const RERUN = 'verify' as const;

const tscB = async (root: string): Promise<{ code: number; stdout: string }> => {
  const result = await exec([TSC, '-b', '--pretty', 'false'], { cwd: root });
  return { code: result.code, stdout: result.stdout };
};

const project = (references: readonly string[]): string =>
  JSON.stringify({
    compilerOptions: {
      composite: true,
      emitDeclarationOnly: true,
      outDir: 'dist',
      rootDir: 'src',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: true,
      types: [],
    },
    include: ['src'],
    references: references.map((path) => ({ path })),
  });

/** `a` ← `b` ← the solution: `a`'s declarations are what `b` reads, `b`'s nobody does. */
async function solution(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'x-typecheck-refs-'));
  await Bun.write(join(root, 'a/tsconfig.json'), project([]));
  await Bun.write(join(root, 'a/src/index.ts'), 'export const x: number = 1;\n');
  await Bun.write(join(root, 'a/src/deep/more.ts'), 'export const z = 2;\n');
  await Bun.write(join(root, 'b/tsconfig.json'), project(['../a']));
  await Bun.write(
    join(root, 'b/src/index.ts'),
    "import { x } from '../../a/src/index';\nexport const y: number = x;\n",
  );
  await Bun.write(
    join(root, 'tsconfig.json'),
    '// solution\n{ "files": [], "references": [{ "path": "a" }, { "path": "./b/" },] }',
  );
  return root;
}

describe('unit · a referenced project trusted while its declarations are missing (#1408)', () => {
  test('fresh, then built: nothing to report, and tsc -b is green', async () => {
    const root = await solution();
    try {
      expect(await incompleteReferenceFindings(root, RERUN)).toEqual([]);
      expect((await tscB(root)).code).toBe(0);
      expect(await incompleteReferenceFindings(root, RERUN)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('a missing declaration names the project, the output and a fix that recovers', async () => {
    const root = await solution();
    try {
      expect((await tscB(root)).code).toBe(0);
      await rm(join(root, 'a/dist/index.d.ts'));
      // The defect, pinned: tsc keeps `a` and blames `b`, the file that did nothing wrong.
      const blind = await tscB(root);
      expect(blind.code).not.toBe(0);
      expect(blind.stdout).toStartWith('b/src/index.ts(1,19): error TS6305');

      const findings = await incompleteReferenceFindings(root, RERUN);
      expect(findings).toHaveLength(1);
      const [finding] = findings;
      expect(finding?.code).toBe('X_TYPECHECK_REFERENCE_INCOMPLETE');
      expect(finding?.cause).toContain('a/tsconfig.json');
      expect(finding?.cause).toContain('a/dist/index.d.ts');
      expect(finding?.fix).toBe(`rm a/tsconfig.tsbuildinfo && x verify --only typecheck`);

      // Running the fix's first half is what the caller does; the rebuild is then complete.
      await rm(join(root, 'a/tsconfig.tsbuildinfo'));
      expect((await tscB(root)).code).toBe(0);
      expect(await incompleteReferenceFindings(root, RERUN)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('a project nothing but the solution reads is not held to its outputs', async () => {
    const root = await solution();
    try {
      expect((await tscB(root)).code).toBe(0);
      await rm(join(root, 'b/dist/index.d.ts'));
      expect(await incompleteReferenceFindings(root, RERUN)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('a genuine type error upstream is still tsc’s to report', async () => {
    const root = await solution();
    try {
      await Bun.write(join(root, 'a/src/index.ts'), "export const x: number = 'no';\n");
      const result = await tscB(root);
      expect(result.code).not.toBe(0);
      expect(result.stdout).toContain('a/src/index.ts(1,14): error TS2322');
      expect(await incompleteReferenceFindings(root, RERUN)).toEqual([]);

      // Owing errors does not re-emit a lost declaration: tsc re-checks `a` and still blames `b`.
      // The finding stands, and once its fix runs the genuine error is the only one left.
      await rm(join(root, 'a/dist/index.d.ts'));
      expect((await tscB(root)).stdout).toContain('error TS6305');
      expect(await incompleteReferenceFindings(root, RERUN)).toHaveLength(1);
      await rm(join(root, 'a/tsconfig.tsbuildinfo'));
      const recovered = await tscB(root);
      expect(recovered.code).not.toBe(0);
      expect(recovered.stdout).toContain('a/src/index.ts(1,14): error TS2322');
      expect(recovered.stdout).not.toContain('TS6305');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('unit · declarationOutputs reads what a build info promised', () => {
  const names = [
    'lib.d.ts',
    './src/a.ts',
    './src/b.tsx',
    './src/c.mts',
    './src/t.d.ts',
    './x.json',
  ];

  test('ranges and single ids are 1-based; declarations and json promise nothing', () => {
    const info = {
      root: [[2, 4], 5, 6],
      fileNames: names,
      options: { outDir: './dist', rootDir: './src' },
    };
    expect(declarationOutputs(info, '/p')).toEqual([
      '/p/dist/a.d.ts',
      '/p/dist/b.d.ts',
      '/p/dist/c.d.mts',
    ]);
  });

  test('declarationDir wins, pending emit is excluded, and no outDir means beside the source', () => {
    const pending = { root: [[2, 4]], fileNames: names, affectedFilesPendingEmit: [[3, 1], 4] };
    expect(
      declarationOutputs(
        { ...pending, options: { declarationDir: './types', outDir: './dist' } },
        '/p',
      ),
    ).toEqual(['/p/types/a.d.ts']);
    expect(declarationOutputs({ ...pending, options: {} }, '/p')).toEqual(['/p/src/a.d.ts']);
  });

  test('no rootDir means the common directory of the sources', () => {
    const info = {
      root: [2, 3],
      fileNames: ['x', './src/a.ts', './src/deep/b.ts'],
      options: { outDir: './out' },
    };
    expect(declarationOutputs(info, '/p')).toEqual(['/p/out/a.d.ts', '/p/out/deep/b.d.ts']);
  });

  test('a build info this reader does not understand promises nothing', () => {
    expect(declarationOutputs(null, '/p')).toEqual([]);
    expect(declarationOutputs({ root: 'x' }, '/p')).toEqual([]);
    expect(declarationOutputs({ root: [9], fileNames: [], options: {} }, '/p')).toEqual([]);
  });
});

// #1408, reproduced with the real compiler: a referenced project whose `.tsbuildinfo` records a
// declaration output that is gone. `tsc -b` never re-emits it and blames the file downstream that
// imports it (TS6305); the pre-check names the project, the output and the rebuild.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no `Bun.*` equivalent — `mkdtemp`/`rm` own the throwaway root, `rename` moves a
// source as an author does, and `utimes` dates an edit after the build without a sleep.
import { mkdtemp, rename, rm, utimes } from 'node:fs/promises';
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

type Output = Readonly<Record<string, string | undefined>>;

const project = (references: readonly string[], output: Output = {}): string =>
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
      ...output,
    },
    include: ['src'],
    references: references.map((path) => ({ path })),
  });

/** `a` ← `b` ← the solution: `a`'s declarations are what `b` reads, `b`'s nobody does. */
async function solution(aOutput: Output = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'x-typecheck-refs-'));
  await Bun.write(join(root, 'a/tsconfig.json'), project([], aOutput));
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
      // What the build info records, never a prediction of what tsc does with it: owing errors,
      // the project is re-checked rather than skipped, and the record is just as wrong.
      expect(finding?.cause).toBe(
        'a/tsconfig.json: its build info a/tsconfig.tsbuildinfo records the declaration output a/dist/index.d.ts, which is missing',
      );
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

  // A renamed source's old declaration is no longer required: the rebuild the rename triggers
  // drops it, so it is not the caller's to repair (#1413 review).
  test('an obsolete output does not block, and tsc -b rebuilds past it', async () => {
    const root = await solution();
    try {
      expect((await tscB(root)).code).toBe(0);
      await rename(join(root, 'a/src/deep/more.ts'), join(root, 'a/src/deep/other.ts'));
      await rm(join(root, 'a/dist/deep/more.d.ts'));
      expect(await incompleteReferenceFindings(root, RERUN)).toEqual([]);
      expect((await tscB(root)).code).toBe(0);
      expect(await Bun.file(join(root, 'a/dist/deep/other.d.ts')).exists()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  // A source taken out of the project by its config, still on disk: the build info's `root` lists
  // it until tsc rebuilds, so membership is asked of the CURRENT config (#1413 re-review).
  test('a source the config now excludes does not block, and tsc -b rebuilds past it', async () => {
    const root = await solution();
    try {
      expect((await tscB(root)).code).toBe(0);
      const own = JSON.parse(await Bun.file(join(root, 'a/tsconfig.json')).text());
      await Bun.write(
        join(root, 'a/tsconfig.json'),
        JSON.stringify({ ...own, exclude: ['src/deep/more.ts'] }),
      );
      await rm(join(root, 'a/dist/deep/more.d.ts'));
      // The stale record, pinned: tsc 7 has not rewritten `root` yet.
      const info = await Bun.file(join(root, 'a/tsconfig.tsbuildinfo')).text();
      expect(info).toContain('./src/deep/more.ts');
      expect(await incompleteReferenceFindings(root, RERUN)).toEqual([]);
      expect((await tscB(root)).code).toBe(0);
      const rebuilt = await Bun.file(join(root, 'a/tsconfig.tsbuildinfo')).text();
      expect(rebuilt).not.toContain('./src/deep/more.ts');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  // "Due to be rebuilt" excuses nothing: tsc 7 writes a declaration only when its text changes,
  // so an edit after the build that leaves `index.d.ts` reading the same never brings it back.
  test('a rebuild that would not re-emit the missing declaration still blocks', async () => {
    const root = await solution();
    try {
      expect((await tscB(root)).code).toBe(0);
      await rm(join(root, 'a/dist/index.d.ts'));
      await Bun.write(join(root, 'a/src/index.ts'), 'export const x: number = 2;\n');
      // Dated from the build info, not the clock: the test preload may hold `Date` still.
      const later = new Date(Bun.file(join(root, 'a/tsconfig.tsbuildinfo')).lastModified + 60_000);
      await utimes(join(root, 'a/src/index.ts'), later, later);
      expect(await incompleteReferenceFindings(root, RERUN)).toHaveLength(1);
      expect((await tscB(root)).stdout).toContain('error TS6305');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  // Where tsc 7 actually writes, asked of the compiler rather than assumed: no `rootDir` mirrors
  // from the config directory (`dist/src/…`); `rootDir: ".."` moves the build info to `dist/a/`;
  // `tsBuildInfoFile` names it outright; an `outDir` set in an extended config still counts.
  test.each([
    [{ rootDir: undefined }, 'a/dist/src/index.d.ts', 'a/dist/tsconfig.tsbuildinfo'],
    [{ rootDir: '..' }, 'a/dist/a/src/index.d.ts', 'a/dist/a/tsconfig.tsbuildinfo'],
    [
      { tsBuildInfoFile: 'cache/custom.tsbuildinfo' },
      'a/dist/index.d.ts',
      'a/cache/custom.tsbuildinfo',
    ],
    [
      { outDir: undefined, rootDir: undefined, extends: true },
      'a/out/src/index.d.ts',
      'a/out/tsconfig.tsbuildinfo',
    ],
  ] as const)(
    'outputs and build info where tsc puts them: %j',
    async (output, declaration, info) => {
      const { extends: inherits, ...options } = { extends: false, ...output };
      const root = await solution(options);
      try {
        if (inherits) {
          const own = JSON.parse(await Bun.file(join(root, 'a/tsconfig.json')).text());
          await Bun.write(
            join(root, 'base/tsconfig.json'),
            '{ "compilerOptions": { "outDir": "../a/out" } }',
          );
          await Bun.write(
            join(root, 'a/tsconfig.json'),
            JSON.stringify({ ...own, extends: '../base/tsconfig' }),
          );
        }
        expect((await tscB(root)).code).toBe(0);
        expect(await Bun.file(join(root, declaration)).exists()).toBe(true);
        expect(await Bun.file(join(root, info)).exists()).toBe(true);
        expect(await incompleteReferenceFindings(root, RERUN)).toEqual([]);

        await rm(join(root, declaration));
        const [finding] = await incompleteReferenceFindings(root, RERUN);
        expect(finding?.cause).toContain(declaration);
        expect(finding?.fix).toBe(`rm ${info} && x verify --only typecheck`);
        await rm(join(root, info));
        expect((await tscB(root)).code).toBe(0);
        expect(await incompleteReferenceFindings(root, RERUN)).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    60_000,
  );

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
  const outputsOf = (info: unknown, base: string, configDir = base): readonly string[] =>
    declarationOutputs(info, base, configDir).map((pair) => pair.output);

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
    expect(outputsOf(info, '/p')).toEqual(['/p/dist/a.d.ts', '/p/dist/b.d.ts', '/p/dist/c.d.mts']);
  });

  test('declarationDir wins, pending emit is excluded, and no outDir means beside the source', () => {
    const pending = { root: [[2, 4]], fileNames: names, affectedFilesPendingEmit: [[3, 1], 4] };
    expect(
      outputsOf(
        { ...pending, options: { declarationDir: './types', outDir: './dist', rootDir: './src' } },
        '/p',
      ),
    ).toEqual(['/p/types/a.d.ts']);
    expect(outputsOf({ ...pending, options: {} }, '/p')).toEqual(['/p/src/a.d.ts']);
  });

  test('no rootDir means the config directory, as tsc 7 emits it', () => {
    const info = {
      root: [2, 3],
      fileNames: ['x', '../src/a.ts', '../src/deep/b.ts'],
      options: { outDir: './' },
    };
    expect(outputsOf(info, '/p/dist', '/p')).toEqual([
      '/p/dist/src/a.d.ts',
      '/p/dist/src/deep/b.d.ts',
    ]);
  });

  test('a build info this reader does not understand promises nothing', () => {
    expect(outputsOf(null, '/p')).toEqual([]);
    expect(outputsOf({ root: 'x' }, '/p')).toEqual([]);
    expect(outputsOf({ root: [9], fileNames: [], options: {} }, '/p')).toEqual([]);
  });
});

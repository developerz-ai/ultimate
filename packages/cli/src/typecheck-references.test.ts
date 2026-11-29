// #1408, reproduced with the real compiler: a referenced project whose `.tsbuildinfo` records a
// declaration output that is gone. `tsc -b` never re-emits it and blames the file downstream that
// imports it (TS6305); its own line is read back as the project, its build info and the rebuild.
// Nothing is predicted: where tsc reports no TS6305, there is no finding (#1413).

import { describe, expect, test } from 'bun:test';
// why: Bun ships no `Bun.*` equivalent — `mkdtemp`/`rm` own the throwaway root.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { exec } from './exec';
import { incompleteReferenceFindings, missingDeclarations } from './typecheck-references';

const TSC = join(import.meta.dir, '../../../node_modules/.bin/tsc');
const RERUN = 'verify' as const;

interface Run {
  readonly code: number;
  readonly stdout: string;
}

const tscB = async (root: string, pretty = false): Promise<Run> => {
  const result = await exec([TSC, '-b', '--pretty', String(pretty)], { cwd: root });
  return { code: result.code, stdout: result.stdout };
};

/** `tsc -b`, then what the step concludes from its output. */
async function check(root: string, pretty = false) {
  const run = await tscB(root, pretty);
  return { run, findings: await incompleteReferenceFindings(root, run.stdout, RERUN) };
}

type Options = Readonly<Record<string, unknown>>;

const project = (references: readonly string[], options: Options = {}, extra: Options = {}) =>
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
      ...options,
    },
    include: ['src'],
    references: references.map((path) => ({ path })),
    ...extra,
  });

const BOTH =
  "import { x } from '../../a/src/index';\nimport { z } from '../../a/src/deep/more';\nexport const y: number = x + z;\n";
const INDEX_ONLY = "import { x } from '../../a/src/index';\nexport const y: number = x;\n";

/** `a` ← `b` ← the solution: `a`'s declarations are what `b` reads. */
async function solution(aOptions: Options = {}, bSource = BOTH): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'x-typecheck-refs-'));
  await Bun.write(join(root, 'a/tsconfig.json'), project([], aOptions));
  await Bun.write(join(root, 'a/src/index.ts'), 'export const x: number = 1;\n');
  await Bun.write(join(root, 'a/src/deep/more.ts'), 'export const z: number = 2;\n');
  await Bun.write(join(root, 'b/tsconfig.json'), project(['../a']));
  await Bun.write(join(root, 'b/src/index.ts'), bSource);
  await Bun.write(
    join(root, 'tsconfig.json'),
    '// solution\n{ "files": [], "references": [{ "path": "a" }, { "path": "./b/" },] }',
  );
  return root;
}

async function within(root: Promise<string>, body: (root: string) => Promise<void>): Promise<void> {
  const dir = await root;
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('unit · a TS6305 read back as the project that needs rebuilding (#1408)', () => {
  test(
    'a complete build: green, nothing to report',
    () =>
      within(solution(), async (root) => {
        const { run, findings } = await check(root);
        expect(run.code).toBe(0);
        expect(findings).toEqual([]);
      }),
    60_000,
  );

  test(
    'a missing declaration names project, build info, output and source; the fix recovers',
    () =>
      within(solution(), async (root) => {
        expect((await tscB(root)).code).toBe(0);
        await rm(join(root, 'a/dist/index.d.ts'));
        const { run, findings } = await check(root);
        // The defect, pinned: tsc keeps `a` and blames `b`, the file that did nothing wrong.
        expect(run.code).not.toBe(0);
        expect(run.stdout).toStartWith('b/src/index.ts(1,19): error TS6305');
        expect(findings).toEqual([
          {
            code: 'X_TYPECHECK_REFERENCE_INCOMPLETE',
            cause:
              "a/tsconfig.json's build info a/tsconfig.tsbuildinfo records the declaration output a/dist/index.d.ts (from a/src/index.ts), which is missing — tsc -b reported it against the projects that read it (TS6305)",
            fix: 'rm a/tsconfig.tsbuildinfo && x verify --only typecheck',
            docs: expect.any(String),
          },
        ]);
        await rm(join(root, 'a/tsconfig.tsbuildinfo'));
        expect(await check(root)).toEqual({ run: { code: 0, stdout: '' }, findings: [] });
      }),
    60_000,
  );

  test(
    'two missing in one project are one finding; --pretty output reads the same',
    () =>
      within(solution(), async (root) => {
        expect((await tscB(root)).code).toBe(0);
        await rm(join(root, 'a/dist/index.d.ts'));
        await rm(join(root, 'a/dist/deep/more.d.ts'));
        const { run, findings } = await check(root, true);
        expect(run.stdout).toContain('\u001b[');
        expect(findings).toHaveLength(1);
        expect(findings[0]?.cause).toContain('(from a/src/index.ts) (and 1 more)');
      }),
    60_000,
  );

  test('the build info is the one tsc writes: rootDir "..", tsBuildInfoFile, extends', async () => {
    const cases = [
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
    ] as const;
    for (const [options, declaration, info] of cases) {
      const { extends: inherits, ...own } = { extends: false, ...options };
      await within(solution(own), async (root) => {
        if (inherits) {
          const config = JSON.parse(await Bun.file(join(root, 'a/tsconfig.json')).text());
          await Bun.write(
            join(root, 'base/tsconfig.json'),
            '{ "compilerOptions": { "outDir": "../a/out" } }',
          );
          await Bun.write(
            join(root, 'a/tsconfig.json'),
            JSON.stringify({ ...config, extends: '../base/tsconfig' }),
          );
        }
        expect((await tscB(root)).code).toBe(0);
        await rm(join(root, declaration));
        const [finding] = (await check(root)).findings;
        expect(finding?.cause).toContain(declaration);
        expect(finding?.fix).toBe(`rm ${info} && x verify --only typecheck`);
        await rm(join(root, info));
        expect((await check(root)).run.code).toBe(0);
      });
    }
  }, 120_000);

  // The three corners a prediction got wrong (#1413 review): tsc reports no TS6305, so no finding.
  test(
    'a literal dot directory in include: green, nothing to report',
    () =>
      within(
        solution({}, "import { g } from '../../a/src/.gen/g';\nexport const y: number = g;\n"),
        async (root) => {
          await Bun.write(join(root, 'a/src/.gen/g.ts'), 'export const g: number = 3;\n');
          const config = JSON.parse(await Bun.file(join(root, 'a/tsconfig.json')).text());
          await Bun.write(
            join(root, 'a/tsconfig.json'),
            JSON.stringify({ ...config, include: ['src', 'src/.gen/*.ts'] }),
          );
          expect(await check(root)).toEqual({ run: { code: 0, stdout: '' }, findings: [] });
          expect(await check(root)).toEqual({ run: { code: 0, stdout: '' }, findings: [] });
        },
      ),
    60_000,
  );

  test(
    'a directory newly excluded, its old declaration gone: green, nothing to report',
    () =>
      within(solution({}, INDEX_ONLY), async (root) => {
        expect((await tscB(root)).code).toBe(0);
        const config = JSON.parse(await Bun.file(join(root, 'a/tsconfig.json')).text());
        await Bun.write(
          join(root, 'a/tsconfig.json'),
          JSON.stringify({ ...config, exclude: ['src/deep'] }),
        );
        await rm(join(root, 'a/dist/deep/more.d.ts'));
        expect(await check(root)).toEqual({ run: { code: 0, stdout: '' }, findings: [] });
      }),
    60_000,
  );

  test(
    'declarationDir moved, the old layout gone: green, nothing to report',
    () =>
      within(solution(), async (root) => {
        expect((await tscB(root)).code).toBe(0);
        const config = JSON.parse(await Bun.file(join(root, 'a/tsconfig.json')).text());
        config.compilerOptions.declarationDir = 'types';
        await Bun.write(join(root, 'a/tsconfig.json'), JSON.stringify(config));
        await rm(join(root, 'a/dist/index.d.ts'));
        expect(await check(root)).toEqual({ run: { code: 0, stdout: '' }, findings: [] });
        expect(await Bun.file(join(root, 'a/types/index.d.ts')).exists()).toBe(true);
      }),
    60_000,
  );

  test(
    'a genuine type error is tsc’s own, never a reference finding',
    () =>
      within(solution(), async (root) => {
        await Bun.write(join(root, 'a/src/index.ts'), "export const x: number = 'no';\n");
        const { run, findings } = await check(root);
        expect(run.code).not.toBe(0);
        expect(run.stdout).toContain('a/src/index.ts(1,14): error TS2322');
        expect(findings).toEqual([]);
      }),
    60_000,
  );
});

describe('unit · missingDeclarations', () => {
  test('each distinct output once, in order; colour codes and other errors ignored', () => {
    const line = (out: string, src: string): string =>
      `b.ts(1,1): error TS6305: Output file '${out}' has not been built from source file '${src}'.`;
    const output = [
      line('/r/a/dist/x.d.ts', '/r/a/src/x.ts'),
      "c.ts(2,2): error TS2322: Type 'string' is not assignable to type 'number'.",
      `\u001b[91merror\u001b[0m\u001b[90m TS6305: \u001b[0mOutput file '/r/a/dist/y.d.ts' has not been built from source file '/r/a/src/y.ts'.`,
      line('/r/a/dist/x.d.ts', '/r/a/src/x.ts'),
    ].join('\n');
    expect(missingDeclarations(output)).toEqual([
      { output: '/r/a/dist/x.d.ts', source: '/r/a/src/x.ts' },
      { output: '/r/a/dist/y.d.ts', source: '/r/a/src/y.ts' },
    ]);
    expect(missingDeclarations('')).toEqual([]);
  });
});

describe('unit · which project produced a TS6305 pair (#1413)', () => {
  /** Two configs in one directory, emitting to `lib/` and `tools/`; the solution lists tools first. */
  async function sameDirectory(toolsOut: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'x-typecheck-owner-'));
    const config = (outDir: string) =>
      JSON.stringify({ compilerOptions: { composite: true, outDir, rootDir: 'src' } });
    await Bun.write(join(root, 'a/tsconfig.tools.json'), config(toolsOut));
    await Bun.write(join(root, 'a/tsconfig.lib.json'), config('lib'));
    await Bun.write(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        files: [],
        references: [{ path: 'a/tsconfig.tools.json' }, { path: 'a/tsconfig.lib.json' }],
      }),
    );
    return root;
  }

  const line = (root: string, out: string, source: string): string =>
    `b/src/index.ts(1,19): error TS6305: Output file '${join(root, out)}' has not been built from source file '${join(root, source)}'.\n`;

  test('two configs in one directory are told apart by where they emit', () =>
    within(sameDirectory('tools'), async (root) => {
      const output = line(root, 'a/lib/index.d.ts', 'a/src/index.ts');
      const findings = await incompleteReferenceFindings(root, output, RERUN);
      expect(findings.map((finding) => finding.fix)).toEqual([
        'rm a/tsconfig.lib.tsbuildinfo && x verify --only typecheck',
      ]);
    }));

  test('a pair two projects could have produced has no owner, so no rebuild is prescribed', () =>
    within(sameDirectory('lib'), async (root) => {
      const output = line(root, 'a/lib/index.d.ts', 'a/src/index.ts');
      expect(await incompleteReferenceFindings(root, output, RERUN)).toEqual([]);
    }));

  test('many missing outputs of one project are one finding, counted', () =>
    within(sameDirectory('tools'), async (root) => {
      const output = Array.from({ length: 2_000 }, (_, i) =>
        line(root, `a/lib/f${String(i)}.d.ts`, `a/src/f${String(i)}.ts`),
      ).join('');
      const findings = await incompleteReferenceFindings(root, output, RERUN);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.cause).toContain('(and 1999 more)');
    }));
});

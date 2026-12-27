// #450, reproduced with the real compiler: a dependency replaced in place with an OLD mtime — what
// a Bun hardlinked install of an already-cached version does — is skipped by `tsc -b` and caught
// by the invocation `typecheckArgs` chooses for a root with no references.

import { describe, expect, spyOn, test } from 'bun:test';
// why: Bun ships no `Bun.*` equivalent for either — `mkdtemp`/`rm` own the throwaway root, and
// `utimes` is the only way to hand a file the old mtime a hardlinked install carries.
import { mkdtemp, rm, utimes } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { exec } from './exec';
import { TSC_BUILDERS, TYPECHECK_BUILD_PEAK_MB, typecheckPeakMb } from './heavy-weights';
import { RUN_INSTALLED } from './installed-tool';
import * as memoryLimit from './memory-limit';
import { PARENT_RESERVE_BYTES } from './test-workers';
import { typecheckArgs, typecheckStep, usesProjectReferences } from './verify-typecheck';

const TSC = join(import.meta.dir, '../../../node_modules/.bin/tsc');
const OLD = new Date('2020-01-01T00:00:00Z');

// Awaited through the CLI's one subprocess boundary, never `Bun.spawnSync`: a synchronous wait
// holds the test worker's only thread, so a compiler that does not come back is a worker the test
// timeout cannot end.
const tsc = async (root: string, argv: readonly string[]): Promise<number> =>
  (await exec([TSC, ...argv.slice(1)], { cwd: root })).code;

async function writeDep(root: string, type: 'number' | 'string'): Promise<void> {
  const path = join(root, 'node_modules/dep/index.d.ts');
  await Bun.write(path, `export declare const x: ${type};\n`);
  await utimes(path, OLD, OLD);
}

describe('unit · the typecheck step cannot be fooled by an old mtime (#450)', () => {
  test('a root with references keeps -b; a root without them is -p .', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-typecheck-mode-'));
    try {
      expect(await usesProjectReferences(root)).toBe(false);
      expect(await typecheckArgs(root, 'tsc')).toEqual(['tsc', '-p', '.', '--pretty', 'false']);
      await Bun.write(join(root, 'tsconfig.json'), '{ "include": ["src"] }');
      expect(await usesProjectReferences(root)).toBe(false);
      await Bun.write(join(root, 'tsconfig.json'), '// solution\n{ "references": [] }');
      // No TypeScript installed: the flag is not known to exist, so `-b` runs plain.
      expect(await typecheckArgs(root, 'tsc')).toEqual(['tsc', '-b', '--pretty', 'false']);
      // TypeScript 7 installed: `-b` is bounded to TSC_BUILDERS concurrent projects.
      await Bun.write(join(root, 'node_modules/typescript/package.json'), '{"version":"7.0.2"}');
      expect(await typecheckArgs(root, 'tsc')).toEqual([
        'tsc',
        '-b',
        '--builders',
        String(TSC_BUILDERS),
        '--pretty',
        'false',
      ]);
      // An explicit `typecheckBin: "tsc"` backed by TypeScript 5, which refuses `--builders`.
      await Bun.write(join(root, 'node_modules/typescript/package.json'), '{"version":"5.9.3"}');
      expect(await typecheckArgs(root, 'tsc')).toEqual(['tsc', '-b', '--pretty', 'false']);
      // A `typecheckBin` of another name runs as written, whatever is installed.
      await Bun.write(join(root, 'node_modules/typescript/package.json'), '{"version":"7.0.2"}');
      expect(await typecheckArgs(root, 'tsc5')).toEqual(['tsc5', '-b', '--pretty', 'false']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // A 4 GB cap OOM-killed `--builders 2` (exit 137, 4,251 MB uncapped): the build is only as wide
  // as the memory this process may use.
  describe('the build is as wide as its memory', () => {
    const GIB = 2 ** 30;
    const widthOf = (argv: readonly string[]) => argv.slice(2, argv.indexOf('--pretty'));
    const withReferences = async (run: (root: string) => Promise<void>): Promise<void> => {
      const root = await mkdtemp(join(tmpdir(), 'x-typecheck-width-'));
      try {
        await Bun.write(join(root, 'tsconfig.json'), '{ "references": [] }');
        await Bun.write(join(root, 'node_modules/typescript/package.json'), '{"version":"7.0.2"}');
        await run(root);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    };

    test('each width fits its bytes, and the peak it is charged at', async () => {
      await withReferences(async (root) => {
        const at = (bytes?: number) => typecheckArgs(root, 'tsc', bytes);
        const full = ['--builders', String(TSC_BUILDERS)];
        expect(widthOf(await at())).toEqual(full);
        expect(widthOf(await at(64 * GIB))).toEqual(full);
        expect(widthOf(await at(TYPECHECK_BUILD_PEAK_MB * 2 ** 20))).toEqual(full);
        for (const gib of [4, 3.5, 3, 2.5]) {
          const argv = await at(gib * GIB);
          expect(typecheckPeakMb(argv)).toBeLessThanOrEqual(gib * 1024);
          expect(typecheckPeakMb(argv)).toBeLessThan(TYPECHECK_BUILD_PEAK_MB);
        }
        expect(widthOf(await at(4 * GIB))).toEqual(['--builders', '1']);
        // Nothing fits: the narrowest there is, never a refusal and never the widest.
        expect(widthOf(await at(GIB))).toEqual(['--builders', '1', '--checkers', '1']);
      });
    });

    test('the step runs the width its own limit holds, the parent kept out of it', async () => {
      const limit = spyOn(memoryLimit, 'detectMemoryLimit');
      try {
        await withReferences(async (root) => {
          const ran: (readonly string[])[] = [];
          const step = async (bytes: number): Promise<readonly string[]> => {
            limit.mockReturnValue({ bytes, source: 'cgroup' });
            await typecheckStep({
              root,
              env: { NODE_ENV: 'test' },
              runner: async (command) => {
                ran.push(command);
                return { command, code: 0, ok: true, stdout: '', stderr: '', durationMs: 0 };
              },
            });
            return widthOf((ran.at(-1) ?? []).slice(RUN_INSTALLED.length));
          };
          const fits = TYPECHECK_BUILD_PEAK_MB * 2 ** 20 + PARENT_RESERVE_BYTES;
          expect(await step(fits)).toEqual(['--builders', String(TSC_BUILDERS)]);
          expect(await step(fits - 1)).toEqual(['--builders', '1']);
        });
      } finally {
        limit.mockRestore();
      }
    });
  });

  test('the step reads the call the compiler points at before it blames a catalog', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-typecheck-key-'));
    try {
      const fixOf = async (call: string): Promise<string | undefined> => {
        await Bun.write(join(root, 'src/a.ts'), `${call}('posts.raed');\n`);
        const said = `src/a.ts(1,${String(call.length + 2)}): error TS2345: Argument of type '"posts.raed"' is not assignable to parameter of type '"posts.read"'.\n`;
        const outcome = await typecheckStep({
          root,
          env: { NODE_ENV: 'test' },
          runner: async (command) => ({
            command,
            code: 2,
            ok: false,
            stdout: said,
            stderr: '',
            durationMs: 0,
          }),
        });
        return outcome.findings[0]?.fix;
      };
      expect(await fixOf('can')).toStartWith('edit src/a.ts:1 — ');
      expect(await fixOf('t')).toStartWith('x i18n check   # ');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a back-dated dependency change is red under the chosen invocation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-typecheck-450-'));
    try {
      await Bun.write(
        join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            noEmit: true,
            incremental: true,
            types: [],
          },
          include: ['src'],
        }),
      );
      await Bun.write(
        join(root, 'node_modules/dep/package.json'),
        '{"name":"dep","types":"index.d.ts"}',
      );
      await Bun.write(
        join(root, 'src/a.ts'),
        "import { x } from 'dep';\nexport const y: number = x;\n",
      );
      await writeDep(root, 'number');
      const argv = await typecheckArgs(root, 'tsc');
      expect(await tsc(root, argv)).toBe(0);

      await writeDep(root, 'string');
      // The defect, pinned so the day tsc stops trusting dates this test says so: `-b` is green.
      expect(await tsc(root, ['tsc', '-b', '--pretty', 'false'])).toBe(0);
      expect(await tsc(root, argv)).not.toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});

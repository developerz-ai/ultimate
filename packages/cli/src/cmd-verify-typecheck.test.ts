// The `typecheck` step's one configurable edge: which binary `bunx` invokes. Its own file
// because `cmd-verify.test.ts` is at the 500-line ceiling and this is a separate question from
// how the runner sequences steps.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no `Bun.*` equivalent for either — `mkdtemp`/`rm` own a throwaway app root's
// lifetime, and `join` builds the host-separator path the floor file is written to.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { VERIFY_STEPS } from './cmd-verify';
import type { Runner } from './exec';
import { VERIFY_FLOOR_FILE } from './verify-floor';
import type { VerifyContext } from './verify-step';

const ctx: VerifyContext = {
  root: '/nowhere',
  runner: async () => ({
    command: ['true'],
    code: 0,
    ok: true,
    stdout: '',
    stderr: '',
    durationMs: 0,
  }),
};

describe('unit · x verify · typecheckBin', () => {
  // The errors are printed under the finding: the fix is to edit them and re-run the ledgered step,
  // never a raw `tsc` that repeats them outside the machine's memory accounting.
  test('a red typecheck names the edit and the step, not raw tsc', async () => {
    const step = VERIFY_STEPS.find((candidate) => candidate.name === 'typecheck');
    const root = await mkdtemp(join(tmpdir(), 'x-typecheck-fix-'));
    try {
      const runner: Runner = async (command) => ({
        command,
        code: 2,
        ok: false,
        stdout: 'a.ts(1,1): error TS1: no',
        stderr: '',
        durationMs: 0,
      });
      const outcome = await step?.run({ ...ctx, root, runner });
      const fix = outcome?.findings[0]?.fix ?? '';
      expect(fix).toStartWith('edit a.ts:1 — ');
      expect(fix).toEndWith('then: x verify --only typecheck');
      expect(fix).not.toContain('tsc -');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // `x.verify.json`'s `typecheckBin` swaps the binary `bunx` invokes and nothing else — same
  // mode, same step, same finding either way. Absent means `tsc`, unchanged.
  test("the typecheck step runs the floor's typecheckBin, and tsc without one", async () => {
    const step = VERIFY_STEPS.find((candidate) => candidate.name === 'typecheck');
    const root = await mkdtemp(join(tmpdir(), 'x-typecheck-bin-'));
    try {
      const ran: string[][] = [];
      const runner: Runner = async (command) => {
        ran.push([...command]);
        return { command, code: 0, ok: true, stdout: '', stderr: '', durationMs: 0 };
      };
      await step?.run({ ...ctx, root, runner });
      // No root `references`: one program, checked by content rather than by date (#450).
      expect(ran.at(-1)).toEqual(['bunx', '--no-install', 'tsc', '-p', '.', '--pretty', 'false']);

      await Bun.write(join(root, VERIFY_FLOOR_FILE), '{"steps":[],"typecheckBin":"tsgo"}');
      await step?.run({ ...ctx, root, runner });
      expect(ran.at(-1)).toEqual(['bunx', '--no-install', 'tsgo', '-p', '.', '--pretty', 'false']);

      await Bun.write(join(root, 'tsconfig.json'), '{ "references": [{ "path": "./a" }], }');
      await step?.run({ ...ctx, root, runner });
      // A `typecheckBin` is the app's own compiler and runs unchanged: TypeScript 5's `tsc -b`
      // refuses `--builders`. Only the framework's `tsc` is bounded (below).
      expect(ran.at(-1)).toEqual(['bunx', '--no-install', 'tsgo', '-b', '--pretty', 'false']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // #1408: `a`'s build info records a declaration that is gone; `tsc -b` blames `b` with TS6305.
  // The step reads that line back as `a`'s rebuild, and a real error beside it stays its own.
  test("a TS6305 becomes the upstream project's rebuild; other errors keep their own finding", async () => {
    const step = VERIFY_STEPS.find((candidate) => candidate.name === 'typecheck');
    const root = await mkdtemp(join(tmpdir(), 'x-typecheck-refs-'));
    try {
      await Bun.write(
        join(root, 'tsconfig.json'),
        '{ "files": [], "references": [{ "path": "b" }] }',
      );
      await Bun.write(join(root, 'b/tsconfig.json'), '{ "references": [{ "path": "../a" }] }');
      // The root's own TypeScript 7: the one `tsc` whose `-b` takes `--builders`.
      await Bun.write(join(root, 'node_modules/typescript/package.json'), '{"version":"7.0.2"}');
      await Bun.write(
        join(root, 'a/tsconfig.json'),
        '{ "compilerOptions": { "outDir": "dist", "rootDir": "src" } }',
      );
      const ts6305 = `b/src/index.ts(1,19): error TS6305: Output file '${join(root, 'a/dist/index.d.ts')}' has not been built from source file '${join(root, 'a/src/index.ts')}'.`;
      const ts2322 =
        "c/src/c.ts(4,2): error TS2322: Type 'string' is not assignable to type 'number'.";
      const ran: string[][] = [];
      const answering =
        (stdout: string): Runner =>
        async (command) => {
          ran.push([...command]);
          return { command, code: 2, ok: false, stdout, stderr: '', durationMs: 0 };
        };

      const alone = await step?.run({ ...ctx, root, runner: answering(ts6305) });
      expect(ran).toEqual([
        ['bunx', '--no-install', 'tsc', '-b', '--builders', '2', '--pretty', 'false'],
      ]);
      expect(alone?.ok).toBe(false);
      expect(alone?.findings.map((finding) => finding.code)).toEqual([
        'X_TYPECHECK_REFERENCE_INCOMPLETE',
      ]);
      expect(alone?.findings[0]?.fix).toBe(
        'rm a/tsconfig.tsbuildinfo && x verify --only typecheck',
      );

      const mixed = await step?.run({ ...ctx, root, runner: answering(`${ts6305}\n${ts2322}`) });
      expect(mixed?.findings.map((finding) => finding.code)).toEqual([
        'X_TYPECHECK_REFERENCE_INCOMPLETE',
        'X_TYPECHECK_FAILED',
      ]);
      // Never "edit b/src/index.ts": that file did nothing wrong.
      expect(mixed?.findings[1]?.fix).toStartWith('edit c/src/c.ts:4 — ');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

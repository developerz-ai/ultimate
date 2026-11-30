// The root `typecheck` script is the ledgered one: a raw `tsc -b` there would let an agent's compiler
// race the gate's over one `dist/`, with no entry in the machine ledger to explain the memory.
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no `Bun.*` equivalent — `mkdtemp`/`rm` own the throwaway root.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { TSC_BUILDERS } from '../packages/cli/src/heavy-weights';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import { referenceRefusal, tee, typecheckArgv } from './typecheck-locked';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

describe('unit · bun run typecheck', () => {
  test('the root script goes through the ledger, and no other script builds', async () => {
    const manifest: { scripts: Record<string, string> } = await Bun.file(
      join(repoRoot(), 'package.json'),
    ).json();
    expect(manifest.scripts['typecheck']).toBe('bun run scripts/typecheck-locked.ts');
    const rawBuilds = Object.entries(manifest.scripts).filter(
      ([, command]) => /\btsc -b\b/.test(command) && !command.includes('--clean'),
    );
    expect(rawBuilds).toEqual([]);
  });

  test('flags reach the compiler after its own', () => {
    expect(typecheckArgv('tsc', ['--force'])).toEqual([
      'tsc',
      '-b',
      '--builders',
      String(TSC_BUILDERS),
      '--pretty',
      '--force',
    ]);
  });

  // A whole-repo `tsc -b` holds one program per concurrent builder: at the default width it peaked
  // at 8.2 GB cold, at TSC_BUILDERS 3.4 GB (`heavy-weights.ts`). A caller's own width still wins.
  test('the build width is bounded, unless the caller names one', () => {
    expect(typecheckArgv('tsc', ['--builders', '6'])).toEqual([
      'tsc',
      '-b',
      '--pretty',
      '--builders',
      '6',
    ]);
  });

  // #1408: `tsc -b` blamed `b` with TS6305 for a declaration of `a`'s that is gone. The root script
  // reads tsc's own output back as `a`'s rebuild; with no TS6305 there is nothing to add, whatever
  // the flags (`--dry`, `--clean` and `--force` print none).
  test("a TS6305 in tsc's output is rendered as the upstream project's rebuild", async () => {
    const root = await mkdtemp(join(tmpdir(), 'typecheck-locked-refs-'));
    try {
      await Bun.write(
        join(root, 'tsconfig.json'),
        '{ "files": [], "references": [{ "path": "b" }] }',
      );
      await Bun.write(join(root, 'b/tsconfig.json'), '{ "references": [{ "path": "../a" }] }');
      await Bun.write(
        join(root, 'a/tsconfig.json'),
        '{ "compilerOptions": { "outDir": "dist", "rootDir": "src" } }',
      );
      // `--pretty`, as this script runs tsc: the colour codes are part of what is read.
      const output = `b/src/index.ts:1:19 - \u001b[91merror\u001b[0m\u001b[90m TS6305: \u001b[0mOutput file '${join(root, 'a/dist/index.d.ts')}' has not been built from source file '${join(root, 'a/src/index.ts')}'.`;
      const refused = await referenceRefusal(root, output);
      expect(refused).toContain('X_TYPECHECK_REFERENCE_INCOMPLETE');
      expect(refused).toContain('a/dist/index.d.ts (from a/src/index.ts)');
      expect(refused).toContain('fix:   rm a/tsconfig.tsbuildinfo && bun run typecheck');
      expect(
        await referenceRefusal(root, "a.ts:1:1 - error TS2322: Type 'string' …"),
      ).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('tee passes every byte through and answers the whole text', async () => {
    const written: string[] = [];
    const stream = new Response('one\ntwo ✓\n').body;
    if (stream === null) expect.unreachable('a Response over a string has a body');
    const text = await tee(stream, (bytes) => {
      written.push(new TextDecoder().decode(bytes));
    });
    expect(text).toBe('one\ntwo ✓\n');
    expect(written.join('')).toBe(text);
  });
});

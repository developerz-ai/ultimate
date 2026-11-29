// The root `typecheck` script is the ledgered one: a raw `tsc -b` there would let an agent's compiler
// race the gate's over one `dist/`, with no entry in the machine ledger to explain the memory.
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no `Bun.*` equivalent — `mkdtemp`/`rm` own the throwaway root.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import { incompleteReferences, typecheckArgv } from './typecheck-locked';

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
    expect(typecheckArgv('tsc', ['--force'])).toEqual(['tsc', '-b', '--pretty', '--force']);
  });

  // #1408: the root build trusts `a`'s build info while `b` reads a declaration of `a`'s that is
  // gone. Named before `tsc -b` runs and blames `b`; a forced, cleaning or dry run asks for no trust.
  test('a referenced project missing a declaration is refused by name', async () => {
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
      await Bun.write(join(root, 'a/src/index.ts'), 'export {};\n');
      await Bun.write(
        join(root, 'a/tsconfig.tsbuildinfo'),
        '{"root":[1],"fileNames":["./src/index.ts"],"options":{"outDir":"./dist","rootDir":"./src"}}',
      );
      const refused = await incompleteReferences(root, []);
      expect(refused).toContain('X_TYPECHECK_REFERENCE_INCOMPLETE');
      expect(refused).toContain('a/dist/index.d.ts');
      expect(refused).toContain('fix:   rm a/tsconfig.tsbuildinfo && bun run typecheck');
      expect(await incompleteReferences(root, ['--force'])).toBeUndefined();
      expect(await incompleteReferences(root, ['--clean'])).toBeUndefined();
      // A dry run prints tsc's build plan and writes nothing: it asks for no repair either.
      expect(await incompleteReferences(root, ['--dry'])).toBeUndefined();
      expect(await incompleteReferences(root, ['-d'])).toBeUndefined();

      await Bun.write(join(root, 'a/dist/index.d.ts'), 'export {};\n');
      expect(await incompleteReferences(root, [])).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

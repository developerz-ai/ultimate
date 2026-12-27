// A root of its own for a script that finds the repository from where it stands: its files are copies,
// what it imports is this checkout's, and the pages it rewrites are the test's to write.

// why: Bun has no recursive copy and no symlink of its own.
import { cp, mkdir, symlink } from 'node:fs/promises';
// why: Bun ships no path joiner.
import { dirname, join } from 'node:path';
import type { TempTree } from '../../packages/testing/src/temp-tree';
import { tempTree } from '../../packages/testing/src/temp-tree';
import { repoRoot } from './run';

export interface ScriptTree {
  readonly tree: TempTree;
  /** One run of the script in it: the exit code, and all it said. */
  readonly run: (
    ...argv: readonly string[]
  ) => Promise<{ readonly code: number; readonly out: string }>;
}

/** `script` (`scripts/x.ts`), with every script beside it, in a root that holds no page yet. */
export async function scriptTree(script: string): Promise<ScriptTree> {
  const tree = tempTree('script-tree-');
  const root = repoRoot();
  await cp(join(root, 'scripts'), join(tree.path, 'scripts'), {
    recursive: true,
    filter: (path) => !path.endsWith('.test.ts') && !path.includes('node_modules'),
  });
  for (const shared of ['packages', 'node_modules', 'package.json', 'tsconfig.json'])
    await symlink(join(root, shared), join(tree.path, shared));
  await mkdir(dirname(join(tree.path, script)), { recursive: true });
  return {
    tree,
    run: async (...argv) => {
      const child = tree.track(
        Bun.spawn([process.execPath, script, ...argv], {
          cwd: tree.path,
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: 60_000,
        }),
      );
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { code, out: out + err };
    },
  };
}

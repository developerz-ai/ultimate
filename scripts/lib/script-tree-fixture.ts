// A root of its own for a script that finds the repository from where it stands: its files are copies,
// what it imports is this checkout's, and all it writes or empties is the test's own.

// why: Bun has no recursive copy, no symlink and no listing of a folder of its own.
import { cp, mkdir, readdir, symlink } from 'node:fs/promises';
// why: Bun ships no path joiner.
import { dirname, join } from 'node:path';
import type { TempTree } from '../../packages/testing/src/temp-tree';
import { tempTree } from '../../packages/testing/src/temp-tree';
import { SCRATCH } from './guard-refresh-archive';
import { FORMS_FILE as GUARD_FORMS } from './guard-refresh-forms';
import { FORMS_FILE as KIT_FORMS } from './kit-refresh-forms';
import { repoRoot } from './run';

/** What a script writes under `packages/`: copies, so that a write reaches no file of this checkout. */
const WRITTEN = [GUARD_FORMS, KIT_FORMS];
/** What it empties: the folder is made by who needs it, and holds nothing of this checkout's. */
const EMPTIED = [dirname(SCRATCH)];

/** Each entry of `from` as a link in `to`; a folder that holds one of `own` is a real one. */
async function linkEntries(from: string, to: string, own: readonly string[]): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from)) {
    const under = own.flatMap((path) =>
      path === entry || path.startsWith(`${entry}/`) ? [path.slice(entry.length + 1)] : [],
    );
    if (under.length === 0) await symlink(join(from, entry), join(to, entry));
    else if (!under.includes('')) await linkEntries(join(from, entry), join(to, entry), under);
  }
}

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
  // The base has the `paths` by which a script finds `@ultimat3/*`.
  for (const shared of ['node_modules', 'package.json', 'tsconfig.json', 'tsconfig.base.json'])
    await symlink(join(root, shared), join(tree.path, shared));
  const inPackages = [...WRITTEN, ...EMPTIED].map((path) => path.slice('packages/'.length));
  await linkEntries(join(root, 'packages'), join(tree.path, 'packages'), inPackages);
  for (const path of WRITTEN) await cp(join(root, path), join(tree.path, path));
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

// The tree as the release would publish it: its files copied apart (the checkout is edited while
// this runs, and a stray ignored file would never reach a CI publish), every publishable workspace
// packed from that copy, and served as the version the release will carry.

// why: Bun has no copy that keeps a link, no lstat and no filesystem statistics.
import { cpSync, lstatSync, mkdirSync, statfsSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { dirname, join } from 'node:path';
import { TEMP_TREE_GIT_ENV } from '../../packages/testing/src/temp-tree';
import { fixtureTarget, headVersionOf } from '../upgrade-fixtures';
import type { PackedPackage } from '../upgrade-fixtures-packument';
import { packHead } from '../upgrade-fixtures-registry';
import { breakingBySection } from './changelog-pairing';
import { loadChangelog } from './changelog-store';
import type { Finding } from './log';
import { run } from './run';
import { ScriptError } from './script-error';

/** What `bun pm pack` reads: the packages, the lockfile it resolves them by, the CLI's `prepack`. */
const PACKED_FROM = ['packages', 'scripts', 'wiki', 'package.json', 'bun.lock'];

const GB = 1024 ** 3;
/** Clones, their installs and their builds, for one app at a time: 2 GB measured, with room. */
export const MIN_FREE_GB = 8;

export const freeGb = (dir: string): number => {
  const { bavail, bsize } = statfsSync(dir);
  return (bavail * bsize) / GB;
};

/** Refused before anything is written: a full disk is every other process's failure too. */
export function requireDisk(dir: string, free: number = freeGb(dir)): void {
  if (free >= MIN_FREE_GB) return;
  throw new ScriptError({
    code: 'X_REHEARSAL_UNBUILT',
    cause: `${dir} has ${free.toFixed(1)} GB free and a rehearsal needs ${String(MIN_FREE_GB)} GB`,
    fix: 'df -h   # free space there, or point TMPDIR at a disk that has it, then re-run',
  });
}

const present = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Every file git tracks or would add under `paths`, as it stands now; a tracked file deleted here
 * stays deleted.
 */
export async function snapshotTree(
  root: string,
  into: string,
  paths: readonly string[] = PACKED_FROM,
): Promise<void> {
  const listed = await run(['git', 'ls-files', '-z', '-co', '--exclude-standard', '--', ...paths], {
    cwd: root,
    env: { ...Bun.env, ...TEMP_TREE_GIT_ENV },
  });
  if (!listed.ok) {
    throw new ScriptError({
      code: 'X_REHEARSAL_UNBUILT',
      cause: `git ls-files exited ${String(listed.code)} in ${root}: ${listed.output.slice(-400)}`,
      fix: 'git status --short   # from the framework checkout; then re-run',
    });
  }
  for (const path of new Set(listed.output.split('\0').filter((one) => one !== ''))) {
    const from = join(root, path);
    if (!present(from)) continue;
    const to = join(into, path);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { verbatimSymlinks: true });
  }
}

export interface PackedTree {
  /** The version it is served as: the next release's, which its codemods are registered under. */
  readonly target: string;
  readonly stamped: string;
  readonly packed: readonly PackedPackage[];
  readonly findings: readonly Finding[];
}

/** `root` packed under `into`; the findings are `packHead`'s, one per workspace that would not. */
export async function packTree(root: string, into: string): Promise<PackedTree> {
  const tree = join(into, 'tree');
  await snapshotTree(root, tree);
  const manifest: unknown = await Bun.file(join(tree, 'packages', 'cli', 'package.json')).json();
  const stamped = headVersionOf(manifest);
  if (stamped === undefined) {
    throw new ScriptError({
      code: 'X_REHEARSAL_UNBUILT',
      cause: `${root}/packages/cli/package.json names no major.minor.patch version to upgrade to`,
      fix: 'bun run scripts/list-workspaces.ts --json   # every workspace and the version it stamps',
    });
  }
  const unreleased = breakingBySection(await loadChangelog(root)).get('unreleased') ?? [];
  const target = fixtureTarget(stamped, unreleased.length > 0, false, '');
  const { packed, findings } = await packHead(tree, join(into, 'packed'), target);
  return { target, stamped, packed, findings };
}

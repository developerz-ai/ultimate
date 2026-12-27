// The newest mtime over what a static build reads, for `budgets`' freshness: every file under the
// app's source directories but tests and declarations, whatever its extension (an island imports
// JSON, CSS and images, a page reads content), the root files that move bytes, and every directory
// walked: a deleted page changes no remaining file's mtime, only its directory's.

// why: Bun ships no directory listing with entry kinds; the walk must not enter an install.
import { readdir } from 'node:fs/promises';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { APP_CONFIG_FILE, SURFACES } from '@ultimat3/core';
import { linkedSources } from './budgets-inputs';
import { isGenerated, isTest } from './source-files';

/** Where an app keeps what a page can import: `SOURCE_GLOBS`' directories, whole. */
const SOURCE_DIRS = ['apps', 'packages', ...SURFACES];

/**
 * Root files that move a route's bytes: the config (pwa, theme, surfaces), the lockfile and
 * manifest, whose change is a framework or dependency upgrade, and how the compiler reads both.
 */
const BYTE_INPUTS = [
  APP_CONFIG_FILE,
  'bun.lock',
  'package.json',
  'tsconfig.json',
  'tsconfig.base.json',
] as const;

/**
 * Never an input: an install (the lockfile speaks for it, and `linkedSources` for a framework that
 * is linked), build output, a tool's own state.
 */
const isSkippedDir = (name: string): boolean =>
  name === 'node_modules' || name === 'dist' || name.startsWith('.');

/** `0` for a path that vanished between the listing and the stat: it is newer than nothing. */
const mtimeOf = async (path: string): Promise<number> => {
  try {
    return (await Bun.file(path).stat()).mtimeMs;
  } catch {
    return 0;
  }
};

/**
 * The newest mtime, in ms, or `undefined` for an app with no source at all. A file no page imports
 * counts too: the cost of that is one build, and of the reverse a budget read off another tree.
 */
export async function newestSourceMtime(root: string): Promise<number | undefined> {
  let newest = 0;
  const consider = async (path: string): Promise<void> => {
    // Stat first: a sibling's answer lands while this one waits.
    const ms = await mtimeOf(path);
    if (ms > newest) newest = ms;
  };
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
    if (entries === undefined) return;
    await consider(dir);
    await Promise.all(
      entries.map((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return isSkippedDir(entry.name) ? undefined : walk(path);
        return isTest(entry.name) || isGenerated(entry.name) ? undefined : consider(path);
      }),
    );
  };
  await Promise.all([
    ...SOURCE_DIRS.map((dir) => walk(join(root, dir))),
    ...BYTE_INPUTS.map((path) => consider(join(root, path))),
    linkedSources(root).then((dirs) => Promise.all(dirs.map(walk))),
  ]);
  return newest === 0 ? undefined : newest;
}

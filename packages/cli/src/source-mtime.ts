// The newest mtime over what a static build reads, for `budgets`' freshness: every file under the
// app's source directories but tests and declarations, whatever its extension (an island imports
// JSON, CSS and images, a page reads content), the root files that move bytes, and every directory
// walked: a deleted page changes no remaining file's mtime, only its directory's.

// why: Bun ships no directory listing with entry kinds; the walk must not enter an install.
import { readdir, realpath } from 'node:fs/promises';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { APP_CONFIG_FILE, mapBounded, SURFACES } from '@ultimat3/core';
import { linkedPackages, READS_AT_ONCE } from './budgets-inputs';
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
 * Never an input: an install (the lockfile speaks for it, and `linkedPackages` for a framework
 * that is linked), build output, a tool's own state.
 */
const isSkippedDir = (name: string): boolean =>
  name === 'node_modules' || name === 'dist' || name.startsWith('.');

/** Nor a test, a declaration, or what `tsc -b` notes beside a package's `src` in every gate. */
const isSkippedFile = (name: string): boolean =>
  isTest(name) || isGenerated(name) || name.endsWith('.tsbuildinfo');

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
  const width = READS_AT_ONCE;
  let newest = 0;
  const consider = async (path: string): Promise<void> => {
    // Stat first: a sibling's answer lands while this one waits.
    const ms = await mtimeOf(path);
    if (ms > newest) newest = ms;
  };
  // As the linked packages are told, so that one of the app's own that is linked too is walked once.
  const base = await realpath(root).catch(() => root);
  // A folder that a cache is made in is not edited by that, so its own time does not count.
  const linked = new Set(await linkedPackages(root));
  await mapBounded(BYTE_INPUTS, (path) => consider(join(base, path)), { width });
  let dirs = [...SOURCE_DIRS.map((dir) => join(base, dir)), ...linked];
  const walked = new Set<string>();
  while (dirs.length > 0) {
    const round = [...new Set(dirs)].filter((dir) => !walked.has(dir));
    for (const dir of round) walked.add(dir);
    dirs = [];
    const files: string[] = [];
    const listed = await mapBounded(
      round,
      (dir) => readdir(dir, { withFileTypes: true }).catch(() => undefined),
      { width },
    );
    for (const [at, dir] of round.entries()) {
      const entries = listed[at];
      if (entries === undefined) continue;
      if (!linked.has(dir)) files.push(dir);
      for (const entry of entries) {
        const path = join(dir, entry.name);
        if (!entry.isDirectory()) {
          if (!isSkippedFile(entry.name)) files.push(path);
        } else if (!isSkippedDir(entry.name) && !(linked.has(dir) && entry.name === 'coverage')) {
          // `coverage` at a package's root alone: below it, and in an app, that may be a page.
          dirs.push(path);
        }
      }
    }
    await mapBounded(files, consider, { width });
  }
  return newest === 0 ? undefined : newest;
}

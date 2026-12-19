// The framework a static build ran on, as one string the budgets step can compare: every resolved
// `@ultimat3/*` package by name and installed version. An upgrade changes the bytes every route
// ships while no file the app owns moves, and `bun.lock`'s mtime does not move either when the
// lockfile was committed before the install that applied it.

import { dirname, join } from 'node:path'; // why: Bun ships no path-join or dirname primitive.
import { stringField } from '@ultimat3/core';

const SCOPE = join('node_modules', '@ultimat3');

/**
 * The scope's `<name>/package.json` files. `followSymlinks`: a workspace-linked install makes every
 * package dir a symlink to its source, which an unfollowed scan skips, so it would report none.
 */
const manifests = (cwd: string): AsyncIterableIterator<string> =>
  new Bun.Glob('*/package.json').scan({ cwd, followSymlinks: true });

/**
 * Every `node_modules/@ultimat3` at or above `root`, nearest first: Bun resolves each package from
 * the nearest scope that holds IT, so a local `core` and a hoisted `ui` are both the app's.
 */
async function scopeDirs(root: string): Promise<readonly string[]> {
  const dirs: string[] = [];
  for (let dir = root; ; dir = dirname(dir)) {
    const candidate = join(dir, SCOPE);
    const found = await Array.fromAsync(manifests(candidate))
      .then((files) => files.length > 0)
      .catch(() => false);
    if (found) dirs.push(candidate);
    if (dirname(dir) === dir) return dirs;
  }
}

const versionOf = async (path: string): Promise<string | undefined> => {
  try {
    return stringField(await Bun.file(path).json(), 'version');
  } catch {
    return undefined;
  }
};

/**
 * `@ultimat3/core@32.0.1,@ultimat3/ui@32.0.1` — sorted, so equal installs compare equal — or
 * `undefined` with none installed, which leaves the budgets step on its mtime verdict alone. A
 * package is read from the nearest scope holding it; a farther copy of the same name is shadowed.
 */
export async function frameworkVersions(root: string): Promise<string | undefined> {
  const resolved = new Map<string, string>();
  // Shadowing is the manifest's presence, never its version: Bun resolves the nearest copy either
  // way, so a versionless local one still hides the hoisted copy's version.
  const shadowed = new Set<string>();
  for (const dir of await scopeDirs(root)) {
    for await (const file of manifests(dir)) {
      const name = file.split(/[\\/]/)[0] ?? '';
      if (shadowed.has(name)) continue;
      shadowed.add(name);
      const version = await versionOf(join(dir, file));
      if (version !== undefined) resolved.set(name, version);
    }
  }
  if (resolved.size === 0) return undefined;
  return [...resolved]
    .map(([name, version]) => `@ultimat3/${name}@${version}`)
    .sort()
    .join(',');
}

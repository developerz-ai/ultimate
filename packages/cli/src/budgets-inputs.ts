// The framework a static build ran on: as one string the budgets step can compare, every resolved
// `@ultimat3/*` package by name and installed version (an upgrade moves no file the app owns, nor
// `bun.lock`'s mtime where the lockfile was committed before the install that applied it), and
// where it is linked to its source, the packages an edit of it lands in.

import { readdir, realpath } from 'node:fs/promises'; // why: Bun follows no link and lists no names.
import { dirname, join } from 'node:path'; // why: Bun ships no path-join or dirname primitive.
import { mapBounded, stringField } from '@ultimat3/core';
import { hasPathSegment } from './path-segments';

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

/** What the freshness of a build reads at once: folders, links and file times. */
export const READS_AT_ONCE = 32;

const namesIn = (dir: string): Promise<readonly string[]> => readdir(dir).catch(() => []);

/**
 * The folder of every `@ultimat3/*` package an app has as a link to its source, where an edit moves
 * bytes and no version: the framework's own repository. An install from the registry has none,
 * whichever way its folders are linked: they end in a `node_modules`, and the versions speak for
 * them. Each package's own links are followed too, as an isolated install gives an app the few it
 * names itself.
 */
export async function linkedPackages(root: string): Promise<readonly string[]> {
  const width = READS_AT_ONCE;
  let scopes = (await namesIn(join(root, 'apps'))).map((app) => join(root, 'apps', app, SCOPE));
  for (let dir = root; ; dir = dirname(dir)) {
    scopes.push(join(dir, SCOPE));
    if (dirname(dir) === dir) break;
  }
  const found = new Set<string>();
  // What one round finds is the next one's: two packages that name each other end.
  while (scopes.length > 0) {
    const links = await mapBounded(
      scopes,
      async (scope) => (await namesIn(scope)).map((name) => join(scope, name)),
      { width },
    );
    const folders = await mapBounded(
      links.flat(),
      (link) => realpath(link).catch(() => undefined),
      { width },
    );
    scopes = [];
    for (const folder of folders) {
      if (folder === undefined || found.has(folder) || hasPathSegment(folder, 'node_modules')) {
        continue;
      }
      found.add(folder);
      scopes.push(join(folder, SCOPE));
    }
  }
  return [...found];
}

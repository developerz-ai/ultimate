// The framework a static build ran on, as one string the budgets step can compare: every resolved
// `@ultimat3/*` package by name and installed version. An upgrade changes the bytes every route
// ships while no file the app owns moves, and `bun.lock`'s mtime does not move either when the
// lockfile was committed before the install that applied it.

// why: Bun ships no path-join or dirname primitive.
import { dirname, join } from 'node:path';

const SCOPE = join('node_modules', '@ultimat3');

/**
 * The scope's `<name>/package.json` files. `followSymlinks`: a workspace-linked install makes every
 * package dir a symlink to its source, which an unfollowed scan skips, so it would report none.
 */
const manifests = (cwd: string): AsyncIterableIterator<string> =>
  new Bun.Glob('*/package.json').scan({ cwd, followSymlinks: true });

/** The nearest `node_modules/@ultimat3` at or above `root`: where Bun resolves the app's imports. */
async function scopeDir(root: string): Promise<string | undefined> {
  for (let dir = root; ; dir = dirname(dir)) {
    const candidate = join(dir, SCOPE);
    const found = await Array.fromAsync(manifests(candidate))
      .then((files) => files.length > 0)
      .catch(() => false);
    if (found) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
}

const versionOf = async (path: string): Promise<string | undefined> => {
  try {
    const parsed: unknown = await Bun.file(path).json();
    if (typeof parsed !== 'object' || parsed === null || !('version' in parsed)) return undefined;
    return typeof parsed.version === 'string' ? parsed.version : undefined;
  } catch {
    return undefined;
  }
};

/**
 * `@ultimat3/core@32.0.1,@ultimat3/ui@32.0.1` — sorted, so equal installs compare equal — or
 * `undefined` with none installed, which leaves the budgets step on its mtime verdict alone.
 */
export async function frameworkVersions(root: string): Promise<string | undefined> {
  const dir = await scopeDir(root);
  if (dir === undefined) return undefined;
  const entries: string[] = [];
  for await (const file of manifests(dir)) {
    const name = file.split(/[\\/]/)[0] ?? '';
    const version = await versionOf(join(dir, file));
    if (version !== undefined) entries.push(`@ultimat3/${name}@${version}`);
  }
  return entries.length === 0 ? undefined : entries.sort().join(',');
}

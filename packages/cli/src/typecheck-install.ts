// What the compiler stored, kept only while the install it was made against is still the one here.
// Which workspace reaches which package is in no file `tsc` compares: after `bun add` it repeated an
// error that was gone (TS2883, `-p` and `-b` alike), after `bun remove` a green a cold run refused.

// why: Bun ships no directory listing, no `readlink` and no delete that takes a missing file.
import { readdir, readlink, rm } from 'node:fs/promises';
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { isJsonObject, mapBounded } from '@ultimat3/core';
import { contentHash } from '@ultimat3/render/server';
import { READS_AT_ONCE } from './budgets-inputs';
import { lockDirOf } from './island-cache-inputs';
import { posixRelative, toPosix } from './posix-path';
import { buildInfoPath, createTsconfigReader, readTsconfig } from './tsconfig-effective';
import { referenceGraph } from './typecheck-references';
import { workspaceGlobs, workspaceManifestPaths } from './workspace-graph';

/** The install the stored results were made against, by its digest. */
export const TYPECHECK_INSTALL_FILE = '.x/typecheck-install';

const jsonAt = async (path: string): Promise<unknown> => {
  try {
    return (await Bun.file(path).json()) as unknown;
  } catch {
    // Absent or half-written: it names nothing here, and the install reports it.
    return undefined;
  }
};

const namesIn = (dir: string): Promise<readonly string[]> => readdir(dir).catch(() => []);

/** `zod`, `@scope/name`: what one `node_modules` offers by name. */
async function packagesIn(modules: string): Promise<readonly string[]> {
  const names = await namesIn(modules);
  const scoped = names.filter((name) => name.startsWith('@'));
  const within = await Promise.all(
    scoped.map(async (scope) =>
      (await namesIn(join(modules, scope))).map((name) => `${scope}/${name}`),
    ),
  );
  return [...names.filter((name) => !/^[.@]/.test(name)), ...within.flat()].sort();
}

/**
 * Where a name leads: a link's target, which names the version in Bun's store, or a folder's own
 * version. Never a date: an install hardlinks files older than the result they replace (#450).
 */
async function installedAs(path: string): Promise<string> {
  const link = await readlink(path).catch(() => undefined);
  if (link !== undefined) return toPosix(link);
  const manifest = await jsonAt(join(path, 'package.json'));
  return isJsonObject(manifest) ? String(manifest['version']) : '';
}

/** One package name of a lockfile's path: `@scope/name` is one segment, not two. */
const SEGMENT = /@[^/]+\/[^/]+|[^/]+/g;

/**
 * Where the packages are that change under one version and one line of the lockfile: a dependency that is a
 * folder (`file:`), and a patched one. By `store`, the folders of Bun's store, else where a hoisted install
 * puts what the lockfile names. Each once: the lockfile has an entry for every place a package is asked for
 * from, and the store one folder for them all.
 */
function unversioned(lock: string, store: readonly string[]): readonly string[] {
  let read: unknown;
  try {
    read = Bun.JSONC.parse(lock);
  } catch {
    // Half-written, or a merge nobody finished: `bun install` refuses it, and its text is in the digest.
  }
  const { packages, patchedDependencies } = isJsonObject(read) ? read : {};
  const patched = new Set(
    isJsonObject(patchedDependencies) ? Object.keys(patchedDependencies) : [],
  );
  const at = Object.entries(isJsonObject(packages) ? packages : {}).flatMap(([key, entry]) => {
    const resolved = Array.isArray(entry) ? String(entry[0]) : '';
    if (!/.@file:/.test(resolved) && !patched.has(resolved)) return [];
    const stored = `${resolved.slice(0, resolved.indexOf('@', 1)).replace('/', '+')}@`;
    const found = store.filter((folder) => folder.startsWith(stored));
    return found.length > 0
      ? found.map((folder) => `.bun/${folder}`)
      : [(key.match(SEGMENT) ?? []).join('/node_modules/')];
  });
  return [...new Set(at)];
}

/** What a compiler may read of a package. */
const TYPED = new Bun.Glob('**/*.{ts,tsx,mts,cts,json}');

/** Every such file below `dir`, by content. No link is followed: it leads to another package. */
async function contentOf(dir: string): Promise<string> {
  const names = await Array.fromAsync(TYPED.scan({ cwd: dir, followSymlinks: false })).catch(
    // No such folder: what the lockfile names is not installed yet.
    () => [],
  );
  const held = await mapBounded(
    names.sort(),
    // Gone since it was listed: an install is under way, and the run after it finds another digest.
    async (name) =>
      `${toPosix(name)} ${await Bun.file(join(dir, name))
        .text()
        .catch(() => '')}`,
    { width: READS_AT_ONCE },
  );
  return contentHash(held.join('\0'));
}

/**
 * The install as one string: the lockfile, and what each workspace's `node_modules` holds. Both,
 * because a pull moves the first before `bun install` moves the second, with a gate run between.
 *
 * A package is its version, and is read only where the version does not say what is in it (`unversioned`): reading
 * them all took ten times as long here. So one edited by hand is known by its new date, by `tsc` itself, and one put
 * back by a fresh install is not: delete `TYPECHECK_INSTALL_FILE` after that.
 */
export async function installDigest(root: string): Promise<string> {
  const lockDir = await lockDirOf(root);
  const dirs = new Set([root]);
  if (lockDir !== undefined) dirs.add(lockDir);
  for (const dir of [...dirs]) {
    const globs = workspaceGlobs(await jsonAt(join(dir, 'package.json')));
    for (const manifest of await workspaceManifestPaths(dir, globs)) {
      dirs.add(join(dir, manifest, '..'));
    }
  }
  const modules = [...dirs].map((dir) => join(dir, 'node_modules'));
  // The versions Bun's store holds, in the names of its folders: a dependency of a dependency too.
  const stores = await Promise.all(modules.map((at) => namesIn(join(at, '.bun'))));
  const named = await Promise.all(
    modules.map(async (at) => (await packagesIn(at)).map((name) => join(at, name))),
  );
  const held = await mapBounded(
    named.flat(),
    async (path) => `${posixRelative(root, path)} ${await installedAs(path)}`,
    { width: READS_AT_ONCE },
  );
  const lock = lockDir === undefined ? '' : await Bun.file(join(lockDir, 'bun.lock')).text();
  const read = await Promise.all(
    unversioned(lock, stores.flat()).map((at) =>
      contentOf(join(lockDir ?? root, 'node_modules', at)),
    ),
  );
  return contentHash([lock, ...stores.flat().sort(), ...held, ...read].join('\0'));
}

/** Where the compiler keeps what it found, for `root` and every project it references. */
async function buildInfos(root: string): Promise<readonly string[]> {
  const effectiveOf = createTsconfigReader(readTsconfig);
  return Promise.all(
    (await referenceGraph(root)).map(async (config) =>
      buildInfoPath(config, (await effectiveOf(config)).options),
    ),
  );
}

const anyExists = async (paths: readonly string[]): Promise<boolean> =>
  (await Promise.all(paths.map((path) => Bun.file(path).exists()))).includes(true);

/**
 * Runs the compiler on stored results of this very install, or on none: another's are deleted first,
 * and so are those no run here vouched for. Inside the checkout's compiler lock, as `tsc` itself.
 */
export async function onThisInstall<T>(root: string, tsc: () => Promise<T>): Promise<T> {
  const stamp = join(root, TYPECHECK_INSTALL_FILE);
  // Read before the run: an install that lands during it is another one's.
  const [installed, infos] = await Promise.all([installDigest(root), buildInfos(root)]);
  const known = await Bun.file(stamp)
    .text()
    .catch(() => undefined);
  if (known === installed) return tsc();
  // The stamp as well, and first: a run killed before it is written leaves results nobody vouches for.
  for (const path of [stamp, ...infos]) await rm(path, { force: true });
  const result = await tsc();
  // A project that stores nothing has nothing to vouch for, and its checkout may be read-only.
  if (await anyExists(infos)) await Bun.write(stamp, installed);
  return result;
}

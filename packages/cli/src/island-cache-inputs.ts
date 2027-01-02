// What an island group's cache entry is verified against besides its own files' bytes, each a digest
// read at most once per build: `inputFiles`, `resolutionDirs`, `packageLinks`, `environmentDigest`.
//
// In that order: the files the bundler read; the directory listings that decide how an import
// resolves; the packages it loaded as they are INSTALLED; and the environment every group shares
// (the lockfile, the tsconfig chain, the package manifests).

// why: Bun ships no directory listing (`readdir` answers the names a resolver chooses between), no
// `realpath`, no `lstat` and no directory `stat`.
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
// why: Bun ships no path API; the bundler names its inputs relative to the building process's cwd.
import { basename, dirname, join, resolve } from 'node:path';
import { trimTrailingSlashes } from '@ultimat3/core';
import { contentHash } from '@ultimat3/render/server';
import { hasPathSegment } from './path-segments';

/** One path's digest, or `undefined` when it is gone — each path read once per `buildIslands`. */
export type InputDigester = (path: string) => Promise<string | undefined>;

/** File bytes, hashed once per path — `undefined` when it is gone. */
export function inputDigester(): InputDigester {
  const seen = new Map<string, Promise<string | undefined>>();
  return (path) => {
    let digest = seen.get(path);
    if (digest === undefined) {
      digest = Bun.file(path)
        .text()
        .then(contentHash, () => undefined);
      seen.set(path, digest);
    }
    return digest;
  };
}

/** A directory's sorted entry names, hashed once per path — `undefined` when it is gone. */
export function listingDigester(): InputDigester {
  const seen = new Map<string, Promise<string | undefined>>();
  return (dir) => {
    let digest = seen.get(dir);
    if (digest === undefined) {
      digest = readdir(dir).then(
        (names) => contentHash([...names].sort().join('\n')),
        () => undefined,
      );
      seen.set(dir, digest);
    }
    return digest;
  };
}

/**
 * Metafile inputs (cwd-relative, some virtual) → the files on disk, absolute. `node_modules` is
 * left to `packageLinks`: a package is one manifest and one place, never thousands of files.
 */
export async function inputFiles(listed: readonly string[]): Promise<readonly string[]> {
  const cwd = process.cwd();
  const paths = [...new Set(listed.map((one) => resolve(cwd, one)))].filter(
    (path) => !hasPathSegment(path, 'node_modules'),
  );
  const present = await Promise.all(paths.map((path) => Bun.file(path).exists()));
  return paths.filter((_, index) => present[index]).sort();
}

/** A package a build loaded by name: the directory the import was written in, and the name. */
export interface PackageLink {
  readonly from: string;
  readonly name: string;
}

/** `chart/theme` → `chart`, `@scope/ui/tokens` → `@scope/ui`; nothing for a path or a scheme. */
function packageName(specifier: string): string | undefined {
  if (/^[./#]/.test(specifier) || specifier.includes(':')) return undefined;
  const [first, second] = specifier.split('/');
  return first?.startsWith('@') === true && second !== undefined ? `${first}/${second}` : first;
}

/** The root of the installed package `path` is in, and its name; nothing for the app's own file. */
function installedIn(path: string): { readonly root: string; readonly name: string } | undefined {
  const at = path.match(/^.*[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/);
  const name = at?.[1];
  return at === null || name === undefined
    ? undefined
    : { root: at[0], name: name.replaceAll('\\', '/') };
}

/** The half of a bundler metafile that says who imported what, and by which specifier. */
type ImportGraph = Readonly<
  Record<string, { readonly imports: readonly { readonly original?: string }[] }>
>;

/**
 * Every package the build reached, as each importer named it. The key holds the LOCKFILE, which is
 * what should be installed: a build between a `git pull` and its `bun install` filed the old
 * package's bytes under the new lockfile, and every build after the install was served them. A
 * sheet's `@use` is Sass's own, so no bundler edge names it, nor says which file wrote it: each
 * package the partials came from is asked for from the sheets and from every partial, since an
 * isolated install links a package's own dependency beside that package alone.
 */
export function packageLinks(
  graph: ImportGraph,
  sheets: readonly string[],
  partials: readonly string[],
): readonly PackageLink[] {
  const cwd = process.cwd();
  const links = new Map<string, PackageLink>();
  const add = (importer: string, name: string | undefined): void => {
    if (name === undefined) return;
    const from = installedIn(importer)?.root ?? dirname(importer);
    links.set(`${from}\0${name}`, { from, name });
  };
  for (const [file, { imports }] of Object.entries(graph)) {
    // A plugin's own module (`ultimate-island:…`) is on no disk to be asked from.
    if (/^[\w-]{2,}:/.test(file)) continue;
    for (const { original } of imports) add(resolve(cwd, file), packageName(original ?? './'));
  }
  const used = new Set(partials.flatMap((path) => installedIn(path)?.name ?? []));
  for (const from of [...sheets, ...partials]) for (const name of used) add(from, name);
  return [...links.values()];
}

/** What a link reaches, and when that last changed. */
export interface InstalledPackage {
  /** Its real directory and its manifest: a link that moved, and a package replaced in place. */
  readonly digest: string;
  readonly movedAt: number;
}

export type PackageDigester = (link: PackageLink) => Promise<InstalledPackage>;

const ABSENT: InstalledPackage = { digest: 'absent', movedAt: 0 };

/**
 * When an install last touched what `link` reaches. The link alone says it moved; a package
 * replaced behind an unmoved one shows in its directory (a file swapped in, whose own mtime is the
 * package cache's) or its manifest (written over). Gone since it was found is moving right now.
 */
const lastMoved = async (link: string, real: string, manifest: string): Promise<number> => {
  const times = [lstat(link), stat(real), stat(manifest).catch(() => undefined)];
  return Promise.all(times).then(
    (stats) => Math.max(...stats.map((one) => one?.mtimeMs ?? 0)),
    () => Number.POSITIVE_INFINITY,
  );
};

/** The nearest `node_modules/<name>` at or above the importer, as Bun finds it; each read once. */
export function packageDigester(): PackageDigester {
  const seen = new Map<string, Promise<InstalledPackage>>();
  const read = async (dir: string, name: string): Promise<InstalledPackage> => {
    const path = join(dir, 'node_modules', name);
    const real = await realpath(path).catch(() => undefined);
    if (real === undefined) return dirname(dir) === dir ? ABSENT : at(dirname(dir), name);
    const manifest = join(real, 'package.json');
    const text = await Bun.file(manifest)
      .text()
      .catch(() => '');
    // Asked after the manifest is read: a swap between the two leaves the later time, never a new
    // digest under an old one.
    const movedAt = await lastMoved(path, real, manifest);
    return { digest: contentHash(`${real}\0${text}`), movedAt };
  };
  const at = (dir: string, name: string): Promise<InstalledPackage> => {
    const key = `${dir}\0${name}`;
    const known = seen.get(key) ?? read(dir, name);
    seen.set(key, known);
    return known;
  };
  return ({ from, name }) => at(from, name);
}

/**
 * The digests one `buildIslands` call shares between every read and write of its cache: a file, a
 * listing or a package read before a build is the one its entry is stamped with.
 */
export const groupDigests = (): readonly [InputDigester, InputDigester, PackageDigester] => [
  inputDigester(),
  listingDigester(),
  packageDigester(),
];

/**
 * The directories whose listing decides what each input resolved AS: its own (a `util.ts` added
 * beside `util/` takes `./util` from `util/index.ts`; a `.tsx` beside a `.ts` takes the stem), and
 * for an `index.*` the parent too, where the shadowing file lands. A listing is the whole rule —
 * any added or removed name there is a miss, which over-invalidates only that group.
 */
export function resolutionDirs(inputs: readonly string[]): readonly string[] {
  const dirs = new Set<string>();
  for (const input of inputs) {
    dirs.add(dirname(input));
    if (basename(input).startsWith('index.')) dirs.add(dirname(dirname(input)));
  }
  return [...dirs].sort();
}

/** `extends` of a tsconfig, when it names a relative file: the chain a `paths` change lives in. */
async function tsconfigChain(file: string, seen: Set<string>): Promise<readonly string[]> {
  if (seen.has(file) || !(await Bun.file(file).exists())) return [];
  seen.add(file);
  const text = await Bun.file(file).text();
  const named = /"extends"\s*:\s*"(\.[^"]+)"/.exec(text)?.[1];
  if (named === undefined) return [text];
  const next = resolve(dirname(file), named.endsWith('.json') ? named : `${named}.json`);
  return [text, ...(await tsconfigChain(next, seen))];
}

/** A manifest's `workspaces` globs — the array form or Bun's `{ packages }` — or none. */
function workspaceGlobs(text: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const field =
    typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'workspaces') : [];
  const list = Array.isArray(field)
    ? field
    : typeof field === 'object' && field !== null
      ? Reflect.get(field, 'packages')
      : [];
  return Array.isArray(list) ? list.filter((one): one is string => typeof one === 'string') : [];
}

/** The nearest directory at or above `root` that holds a `bun.lock`: where its install was made. */
export async function lockDirOf(root: string): Promise<string | undefined> {
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    if (await Bun.file(join(dir, 'bun.lock')).exists()) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * Everything every group's resolution shares, hashed once per build: the nearest `bun.lock` (the
 * third-party code installed), and each `package.json` (`imports`, `exports`, workspaces) and
 * `tsconfig.json` (`paths`, with its relative `extends` chain) at the app root, each `apps/*`, the
 * lockfile's directory, and every workspace member either root declares — a member's `exports`
 * decides which of its files an island's `import 'lib'` reaches, and no bundler input says so.
 */
export async function environmentDigest(root: string): Promise<string> {
  const lockDir = await lockDirOf(root);
  const roots = [...new Set([root, ...(lockDir === undefined ? [] : [lockDir])])];
  const members = new Set<string>();
  for await (const one of new Bun.Glob('apps/*/package.json').scan({ cwd: root })) {
    members.add(dirname(join(root, one)));
  }
  for (const dir of roots) {
    const manifest = Bun.file(join(dir, 'package.json'));
    if (!(await manifest.exists())) continue;
    for (const pattern of workspaceGlobs(await manifest.text())) {
      const glob = new Bun.Glob(`${trimTrailingSlashes(pattern)}/package.json`);
      for await (const one of glob.scan({ cwd: dir })) {
        if (!hasPathSegment(one, 'node_modules')) members.add(dirname(join(dir, one)));
      }
    }
  }
  const dirs = [...roots, ...[...members].filter((dir) => !roots.includes(dir)).sort()];
  const parts: string[] = [];
  const seen = new Set<string>();
  if (lockDir !== undefined) parts.push(await Bun.file(join(lockDir, 'bun.lock')).text());
  for (const dir of dirs) {
    const manifest = Bun.file(join(dir, 'package.json'));
    parts.push(dir, (await manifest.exists()) ? await manifest.text() : '');
    parts.push(...(await tsconfigChain(join(dir, 'tsconfig.json'), seen)));
  }
  return contentHash(parts.join('\0'));
}

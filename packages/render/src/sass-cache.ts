// A content-addressed disk cache for one Sass compilation: keyed by the compiler, the file and its
// source, and valid only while every load still RESOLVES to the file it did and that file hashes the
// same.
//
// Sass has no cache across compilations, so every `.module.scss` re-parses
// `@ultimat3/ui/tokens`: on one adopter's app (140 modules), 3.7 s wall and 12 s CPU of
// `x manifest --check`'s 6.5 s wall.

// why: `compileStylesheet` is synchronous — Bun's loader `onLoad` path calls it inline — and Bun
// ships no synchronous file read, write or rename; `node:fs` is the only sync file API.
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { appStatePath } from '@ultimat3/core';

/**
 * Relative to the app root (`defaultSassCacheDir`), never the process's cwd. `.x/` is gitignored, and in
 * a container it is the STATE directory a topology mounts a tmpfs over, so an image's own entries
 * live elsewhere: the image build points this cache at its prebuilt store through
 * `setSassCacheDir`, and the container's boot points it back at the same place.
 */
export const SASS_CACHE_DIR = join('.x', 'cache', 'sass');

/** Bumped when the entry shape changes, so an old entry is a miss and never a misread. */
const ENTRY_VERSION = 3;

/** `undefined`: the default dir under the app root. `null`: off. A string: that directory. */
let configured: string | null | undefined;

/** Test/host seam. `null` turns the cache off; `undefined` restores the default. */
export function setSassCacheDir(dir: string | null | undefined): void {
  configured = dir;
}

/**
 * The default for a process started in `cwd`: `.x/cache/sass` under the APP ROOT above it (#738).
 * It was `cwd` itself, so a `bun test` started in a source folder wrote a `.x/cache` beside the
 * code. Outside any app (a package's own suite), the folder itself.
 */
export const defaultSassCacheDir = (cwd: string): string => appStatePath(cwd, 'cache', 'sass');

const cacheDir = (): string | null =>
  configured === undefined ? defaultSassCacheDir(process.cwd()) : configured;

const sha256 = (input: string | Uint8Array): string =>
  new Bun.CryptoHasher('sha256').update(input).digest('hex');

/**
 * What one compilation produced, and every file it read to produce it — as PATHS, `undefined` for
 * a load that was not a file. The caller converts Sass's URLs: `node:url` stays in `css-modules.ts`,
 * the one file the browser-barrel test names as the build-time half.
 */
export interface SassOutput {
  readonly css: string;
  readonly loaded: readonly (string | undefined)[];
  /**
   * Every `asset('assets/…')` the compilation called, `[path, url]`. The URL is content-hashed, so
   * an entry is only valid while each path still resolves to the URL baked into its css — an
   * edited font under an unchanged sheet would otherwise be served at its old hash.
   */
  readonly assets?: readonly (readonly [string, string])[];
  /** Every load an importer answered, so a hit can ask again (`Resolution`). */
  readonly resolved?: readonly Resolution[];
}

/**
 * `[specifier, directory asked from, file answered]`, `null` for one left to Sass. The file's bytes
 * are not enough: an isolated install links `@ultimat3/ui` to `.bun/@ultimat3+ui@<version>/` and
 * keeps the version before it, so after an upgrade every file the old compile read is still there,
 * unchanged, and the old CSS was served until `.x/cache` was deleted by hand.
 */
export type Resolution = readonly [specifier: string, from: string, path: string | null];

/** Where a load resolves NOW: the importer's own rule, never a copy of it. */
export type Resolve = (specifier: string, from: string) => string | null;

interface Entry {
  readonly v: number;
  readonly css: string;
  /** `[absolute path, sha256 of its bytes]` for every file the compilation read. */
  readonly loaded: readonly (readonly [string, string])[];
  readonly assets: readonly (readonly [string, string])[];
  readonly resolved: readonly Resolution[];
}

/**
 * Every module `@use`s the same token files, so one run hashes each of them once rather than once
 * per module. Keyed by size and mtime as well as path: under `x dev` a token file is edited while
 * the process lives, and a path-only memo would validate every entry against the old bytes.
 */
const digests = new Map<string, string>();

const digestOf = (path: string): string | undefined => {
  try {
    const stat = statSync(path);
    const memo = `${path}\0${String(stat.size)}\0${String(stat.mtimeMs)}`;
    const known = digests.get(memo);
    if (known !== undefined) return known;
    const digest = sha256(readFileSync(path));
    digests.set(memo, digest);
    return digest;
  } catch {
    return undefined;
  }
};

const isEntry = (value: unknown): value is Entry => {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    entry['v'] === ENTRY_VERSION &&
    typeof entry['css'] === 'string' &&
    Array.isArray(entry['loaded']) &&
    entry['loaded'].every(
      (pair: unknown) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === 'string' &&
        typeof pair[1] === 'string',
    ) &&
    Array.isArray(entry['assets']) &&
    entry['assets'].every(
      (pair: unknown) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === 'string' &&
        typeof pair[1] === 'string',
    ) &&
    Array.isArray(entry['resolved']) &&
    entry['resolved'].every(
      (load: unknown) =>
        Array.isArray(load) &&
        load.length === 3 &&
        typeof load[0] === 'string' &&
        typeof load[1] === 'string' &&
        (load[2] === null || typeof load[2] === 'string'),
    )
  );
};

/** Answers whether every `[path, url]` an entry baked in still resolves to that url. */
export type AssetCheck = (assets: readonly (readonly [string, string])[]) => boolean;

/**
 * A hit only when every load resolves to the file it did, and every file the stored compilation
 * read is byte-identical today. Resolution first: the bytes of a file nobody loads any more agree.
 */
const readHit = (
  file: string,
  assetsValid: AssetCheck,
  resolve: Resolve,
): SassOutput | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  if (!isEntry(parsed)) return undefined;
  if (!parsed.resolved.every(([url, from, path]) => resolve(url, from) === path)) return undefined;
  if (!parsed.loaded.every(([path, digest]) => digestOf(path) === digest)) return undefined;
  if (parsed.assets.length > 0 && !assetsValid(parsed.assets)) return undefined;
  return { css: parsed.css, loaded: parsed.loaded.map(([path]) => path), assets: parsed.assets };
};

/**
 * Best effort: a read-only filesystem (a production container) or a race with another worker
 * costs the next run a compile, never this one its result. Written beside and renamed, so a
 * concurrent reader sees a whole entry or none.
 */
const store = (dir: string, file: string, output: SassOutput): void => {
  // A compilation that read something other than a file cannot be validated by re-reading it.
  const loaded: (readonly [string, string | undefined])[] = [];
  for (const path of output.loaded) {
    if (path === undefined) return;
    loaded.push([path, digestOf(path)]);
  }
  if (loaded.some(([, digest]) => digest === undefined)) return;
  const entry = {
    v: ENTRY_VERSION,
    css: output.css,
    loaded,
    assets: output.assets ?? [],
    resolved: output.resolved ?? [],
  };
  try {
    mkdirSync(dir, { recursive: true });
    const temporary = `${file}.${process.pid}.${Bun.nanoseconds()}.tmp`;
    writeFileSync(temporary, JSON.stringify(entry));
    renameSync(temporary, file);
  } catch {
    // Nothing to report: the css this call returns is already correct.
  }
};

/**
 * What `compile` would return for `key` — the css and every file it read — from disk when a
 * previous compilation of the same key read the same bytes. `key` must name everything that is not
 * a loaded file: the compiler version, the options, the file's path and its source. The loaded
 * list is returned on a hit too: `x dev` reloads a sheet when a partial it `@use`s changes, and a
 * hit that forgot its partials would make that the one sheet that never reloads.
 */
export function cachedSassCompile(
  key: string,
  compile: () => SassOutput,
  assetsValid: AssetCheck = () => false,
  resolve: Resolve = () => null,
): SassOutput {
  const dir = cacheDir();
  if (dir === null) return counted(compile);
  const file = join(dir, `${sha256(key)}.json`);
  const hit = readHit(file, assetsValid, resolve);
  if (hit !== undefined) return hit;
  const output = counted(compile);
  store(dir, file, output);
  return output;
}

let compilations = 0;

const counted = (compile: () => SassOutput): SassOutput => {
  compilations += 1;
  return compile();
};

/**
 * How many times this process ran Sass rather than reading a stored result. A container booted
 * from a prebuilt image answers 0; anything else is a boot that compiled what the image build
 * should have, and the number is what its log line reports.
 */
export const sassCompilations = (): number => compilations;

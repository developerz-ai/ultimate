// One island build's outputs, turned into the chunk table: which output is which island's entry,
// the shared chunks each entry loads, the files on disk each was built from, and which form of an
// island a route resolves to. Split from `island-bundle.ts`, which runs the build; this only reads
// what the bundler emitted.

// why: Bun ships no path API; `posix` for Bun's output paths, `basename` for a module id, `join`
// for the export directory.
import { basename, join, posix } from 'node:path';
import { islandModuleId } from '@ultimat3/render';
import type { IslandResolve } from './document-options';
import { IslandBuildFailedError } from './errors';
import type { IslandBundle, IslandChunk, SharedChunk } from './island-bundle';
import { entryMissing } from './island-entry-missing';
import { islandFileOf } from './island-file';
import { sourcesContentOf, stableChunk, stripDebugId } from './island-identity';
import type { BuiltOutput, LinkedFile } from './island-link';
import { sharedChunkName } from './island-link';
import { REALTIME_ISLAND_ENTRY } from './island-realtime';
import type { IslandRealtime } from './island-realtime-state';
import type { SourcePaths } from './island-sources';
import { sourcesOnDisk } from './island-sources';

/**
 * Where a chunk is served from, in `x dev`, in the container and in a static export — one base
 * path, because the URL is minted by one resolver and baked into the document. Sits beside
 * `ICON_BASE_PATH` and `MEDIA_BASE_PATH`, deliberately outside the dev-only `/_x` namespace.
 */
export const ISLAND_BASE_PATH = '/islands';

/**
 * Bun's `./a/b.island.js` → `a/b.island.js`. A realtime wrapper's output is named after its
 * VIRTUAL entry, which Bun places relative to the cwd behind `_.._/` segments — so everything up to
 * and including the prefix goes, leaving the island's own spelling.
 */
const outputKey = (path: string): string => {
  const bare = path.startsWith('./') ? path.slice(2) : path;
  const at = bare.indexOf(REALTIME_ISLAND_ENTRY);
  return at === -1 ? bare : bare.slice(at + REALTIME_ISLAND_ENTRY.length);
};

const withoutExtension = (file: string): string =>
  file.slice(0, file.length - posix.extname(file).length);

/** Every code output paired with its source map's inputs and, for an entry, its island. */
export async function builtOutputs(
  root: string,
  files: readonly string[],
  artifacts: readonly Bun.BuildArtifact[],
  sourcePaths: Map<string, SourcePaths>,
  keepMaps = false,
): Promise<readonly BuiltOutput[]> {
  const byStem = new Map(files.map((file) => [withoutExtension(file), file]));
  const maps = new Map<string, string>();
  for (const artifact of artifacts) {
    if (artifact.kind === 'sourcemap') maps.set(artifact.path, await artifact.text());
  }
  const outputs: BuiltOutput[] = [];
  for (const artifact of artifacts) {
    if (artifact.kind !== 'entry-point' && artifact.kind !== 'chunk') continue;
    const key = outputKey(artifact.path);
    const file = artifact.kind === 'entry-point' ? byStem.get(withoutExtension(key)) : undefined;
    const map = maps.get(`${artifact.path}.map`);
    const parsed: unknown = map === undefined ? undefined : JSON.parse(map);
    const sources = parsed === undefined ? undefined : sourcesContentOf(parsed, true);
    sourcePaths.set(key, await sourcesOnDisk(root, parsed));
    if (sources === undefined || (artifact.kind === 'entry-point' && file === undefined)) {
      throw new IslandBuildFailedError({
        file: file ?? key,
        logs: `the bundler emitted ${key} with no source map or no island behind it, so the files it was built from are unknown`,
      });
    }
    outputs.push({
      path: key,
      ...(file === undefined ? {} : { file }),
      code: stripDebugId(await artifact.text()),
      // A coverage build's only: `mountIsland` records it, and nothing ships or serves it.
      ...(keepMaps && map !== undefined ? { map } : {}),
    });
  }
  return outputs;
}

/**
 * The entry's own file, added to sources the map resolved into the root. A pure re-export island
 * (`export { mountMenu as mount } from '../shared/menu'`) emits no code of its own, so its source
 * map names only what it re-exports: the store then recorded nothing that changes when the entry
 * is edited, and `writeIslandStore` refused it as a map whose paths left the root. A map that
 * resolved NOTHING into the root stays empty — that is the cwd failure, and it is still refused.
 */
function withOwnFile(file: string, sources: SourcePaths): SourcePaths {
  return sources.length === 0 || sources.includes(file) ? sources : [...sources, file].sort();
}

/** The linked outputs, as the chunk table: the entries in `files` order, their chunks attached. */
export function entryChunks(
  files: readonly string[],
  linked: readonly LinkedFile[],
  sources: ReadonlyMap<string, SourcePaths>,
): readonly IslandChunk[] {
  const shared = new Map(
    linked
      .filter((one) => one.file === undefined)
      .map((one) => [sharedChunkName(one.identity), one]),
  );
  const closure = (
    entry: LinkedFile,
    next: (file: LinkedFile) => readonly string[],
  ): readonly string[] => {
    const seen = new Set<string>();
    const walk = (names: readonly string[]): void => {
      for (const name of names) {
        if (seen.has(name)) continue;
        seen.add(name);
        const file = shared.get(name);
        if (file !== undefined) walk(next(file));
      }
    };
    walk(next(entry));
    return [...seen].sort().map((name) => `${ISLAND_BASE_PATH}/${name}`);
  };
  /** What a file imports as it loads: all of its imports but the ones it only `import()`s. */
  const atLoad = (file: LinkedFile): readonly string[] =>
    file.imports.filter((name) => !file.lazy.includes(name));
  const chunks: IslandChunk[] = [];
  for (const file of files) {
    const entry = linked.find((one) => one.file === file);
    if (entry === undefined) {
      throw new IslandBuildFailedError({ file, logs: 'the bundler emitted no entry point for it' });
    }
    const moduleId = islandModuleId(basename(file));
    const imports = closure(entry, (one) => one.imports);
    const eager = new Set(closure(entry, atLoad));
    const lazy = imports.filter((url) => !eager.has(url));
    chunks.push({
      file,
      moduleId,
      url: `${ISLAND_BASE_PATH}/${moduleId}-${entry.identity}.js`,
      // The identity IS `contentHash(entry.code)` (`island-link.ts`), so the URL names these bytes.
      ...stableChunk(file, entry.identity, entry.code),
      imports,
      ...(lazy.length === 0 ? {} : { lazy }),
      sources: withOwnFile(file, sources.get(entry.path) ?? []),
      ...(entry.map === undefined ? {} : { map: entry.map }),
    });
  }
  return chunks;
}

/** Every shared chunk the entries load, pinned the same way, with the islands that load it. */
export function sharedChunks(
  chunks: readonly IslandChunk[],
  linked: readonly LinkedFile[],
  sources: ReadonlyMap<string, SourcePaths>,
): readonly SharedChunk[] {
  const out: SharedChunk[] = [];
  for (const one of linked) {
    if (one.file !== undefined) continue;
    const url = `${ISLAND_BASE_PATH}/${sharedChunkName(one.identity)}`;
    out.push({
      url,
      ...stableChunk(url, one.identity, one.code),
      importers: chunks
        .filter((chunk) => chunk.imports.includes(url))
        .map((chunk) => chunk.file)
        .sort(),
      sources: sources.get(one.path) ?? [],
      ...(one.map === undefined ? {} : { map: one.map }),
    });
  }
  return out.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
}

/**
 * Whether a build inlined a module its island only `import()`s. By the metafile, which resolves the
 * target: a specifier left external (the page runtime) or computed at run time names no input.
 */
export const inlinesDeferred = (metafile: Bun.BuildMetafile): boolean =>
  Object.values(metafile.inputs).some((input) =>
    input.imports.some(
      (one) => one.kind === 'dynamic-import' && metafile.inputs[one.path] !== undefined,
    ),
  );

/** An installed Solid module among a build's inputs, under either linker and either separator. */
const SOLID_INPUT = /(?:^|[\\/])node_modules[\\/](?:solid-js|@solidjs[\\/]web)[\\/]/;

/** Whether a build read Solid itself, rather than leaving it to a vendor or never asking for it. */
export const readsSolid = (inputs: readonly string[]): boolean =>
  inputs.some((path) => SOLID_INPUT.test(path));

/**
 * The hooks that read the page's outbox. Each names itself at run time, in the error of an island
 * without a runtime, so the name is in the code wherever the hook is, minified or not.
 */
export const OUTBOX_HOOKS: readonly string[] = ['useMutation', 'useOutbox', 'useRefusedWrites'];

const NAMED_HOOK = new RegExp(`(["'\`])(?:${OUTBOX_HOOKS.join('|')})\\1`);
/** The outbox itself, built by an island of its own (`pageOutbox()`): its channel between tabs. */
const OWN_OUTBOX = 'ultimate:outbox';
/** An `import()` of what this build did not make: anything but the relative path of one of its files. */
const UNSEEN = /\bimport\((?!\s*["'`]\.{1,2}\/[^"'`$]*["'`]\s*\))/;

/**
 * Whether any island can queue a write, or shows one that is queued: which page boot the app's
 * documents name (`route-islands.ts`). Read off the code a browser gets, a build's and a prebuilt
 * store's alike, so a hook a package calls for an island counts, and so does one called through a
 * variable: the bundler then takes all of them in. Not knowing is a yes: code loaded from elsewhere,
 * and a name that only stands in the app's own text. (What the build cannot even see is the page's
 * to answer: `@ultimat3/realtime`'s `boot-reader.ts`.)
 */
const queuesWrites = (chunks: readonly { readonly code: string }[]): boolean =>
  chunks.some(
    ({ code }) => NAMED_HOOK.test(code) || code.includes(OWN_OUTBOX) || UNSEEN.test(code),
  );

/**
 * The table every reader is handed. An island may have several forms (`IslandChunk.routes`): the
 * one for the asking route file when there is one, else the self-contained form, which is always
 * there and always right.
 */
export function islandBundle(
  chunks: readonly IslandChunk[],
  shared: readonly SharedChunk[] = [],
): IslandBundle {
  const byFile = new Map<string, IslandChunk>();
  const byRoute = new Map<string, IslandChunk>();
  for (const chunk of chunks) {
    if (chunk.routes === undefined) byFile.set(chunk.file, chunk);
    else for (const route of chunk.routes) byRoute.set(`${route}\n${chunk.file}`, chunk);
  }
  const byUrl = new Map(chunks.map((chunk) => [chunk.url, chunk]));
  const sharedByUrl = new Map(shared.map((chunk) => [chunk.url, chunk]));
  const realtime = new Map<string, IslandRealtime>();
  for (const chunk of chunks)
    if (chunk.realtime !== undefined) realtime.set(chunk.file, chunk.realtime);
  return {
    chunks,
    shared,
    realtime,
    queuesWrites: realtime.size > 0 && queuesWrites([...chunks, ...shared]),
    resolverFor(routeFile: string): IslandResolve {
      const resolve = (src: string): string => {
        const target = islandFileOf(routeFile, src);
        const chunk = byRoute.get(`${routeFile}\n${target}`) ?? byFile.get(target);
        if (chunk === undefined) throw entryMissing(routeFile, src, target, [...byFile.values()]);
        return chunk.url;
      };
      // What the document preloads for each island it rendered (`route-islands-preload.ts`): never
      // a chunk the island only `import()`s, which most visits may not ask for.
      const importsOf = (url: string): readonly string[] => {
        const chunk = byUrl.get(url);
        return (chunk?.imports ?? []).filter((one) => chunk?.lazy?.includes(one) !== true);
      };
      return Object.assign(resolve, { importsOf });
    },
    chunkAt: (url: string): IslandChunk | undefined => byUrl.get(url),
    assetAt: (url: string): IslandChunk | SharedChunk | undefined =>
      byUrl.get(url) ?? sharedByUrl.get(url),
  };
}

/** Write every chunk under the static export, at the same URL the documents already carry. */
export async function writeIslands(bundle: IslandBundle, out: string): Promise<void> {
  for (const chunk of [...bundle.chunks, ...bundle.shared]) {
    await Bun.write(join(out, chunk.url.slice(1)), chunk.code);
  }
}

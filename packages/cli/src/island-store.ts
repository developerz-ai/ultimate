// The island chunks a container serves, built ONCE inside the image build by
// `x build --target prebuilt` and read back at boot. Without it every web pod's boot ran
// `Bun.build` — Babel, the JSX transform, a minifier — for every island, on every start, and a
// chunk whose URL is a hash of its sources was rebuilt from sources that could not have changed.
//
// Load-and-VERIFY, never load-and-trust: a store written by another framework or Bun version, one
// that names a different set of islands than the app has, or a chunk whose bytes do not hash to
// what the index recorded is refused, and the boot builds instead — and says so.

import { join } from 'node:path'; // why: Bun ships no path-join primitive.
import { frameworkVersion } from '@ultimat3/core';
import { contentHash, loadStylesheet } from '@ultimat3/render/server';
import { IslandBuildFailedError } from './errors';
import type { IslandBundle, IslandChunk, SharedChunk } from './island-bundle';
import { buildIslands, discoverIslands, islandBundle } from './island-bundle';
import type { IslandRealtime } from './island-realtime-state';
import type { SourceDigester, SourceStamp } from './island-sources';
import { changedSource, isRecordableSource, sourceDigester, stampSources } from './island-sources';
import { islandStylesheets } from './island-styles';
import { posixRelative } from './posix-path';
import { PREBUILT_ISLANDS_DIR } from './serve-prebuilt-paths';

/** App-root-relative, inside the image's prebuilt store (`serve-prebuilt-paths.ts` says why there). */
export const ISLAND_STORE_DIR = PREBUILT_ISLANDS_DIR;
const INDEX = 'index.json';

interface StoredChunk {
  readonly file: string;
  readonly moduleId: string;
  readonly url: string;
  readonly identity: string;
  /** The shared chunk URLs the entry loads, transitively (`IslandChunk.imports`). */
  readonly imports: readonly string[];
  /** The ones it only `import()`s (`IslandChunk.lazy`); absent when it defers none. */
  readonly lazy?: readonly string[];
  /** The route files a shared form is for (`IslandChunk.routes`); absent on the self-contained one. */
  readonly routes?: readonly string[];
  /** The files it was built from, hashed at write — rehashed at read (`island-sources.ts`). */
  readonly sources: readonly SourceStamp[];
}

/** A shared chunk: no island of its own, verified by the same hash. */
interface StoredShared {
  readonly url: string;
  readonly identity: string;
  readonly importers: readonly string[];
  readonly sources: readonly SourceStamp[];
}

interface StoreIndex {
  readonly framework: string;
  readonly bun: string;
  readonly chunks: readonly StoredChunk[];
  /** Absent in a store written before islands were split: read as none. */
  readonly shared: readonly StoredShared[];
  /**
   * The stylesheets the island build registered, app-relative and sorted. Registered again at boot
   * from the app's own sources, so a container serving these chunks joins the SAME surface
   * stylesheet a build would — without them an island-only sheet was missing from every pod that
   * read the store, and present on any that rebuilt.
   */
  readonly stylesheets: readonly string[];
  /**
   * Each realtime island's kind, by file — `IslandChunk.realtime` as the build answered it, which
   * the document renderer reads per request and a pod that builds nothing never computed. One
   * object for the index rather than a field per chunk, so its ABSENCE is readable: `undefined`
   * only for an index that did not record it, which is stale.
   */
  readonly realtime: ReadonlyMap<string, IslandRealtime> | undefined;
}

const chunkFile = (url: string): string => url.slice(url.lastIndexOf('/') + 1);

/**
 * Refuses a bundle in which an island's own file is a source of nothing it loads. Its file is
 * always one — in its entry chunk, or in a shared chunk when another island imports it — so its
 * absence means the map's paths stopped resolving into the root (`sourcesOnDisk`), and the store
 * would record nothing to rehash: a boot would serve that chunk after any edit, the K8 bug again.
 */
function refuseUntracked(bundle: IslandBundle): void {
  const shared = new Map(bundle.shared.map((one) => [one.url, one.sources ?? []]));
  for (const chunk of bundle.chunks) {
    const loaded = [chunk.sources ?? [], ...chunk.imports.map((url) => shared.get(url) ?? [])];
    if (loaded.some((sources) => sources.includes(chunk.file))) continue;
    throw new IslandBuildFailedError({
      file: chunk.file,
      logs: `neither its chunk nor a shared chunk it loads records ${chunk.file} as a source — the source map's paths, resolved against the build's cwd ${process.cwd()}, no longer land in the app root, so a prebuilt store would serve this chunk after the file is edited`,
    });
  }
}

/** Writes every chunk and the index that verifies them. Answers the files written, app-relative. */
export async function writeIslandStore(
  root: string,
  bundle: IslandBundle,
): Promise<readonly string[]> {
  refuseUntracked(bundle);
  const dir = join(root, ISLAND_STORE_DIR);
  const digestOf = sourceDigester(root);
  const chunks: StoredChunk[] = [];
  const written: string[] = [];
  for (const chunk of bundle.chunks) {
    await Bun.write(join(dir, chunkFile(chunk.url)), chunk.code);
    written.push(`${ISLAND_STORE_DIR}/${chunkFile(chunk.url)}`);
    chunks.push({
      file: chunk.file,
      moduleId: chunk.moduleId,
      url: chunk.url,
      identity: contentHash(chunk.code),
      imports: chunk.imports,
      ...(chunk.lazy === undefined ? {} : { lazy: chunk.lazy }),
      ...(chunk.routes === undefined ? {} : { routes: chunk.routes }),
      sources: await stampSources(chunk.sources ?? [], digestOf),
    });
  }
  const shared: StoredShared[] = [];
  for (const chunk of bundle.shared) {
    await Bun.write(join(dir, chunkFile(chunk.url)), chunk.code);
    written.push(`${ISLAND_STORE_DIR}/${chunkFile(chunk.url)}`);
    shared.push({
      url: chunk.url,
      identity: contentHash(chunk.code),
      importers: chunk.importers,
      sources: await stampSources(chunk.sources ?? [], digestOf),
    });
  }
  const stylesheets = islandStylesheets()
    .map((path) => posixRelative(root, path))
    .filter((path) => !path.startsWith('..'))
    .sort();
  const index: StoreIndex = {
    framework: frameworkVersion(),
    bun: Bun.version,
    chunks,
    shared,
    stylesheets,
    realtime: bundle.realtime,
  };
  // The bundle's own answer as a JSON object, sorted so the index is reproducible.
  const realtime = Object.fromEntries([...bundle.realtime].sort(([a], [b]) => (a < b ? -1 : 1)));
  await Bun.write(join(dir, INDEX), `${JSON.stringify({ ...index, realtime }, null, 2)}\n`);
  return [...written, `${ISLAND_STORE_DIR}/${INDEX}`];
}

const isString = (value: unknown): value is string => typeof value === 'string';

const stringsOf = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter(isString) : [];

/** `undefined` unless every value is a kind this build knows: anything else is not an answer. */
function kindsOf(value: unknown): ReadonlyMap<string, IslandRealtime> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  // A Map, never the parsed object indexed by file: the file names are the index's own DATA, and
  // an object answers `constructor` or `__proto__` with something that is not a kind.
  const kinds = new Map<string, IslandRealtime>();
  for (const [file, kind] of Object.entries(value)) {
    if (kind !== 'restores' && kind !== 'follows') return undefined;
    kinds.set(file, kind);
  }
  return kinds;
}

/**
 * `undefined` when the field is absent or any entry is malformed or names a path outside the app:
 * a store that cannot say what it was built from cannot be checked, which is stale — never
 * "nothing to check".
 */
function stampsOf(value: unknown): readonly SourceStamp[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const stamps: SourceStamp[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const { path, digest } = entry as Record<string, unknown>;
    // A path the writer could not have recorded is refused before anything reads it.
    if (!isString(path) || !isString(digest) || !isRecordableSource(path)) return undefined;
    stamps.push({ path, digest });
  }
  return stamps;
}

/**
 * The index, narrowed field by field — a file on disk is input, never a trusted shape. `unchecked`
 * names an output that records no sources: a store written before they were recorded.
 */
function parseIndex(value: unknown): StoreIndex | { readonly unchecked: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const chunks = record['chunks'];
  if (!isString(record['framework']) || !isString(record['bun']) || !Array.isArray(chunks)) {
    return undefined;
  }
  const parsed: StoredChunk[] = [];
  for (const entry of chunks) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const chunk = entry as Record<string, unknown>;
    const { file, moduleId, url, identity, imports } = chunk;
    if (!isString(file) || !isString(moduleId) || !isString(url) || !isString(identity))
      return undefined;
    const sources = stampsOf(chunk['sources']);
    if (sources === undefined) return { unchecked: url };
    const routes = chunk['routes'] === undefined ? {} : { routes: stringsOf(chunk['routes']) };
    const lazy = chunk['lazy'] === undefined ? {} : { lazy: stringsOf(chunk['lazy']) };
    parsed.push({
      file,
      moduleId,
      url,
      identity,
      imports: stringsOf(imports),
      ...lazy,
      ...routes,
      sources,
    });
  }
  const shared: StoredShared[] = [];
  for (const entry of Array.isArray(record['shared']) ? record['shared'] : []) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const { url, identity, importers, sources: listed } = entry as Record<string, unknown>;
    if (!isString(url) || !isString(identity)) return undefined;
    const sources = stampsOf(listed);
    if (sources === undefined) return { unchecked: url };
    shared.push({ url, identity, importers: stringsOf(importers), sources });
  }
  const sheets = record['stylesheets'];
  // Absent in a 22.3.2 store: read as none, and the boot builds when it matters (see below).
  const stylesheets = Array.isArray(sheets) ? sheets.filter(isString) : [];
  return {
    framework: record['framework'],
    bun: record['bun'],
    chunks: parsed,
    shared,
    stylesheets,
    realtime: kindsOf(record['realtime']),
  };
}

/** The first output with a recorded source that is gone or no longer hashes the same. */
async function firstEdited(
  outputs: readonly { readonly url: string; readonly sources: readonly SourceStamp[] }[],
  digestOf: SourceDigester,
): Promise<{ readonly url: string; readonly path: string } | undefined> {
  for (const output of outputs) {
    const path = await changedSource(output.sources, digestOf);
    if (path !== undefined) return { url: output.url, path };
  }
  return undefined;
}

/** A verified store, or the one sentence saying why it cannot be served. */
export type StoreRead =
  | { readonly bundle: IslandBundle; readonly stale?: undefined }
  | { readonly bundle?: undefined; readonly stale: string };

export async function readIslandStore(root: string): Promise<StoreRead> {
  const dir = join(root, ISLAND_STORE_DIR);
  const file = Bun.file(join(dir, INDEX));
  if (!(await file.exists())) return { stale: `no ${ISLAND_STORE_DIR}/${INDEX}` };
  const index = parseIndex(await file.json().catch(() => undefined));
  if (index === undefined) return { stale: `${ISLAND_STORE_DIR}/${INDEX} does not parse` };
  if ('unchecked' in index) {
    return {
      stale: `${index.unchecked} records no checkable sources, so an edit since it was built would be unseen`,
    };
  }
  if (index.framework !== frameworkVersion() || index.bun !== Bun.version) {
    return {
      stale: `built by framework ${index.framework} on Bun ${index.bun}, serving ${frameworkVersion()} on Bun ${Bun.version}`,
    };
  }
  if (index.realtime === undefined) {
    return {
      stale: `${ISLAND_STORE_DIR}/${INDEX} does not say which islands are realtime, so no page would carry the boot they need`,
    };
  }
  // The self-contained forms only: every island has exactly one, whatever routes share others.
  const stored = index.chunks
    .filter((chunk) => chunk.routes === undefined)
    .map((chunk) => chunk.file)
    .sort();
  const present = [...(await discoverIslands(root))];
  if (stored.join('\n') !== present.join('\n')) {
    return { stale: 'the stored islands are not the islands this app has' };
  }
  // Every recorded source first: a chunk whose bytes verify was still built from whatever the files
  // said THEN. Only the recorded paths are read, each once, so a boot pays for the app's own island
  // sources and nothing else.
  const digestOf = sourceDigester(root);
  const edited = await firstEdited([...index.chunks, ...index.shared], digestOf);
  if (edited !== undefined) {
    return {
      stale: `${edited.path}, a source of ${edited.url}, changed since the store was built`,
    };
  }
  const verified = async (entry: { readonly url: string; readonly identity: string }) => {
    const bytes = Bun.file(join(dir, chunkFile(entry.url)));
    const code = (await bytes.exists()) ? await bytes.text() : undefined;
    return code === undefined || contentHash(code) !== entry.identity ? undefined : code;
  };
  const kinds = index.realtime;
  const chunks: IslandChunk[] = [];
  for (const entry of index.chunks) {
    const code = await verified(entry);
    if (code === undefined) {
      return { stale: `${entry.url} is missing or does not match its recorded hash` };
    }
    const kind = kinds.get(entry.file);
    chunks.push({
      file: entry.file,
      moduleId: entry.moduleId,
      url: entry.url,
      code,
      bytes: new TextEncoder().encode(code).byteLength,
      imports: entry.imports,
      ...(entry.lazy === undefined ? {} : { lazy: entry.lazy }),
      ...(entry.routes === undefined ? {} : { routes: entry.routes }),
      ...(kind === undefined ? {} : { realtime: kind }),
    });
  }
  const shared: SharedChunk[] = [];
  for (const entry of index.shared) {
    const code = await verified(entry);
    if (code === undefined) {
      return { stale: `${entry.url} is missing or does not match its recorded hash` };
    }
    shared.push({
      url: entry.url,
      code,
      bytes: new TextEncoder().encode(code).byteLength,
      importers: entry.importers,
    });
  }
  // An entry importing a chunk the store does not hold would boot to a 404 in every pod.
  const held = new Set(shared.map((chunk) => chunk.url));
  const orphan = chunks.flatMap((chunk) => chunk.imports).find((url) => !held.has(url));
  if (orphan !== undefined) return { stale: `${orphan}, a shared chunk, is not in the store` };
  // In sorted order, as `island` sheets: `stylesFor` orders those by path, so this is the same
  // surface stylesheet the build that wrote the store joined.
  for (const sheet of index.stylesheets) {
    const source = Bun.file(join(root, sheet));
    if (!(await source.exists())) return { stale: `${sheet}, an island stylesheet, is missing` };
    loadStylesheet(join(root, sheet), await source.text(), 'island');
  }
  return { bundle: islandBundle(chunks, shared) };
}

/** The container's islands, and — when this boot had to build them — why and how many. */
export interface LoadedIslands {
  readonly bundle: IslandBundle;
  readonly built?: { readonly chunks: number; readonly reason: string };
}

/**
 * The container's islands: the verified store, or a build when there is none to trust. A build is
 * correct and only slower, so a stale store is never a refusal — the caller is handed the reason,
 * and `serve-boot.ts` logs it once with everything else the boot built (`X_IMAGE_NOT_PREBUILT`).
 */
export async function loadOrBuildIslands(root: string): Promise<LoadedIslands> {
  const read = await readIslandStore(root);
  if (read.bundle !== undefined) return { bundle: read.bundle };
  const bundle = await buildIslands(root);
  return {
    bundle,
    built: { chunks: bundle.chunks.length + bundle.shared.length, reason: read.stale },
  };
}

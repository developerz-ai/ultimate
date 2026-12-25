// The island chunk table: every `*.island.tsx` compiled as a bundle entry point named by a hash
// of its final BYTES, plus the resolver from a page's `src` specifier to its URL.
//
// The hash is `island-link.ts`'s (why not its sources: `island-identity.ts`), and the URL is the
// one `data-x-entry` carries. The page's graph never reaches an island, so a `site/` document stays
// at 0kb whatever the island imports — axiom 6 made mechanical.
//
// Islands every route renders together are ONE split build, sharing what they import as chunks;
// every other island is built alone (`island-groups.ts` has the rule and the measurement). A route
// rendering two Solid builds loads forms of them sharing one download (`island-route-share.ts`).
// `islands: { sharedChunks: true }` makes every island one group: tree shaking across one split
// build keeps what ANY importer uses, so it trades single-island routes' bytes for cache reuse
// across routes (`config-islands.ts` in `@ultimat3/core` has the measurement).

// No page-client bootstrap is prepended (plan 101, decided 2026-09-22): the handle is one
// `globalThis` object created lazily by the first transport call or realtime hook. Measured before
// that decision on `examples/dummy`, a core-importing wrapper cost contact-sales 875 → 8,827 B.
// What IS prepended is the realtime install, and only where the island's graph reaches
// `@ultimat3/realtime` (`island-realtime.ts`); the page runtime it awaits is ONE more output,
// `page-runtime.<identity>.js` beside the entries (`island-runtime.ts`), never inlined into one (#505).

// why: Bun ships no path API; `join` is the filesystem side (`island-file.ts` does the specifiers).
import { join } from 'node:path';
import type { IslandsConfig } from '@ultimat3/core';
import { logger, renderThrowable } from '@ultimat3/core';
import { ISLAND_EXTENSION } from '@ultimat3/render';
import { loadAppConfig } from './app-config-load';
import type { IslandResolve } from './document-options';
import { IslandBuildFailedError } from './errors';
import { boundedMap } from './island-build-pool';
import type { BuildIslandsOptions } from './island-bundle-options';
import { environmentDigest, groupDigests, inputFiles, packageLinks } from './island-cache-inputs';
import { refuseDuplicatedModules } from './island-duplicate-refusal';
import type { ModuleIdentityIo } from './island-duplicates';
import { hostIo, memoizedIo } from './island-duplicates';
import { onlyMissing } from './island-entry-missing';
import type { GroupBuild, GroupOutput } from './island-group-cache';
import { groupKey, readGroup, sweepOnce, writeGroup } from './island-group-cache';
import { groupIslands, groupingKeys, islandReferences } from './island-groups';
import { islandBuildFailed } from './island-identity';
import { linkOutputs } from './island-link';
import { refuseUnboundImports } from './island-link-check';
import {
  builtOutputs,
  entryChunks,
  ISLAND_BASE_PATH,
  inlinesDeferred,
  islandBundle,
  readsSolid,
  sharedChunks,
} from './island-outputs';
import { frameworkDedupePlugins } from './island-package-dedupe';
import {
  islandRealtimePlugin,
  reachesRealtime,
  realtimeIslandEntry,
  realtimeKind,
} from './island-realtime';
import { appPersistsRecords, type IslandRealtime } from './island-realtime-state';
import type { Runtimes } from './island-runtime';
import { loadingRuntime, mergeBuilds, runtimeBuilder, runtimeShared } from './island-runtime';
import { nodeEnv, solidDedupePlugin } from './island-solid-dedupe';
import type { SourcePaths } from './island-sources';
import type { IslandStyles } from './island-styles';
import { islandStylesPlugin, stylesheetsOf } from './island-styles';
import type { VendorStage } from './island-vendor-link';
import { hasPathSegment } from './path-segments';
import { posixRelative } from './posix-path';
import { islandCompiler, solidJsxCoveragePlugin, solidJsxPlugin } from './solid-loader';

// `dev-rebuild.ts` names the options type here, where it lived before the split.
export type { BuildIslandsOptions } from './island-bundle-options';
export { ISLAND_BASE_PATH, islandBundle, writeIslands } from './island-outputs';

/**
 * `shared/` is in and `api/` is out: an island is markup, and an API route has no document to put
 * it in. The glob is the whole discovery rule — a file ships to the browser if and only if its
 * name says so, which is what makes "what ships JS?" answerable without opening a file.
 */
export const ISLAND_GLOB = `apps/*/{site,app,shared}/**/*${ISLAND_EXTENSION}`;

export interface IslandChunk {
  /** App-root-relative POSIX path of the client entry it was built from. */
  readonly file: string;
  /** `islandModuleId` of the filename — the id the document, the budget and a finding all name. */
  readonly moduleId: string;
  /**
   * Immutable URL named by `contentHash(code)`. What `data-x-entry` carries and what a route
   * serves — one name, one byte string, across every build that emits it (#1075).
   */
  readonly url: string;
  /** The built JavaScript. Held in memory so `x dev` and the container serve without a disk hop. */
  readonly code: string;
  readonly bytes: number;
  /**
   * Every shared chunk URL this island loads, transitively and sorted — what booting it costs
   * beyond `bytes`, what a precached page must carry with it. Empty for an island sharing nothing.
   */
  readonly imports: readonly string[];
  /** Those of `imports` reached only through its `import()`s: carried offline, never preloaded. */
  readonly lazy?: readonly string[];
  /** The files on disk it was built from (`island-sources.ts`). Absent on a chunk not built here. */
  readonly sources?: SourcePaths;
  /** The external source map — a coverage build's only (`BuildIslandsOptions.coverage`). */
  readonly map?: string;
  /**
   * Absent unless the island's graph reaches `@ultimat3/realtime`: then whether it has page state
   * to restore or only follows the socket (`island-realtime-state.ts`). On the chunk, so the
   * answer travels with the app it was asked of — through the store, to the document renderer.
   */
  readonly realtime?: IslandRealtime;
  /** The routes this form is for (`island-route-share.ts`); absent on every other route's. */
  readonly routes?: readonly string[];
}

/** A module two or more islands import, served once beside them. */
export interface SharedChunk {
  /** `/islands/chunk-<contentHash(code)>.js` — named by its bytes, so `immutable` holds. */
  readonly url: string;
  readonly code: string;
  readonly bytes: number;
  /** The islands (app-root-relative) that load it — for a finding that names what an author edits. */
  readonly importers: readonly string[];
  readonly sources?: SourcePaths;
  readonly map?: string;
}

export interface IslandBundle {
  readonly chunks: readonly IslandChunk[];
  /** The shared chunks the entries import — never a `data-x-entry`, always beside one. */
  readonly shared: readonly SharedChunk[];
  /**
   * The `resolve` a collector is built with, bound to the route file a specifier is relative to. An
   * unbuildable one fails the render: no `data-x-entry` a browser cannot import is ever emitted.
   */
  resolverFor(routeFile: string): IslandResolve;
  /** Every realtime island of THIS app, by file: what a document's page boot and holds are read from. */
  readonly realtime: ReadonlyMap<string, IslandRealtime>;
  readonly queuesWrites: boolean; // `island-outputs.ts`: which of the two page boots that is
  /** The chunk a URL names — for serving it, and for naming the island a budget finding blames. */
  chunkAt(url: string): IslandChunk | undefined;
  /** An entry OR a shared chunk at `url` — what the `/islands/*` route serves. */
  assetAt(url: string): IslandChunk | SharedChunk | undefined;
}

/** App-root-relative POSIX paths of every client entry, sorted, so a build is reproducible. */
export async function discoverIslands(root: string): Promise<readonly string[]> {
  const files: string[] = [];
  for await (const absolute of new Bun.Glob(ISLAND_GLOB).scan({ cwd: root, absolute: true })) {
    // Root-relative, as `isScannedModule` tests it: an app under `<anything>/node_modules/<app>`
    // holds the segment in every absolute path, and found no island at all.
    const file = posixRelative(root, absolute);
    if (!hasPathSegment(file, 'node_modules')) files.push(file);
  }
  return files.sort();
}

/**
 * One `Bun.build` over `files`. With `splitting`, a module two of them import becomes one shared
 * chunk, fetched once by a page that renders both — a page rendering two islands that shared an
 * upload helper downloaded it twice without (one adopter, 2026-09-29: 55.5 kB for ~34 kB of
 * code). Without, `files` is one island and its chunk is self-contained. Either way a route's cost
 * is the graph walk `measureDocumentJs` does off the emitted files.
 */
async function buildAll(
  root: string,
  files: readonly string[],
  splitting: boolean,
  context: BuildContext,
  persists: boolean | undefined,
): Promise<GroupOutput> {
  if (files.length === 0)
    return { chunks: [], shared: [], inputs: [], packages: [], stylesheets: [] };
  const { runtimes } = context;
  // Inside the refusal: the realtime probe PARSES the island's graph, and a file that will not
  // parse rejected with a raw `AggregateError: Failed to scan imports` — out of the web boot, with
  // no code, no file and no fix — before `Bun.build` ever ran to raise the one below.
  const realtime = await Promise.all(
    files.map((file) =>
      realtimeKind(root, file, persists).catch((error: unknown) => {
        throw islandBuildFailed(file, error);
      }),
    ),
  );
  // Only an island whose own graph reaches `@ultimat3/realtime` is wrapped (`island-realtime.ts`);
  // every other one is built from its own file, byte for byte what it was.
  const live = files.filter((_, index) => realtime[index] !== undefined);
  const follows = new Set(files.filter((_, index) => realtime[index] === 'follows'));
  const kinds = new Map(files.map((file, index) => [file, realtime[index]]));
  const runtime = live[0] === undefined ? undefined : await runtimes(live[0]);
  const entrypoints = files.map((file, index) =>
    realtime[index] !== undefined ? realtimeIslandEntry(file) : join(root, file),
  );
  let built: Awaited<ReturnType<typeof Bun.build>>;
  try {
    built = await Bun.build({
      entrypoints,
      root,
      target: 'browser',
      format: 'esm',
      splitting,
      // Bun refuses it without `splitting`. Left out at 0, so the default build is asked as before.
      ...(splitting && context.minChunkSize !== 0 ? { minChunkSize: context.minChunkSize } : {}),
      // `[dir]` keeps two islands sharing a filename apart and maps an output back to its island;
      // a chunk's Bun hash is only a placeholder — `island-link.ts` renames every one by its bytes.
      naming: { entry: '[dir]/[name].[ext]', chunk: 'chunk-[hash].[ext]' },
      // A coverage build keeps the lines its map names, and only them: identifiers and syntax are
      // minified as shipped, so the code a test mounts is the shipped code laid out on lines. A
      // development build is not minified at all: Solid's checks name the component they caught
      // (`in <LikeButton>`), and a minified name (`in <EE>`) sends its reader nowhere.
      minify: context.coverage
        ? { whitespace: false, syntax: true, identifiers: true }
        : !context.development,
      // A build with no `plugins` is a build with no JSX transform: `Bun.plugin` installs into the
      // RUNTIME's loader and `Bun.build` walks its own graph, so render's `.tsx` loader never sees
      // an island. The app's tsconfig says `jsx: "preserve"`, which makes the bundler fall back to
      // classic `React.createElement` — emitted into a browser chunk that imports no React, with
      // `success: true` and no log. Every island shipped that way through five majors.
      //
      // The second closes the same shape of failure — a wrong answer `Bun.build` reports as
      // `success: true`: without it, Bun's file loader resolves a `.module.scss` to its asset
      // PATH, so `styles['x']` is `undefined` and every element renders unclassed.
      //
      // The dedupe goes FIRST: it answers `solid-js` specifiers before either plugin loads a file,
      // so the `@solidjs/web` helpers the JSX transform writes into a symlinked package resolve
      // to the app's one copy. See `island-solid-dedupe.ts` for the measurement. `@ultimat3/*`
      // gets the same rule (`island-package-dedupe.ts`): a nested copy is a second module where no
      // symlink folds it, which is every `file:` install on Windows.
      plugins: [
        // Islands of one build run on one Solid, so each root contains its own errors.
        ...(files.length > 1
          ? [(await import('./island-contain')).containPlugin(root, context.development)]
          : []),
        // Ahead of everything: Solid itself is never read into an island, only named by a
        // placeholder the vendor is linked in for once every group is built (`island-vendor-link.ts`).
        ...(context.vendor === undefined ? [] : [context.vendor.plugin]),
        ...(runtime === undefined
          ? []
          : [islandRealtimePlugin(root, runtime, follows, live.length === files.length)]),
        solidDedupePlugin(root, context.development),
        ...frameworkDedupePlugins(root),
        context.coverage ? solidJsxCoveragePlugin : solidJsxPlugin,
        context.styles,
      ],
      // The third one, and it is a `define` rather than the plugin this used to be: Bun selects
      // the `development`/`production` export condition from the BUILD PROCESS's own `NODE_ENV`,
      // and a defined `process.env.NODE_ENV` overrides it. Measured on 1.4.0 against Solid 1.9's
      // `solid-js`, `/web` and `/store`: unset → dev build, `test` → dev build, `production`
      // → production build, this line → production build in all three, byte for byte.
      //
      // So it is never inherited: an ambient NODE_ENV would make a chunk's content hash and byte
      // budget depend on the shell that built it. The CALLER names the build instead
      // (`BuildIslandsOptions.development`): `x dev` and `mountIsland` ask for Solid's development
      // build, whose checks throw on what production silently runs; every shipped chunk is the
      // production one.
      define: { 'process.env.NODE_ENV': nodeEnv(context.development) },
      // The fourth, and it is asked for its INPUT list rather than its output: `sources` are the
      // files each output was built from, which the island store re-checks a prebuilt chunk
      // against (`island-sources.ts`). Measured on 1.4.0 against a 131 kB island: 277ms with it and
      // 276ms without, so the map costs nothing worth naming.
      sourcemap: 'external',
      // The fifth: which inputs each output carries, so one module bundled twice is refused below
      // rather than shipped (`island-duplicates.ts`). Measured on 1.4.2 against examples/dummy's
      // feed island, five interleaved builds each way: 44 ms without, 48 ms with, noise-level.
      metafile: true,
    });
  } catch (error) {
    throw await blame(root, files, error, splitting, context, persists);
  }
  if (!built.success) {
    throw new IslandBuildFailedError({
      file: files.join(', '),
      logs: built.logs.map((log) => String(log)).join('; '),
    });
  }
  if (built.metafile === undefined) {
    throw new IslandBuildFailedError({
      file: files.join(', '),
      logs: 'the bundler returned no metafile',
    });
  }
  // Unsplit, Bun inlines every `import()`: a lone island that defers is built again, split.
  if (!splitting && inlinesDeferred(built.metafile)) {
    const split = await buildAll(root, files, true, context, persists);
    if (split.chunks.some((chunk) => chunk.lazy !== undefined)) return split;
  }
  await refuseDuplicatedModules(files.join(', '), built.metafile, context.io);
  const sources = new Map<string, SourcePaths>();
  const linked = linkOutputs(
    await builtOutputs(root, files, built.outputs, sources, context.coverage),
  );
  const entries = loadingRuntime(entryChunks(files, linked, sources), live, runtime).map(
    (chunk): IslandChunk => {
      const kind = kinds.get(chunk.file);
      return kind === undefined ? chunk : { ...chunk, realtime: kind };
    },
  );
  const shared = sharedChunks(entries, linked, sources);
  const read = Object.keys(built.metafile.inputs);
  const stylesheets = stylesheetsOf(read);
  // The bundler's inputs, the runtime's, and every Sass partial a sheet `@use`s: a partial moves
  // the sheet's class hashes and is read by the Sass compiler, never by the bundler. Not the
  // vendor's: a group's bytes name only its placeholder, so Solid's own files never move them.
  const partials = context.styles.dependenciesOf(stylesheets);
  const readFiles = [...(await inputFiles(read)), ...(runtime?.inputs ?? []), ...partials];
  return {
    chunks: entries,
    shared: [...shared, ...runtimeShared(runtime, live)],
    inputs: [...new Set(readFiles)].sort(),
    packages: packageLinks(built.metafile.inputs, stylesheets, partials),
    stylesheets,
    ...(readsSolid(read) ? { solid: true } : {}),
    ...(context.vendor === undefined ? {} : { vendorNonce: context.vendor.nonce }),
  };
}

/**
 * Which island a failed build is about. One build over N entries answers one `AggregateError`,
 * and an author owed the file to open would get the whole list. Every island is rebuilt ALONE —
 * only on this path, which is already a refusal — and the first that fails alone is the one named.
 */
async function blame(
  root: string,
  files: readonly string[],
  error: unknown,
  splitting: boolean,
  context: BuildContext,
  persists: boolean | undefined,
): Promise<IslandBuildFailedError> {
  if (files.length > 1) {
    for (const file of files) {
      try {
        await buildAll(root, [file], splitting, context, persists);
      } catch (alone) {
        if (alone instanceof IslandBuildFailedError) return alone;
      }
    }
  }
  return islandBuildFailed(files.join(', '), error, context.styles);
}

/** What every group's build of one `buildIslands` call shares. */
interface BuildContext {
  readonly runtimes: Runtimes;
  /** One styles plugin per call: each sheet compiled once, however many groups load it. */
  readonly styles: IslandStyles;
  /** One realpath per file per call, however many groups' metafiles name it. */
  readonly io: ModuleIdentityIo;
  /** Solid as one shared output (`island-vendor-link.ts`); `undefined` bundles it into each build. */
  readonly vendor: VendorStage | undefined;
  /** `BuildIslandsOptions.coverage`. */
  readonly coverage: boolean;
  /** `BuildIslandsOptions.development`: Solid's development build in every chunk. */
  readonly development: boolean;
  /** `islands.minChunkSize`; 0 folds nothing. */
  readonly minChunkSize: number;
}

/** What `app.config.ts` says about the island build, off the one loader; nothing with no file. */
async function loadIslandsConfig(
  root: string,
): Promise<Partial<IslandsConfig> & { readonly routed: readonly string[] }> {
  const config = await loadAppConfig(root);
  return { ...config?.islands, routed: config?.navigation.client ?? [] };
}

/**
 * The number of build groups admitted at once: never more groups than exist, and never more than
 * the shared memory cap or the host's cores allow. Named so a test can pin the exact decision.
 */
export function islandBuildWidth(
  groupCount: number,
  cpuCeiling: number = navigator.hardwareConcurrency,
  memoryWidth: number = 1,
): number {
  return Math.max(1, Math.min(groupCount, cpuCeiling, memoryWidth));
}

export async function buildIslands(
  root: string,
  options: BuildIslandsOptions = {},
): Promise<IslandBundle> {
  const discovered = await discoverIslands(root);
  const only = options.only;
  const files = only === undefined ? discovered : discovered.filter((file) => file === only);
  // A filter that matches nothing is a typo in the CALLER, never an app with no islands. Answering
  // an empty bundle here would surface two steps later, as a chunk table with no entry for a file
  // the caller can see on disk.
  if (only !== undefined && files.length === 0) throw onlyMissing(only, discovered);
  // Read only where an option leaves a question open: an app with no islands costs one glob.
  const said = [options.sharedChunks, options.vendorSolid, options.minChunkSize];
  const asks = files.length > 0 && said.includes(undefined);
  const configured = asks ? await loadIslandsConfig(root) : undefined;
  // Undefined is the app not having said, whatever the resolved config reads as.
  const appVendor = configured?.vendorSolidAuto === true ? undefined : configured?.vendorSolid;
  const vendorSaid = options.vendorSolid ?? appVendor;
  const vendorSolid = files.length > 0 && (vendorSaid ?? false);
  const development = options.development === true;
  const context: BuildContext = {
    runtimes: runtimeBuilder(root, ISLAND_BASE_PATH),
    styles: islandStylesPlugin(),
    io: memoizedIo(hostIo()),
    vendor: vendorSolid
      ? (await import('./island-vendor-link')).vendorStage(root, ISLAND_BASE_PATH, development)
      : undefined,
    coverage: options.coverage === true,
    development,
    minChunkSize: options.minChunkSize ?? configured?.minChunkSize ?? 0,
  };
  let asked: Promise<boolean | undefined> | undefined;
  const persistsOnce = (): Promise<boolean | undefined> => {
    asked ??= options.persists?.() ?? Promise.resolve(appPersistsRecords());
    return asked;
  };
  // One build per group (`island-groups.ts`): islands every route renders together are one split
  // build; every other island is alone, splitting off, self-contained but for the page runtime —
  // the ONE file every realtime island loads, counted once however many load it.
  // `islands.sharedChunks` is the one group of every island, split as it always was.
  const everyIsland = options.sharedChunks ?? configured?.sharedChunks ?? false;
  if (files.length === 0) return islandBundle([]);
  const references = everyIsland ? undefined : await islandReferences(root, new Set(files));
  const groups = references === undefined ? [files] : groupIslands(files, groupingKeys(references));
  const reuse = options.reuse ?? true;
  const cache = {
    environment: reuse ? await environmentDigest(root) : '',
    compiler: reuse ? await islandCompiler() : '',
    digests: groupDigests(),
    warned: false,
  };
  const buildIn = async (context: BuildContext, group: readonly string[]): Promise<GroupBuild> => {
    const splitting = everyIsland || group.length > 1;
    // The registry's answer only where it changes the bytes: a group with no realtime island
    // builds at once, while `x dev`'s app load is still running beside it. A probe that cannot
    // parse reads as reaching, so `buildAll` raises the island's own coded refusal.
    const reaches = await Promise.all(
      group.map((file) => reachesRealtime(root, file).catch(() => true)),
    );
    const persists = reaches.includes(true) ? await persistsOnce() : undefined;
    if (!reuse) return buildAll(root, group, splitting, context, persists);
    const key = groupKey({
      group,
      splitting,
      environment: cache.environment,
      compiler: cache.compiler,
      persists,
      vendor: context.vendor !== undefined,
      development,
      minChunkSize: context.minChunkSize,
      ...(context.coverage ? { coverageFrom: process.cwd() } : {}),
    });
    const hit = await readGroup(root, key, ...cache.digests);
    if (hit !== undefined) return hit;
    // The wall clock as the filesystem stamps an mtime — never `Date.now()`, which a test may freeze.
    const startedAt = performance.timeOrigin + performance.now();
    const output = await buildAll(root, group, splitting, context, persists);
    // Best effort: a read-only tree (a pod whose image skipped `x build --target prebuilt`) still
    // serves what it just built — a cache it cannot write is a slower next boot, never a failed one.
    await writeGroup(root, key, output, startedAt, ...cache.digests).catch((error: unknown) => {
      if (!cache.warned) logger.warn(`island cache not written: ${renderThrowable(error)}`);
      cache.warned = true;
    });
    return output;
  };
  if (reuse) await sweepOnce(root);
  // The shared memory budget, never the host's core count: a 16 GiB cgroup with 64 host cores
  // cannot hold 64 island build graphs at once. The core count stays a hard ceiling.
  const width =
    groups.length <= 1
      ? 1
      : islandBuildWidth(
          groups.length,
          navigator.hardwareConcurrency,
          (await import('./concurrency-budget')).poolWidths().bundler,
        );
  const built = await boundedMap(groups, width, (group) => buildIn(context, group));
  const apart = vendorSaid === undefined && only === undefined && options.coverage !== true;
  const shares =
    references !== undefined && apart && built.filter((one) => one.solid === true).length > 1
      ? await (await import('./island-route-share')).sharedForms({
          root,
          groups,
          built,
          references,
          routed: configured?.routed ?? [],
          development,
          environment: cache.environment,
          width,
          open: (vendor, group) => buildIn({ ...context, vendor }, group),
        })
      : [];
  // The vendor's second pass: what every group imports of Solid, as one file each group links to.
  const [chunks, shared] = mergeBuilds(
    context.vendor === undefined ? [...built, ...shares] : await context.vendor.link(built),
  );
  // Over the MERGED bundle: the one place every link of the page's files is in view.
  refuseUnboundImports([...chunks, ...shared.map((one) => ({ ...one, file: one.importers[0] }))]);
  return islandBundle(chunks, shared);
}

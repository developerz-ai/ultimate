// Solid as shared output beside the islands: `vendor-solid.<contentHash>.js`, re-exporting the
// `solid-js` and `@solidjs/web` names the islands import (`island-vendor-imports.ts`), once per
// `buildIslands`, so islands built apart download one Solid, not one each (#1773). A package an
// island needs whole (a namespace) is its own entry over one shared chunk.

// why: Bun ships no path API; the vendor's URL is basePath joined to its file name.
import { posix } from 'node:path';
import type { BunPlugin } from 'bun';
import { IslandBuildFailedError } from './errors';
import type { IslandChunk, SharedChunk } from './island-bundle';
import { describeBuildError, stableChunk, stripDebugId } from './island-identity';
import type { BuiltOutput } from './island-link';
import { linkOutputs, sharedChunkName } from './island-link';
import { frameworkDedupePlugins } from './island-package-dedupe';
import { nodeEnv, solidDedupePlugin } from './island-solid-dedupe';
import type { VendorEntry, VendorNeeds, VendorPackage } from './island-vendor-imports';
import { vendorEntries } from './island-vendor-imports';

export { VENDOR_SPECIFIER } from './island-vendor-imports';

const ENTRY = /^ultimate:vendor-solid\/(.+)$/;
const NAMESPACE = 'ultimate-vendor-solid';

/**
 * `vendor-solid.<identity>.js` / `vendor-solid-web.<identity>.js` — the dot, as
 * `page-runtime.<identity>.js` has it: a module id is `[a-z0-9-]` only, so no island entry
 * (`<moduleId>-<identity>.js`) can be served at this name.
 */
const VENDOR_FILE = /^vendor-solid(?:-web)?\.[0-9a-z]+\.js$/;

/** Whether `url` (any base path) is a Solid vendor entry — the one predicate, never a prefix. */
export function isVendorChunk(url: string): boolean {
  return VENDOR_FILE.test(posix.basename(url));
}

/** One served file of the vendor. */
export interface VendorFile {
  readonly url: string;
  readonly code: string;
  readonly bytes: number;
  /** Its own URL and every vendor file it imports, transitively: what loading it costs. */
  readonly loads: readonly string[];
}

export interface VendorChunk {
  /** `./vendor-solid.<identity>.js`: what `pkg`'s placeholder becomes, resolved beside it. */
  specifierOf(pkg: VendorPackage): string;
  /** Every file served: the entries, then any chunk they share. */
  readonly files: readonly VendorFile[];
}

/** The vendor for what a build's islands import — each distinct layout built once per call. */
export type Vendors = (needs: VendorNeeds) => Promise<VendorChunk>;

export function vendorBuilder(root: string, basePath: string, development = false): Vendors {
  const built = new Map<string, Promise<VendorChunk>>();
  return (needs) => {
    const entries = vendorEntries(needs);
    const key = JSON.stringify(entries);
    let one = built.get(key);
    if (one === undefined) {
      one = buildVendor(root, basePath, entries, development);
      built.set(key, one);
    }
    return one;
  };
}

const failed = (logs: string): IslandBuildFailedError =>
  new IslandBuildFailedError({ file: 'solid-js', logs });

async function buildVendor(
  root: string,
  basePath: string,
  entries: readonly VendorEntry[],
  development: boolean,
): Promise<VendorChunk> {
  let built: Awaited<ReturnType<typeof Bun.build>>;
  try {
    built = await Bun.build({
      entrypoints: entries.map((entry) => `ultimate:vendor-solid/${entry.name}`),
      root,
      target: 'browser',
      format: 'esm',
      minify: true,
      // Two entries share the implementation as a chunk: one Solid, two namespaces.
      splitting: entries.length > 1,
      naming: { entry: '[name].[ext]', chunk: 'chunk-[hash].[ext]' },
      // The app's one Solid copy (`island-solid-dedupe.ts`) — the copy every island was built
      // against before this file existed — under the same build `island-bundle.ts` defines.
      plugins: [
        vendorEntryPlugin(entries),
        solidDedupePlugin(root, development),
        ...frameworkDedupePlugins(root),
      ],
      define: { 'process.env.NODE_ENV': nodeEnv(development) },
    });
  } catch (error) {
    throw failed(describeBuildError(error));
  }
  if (!built.success) throw failed(built.logs.map((log) => String(log)).join('; '));
  const outputs: BuiltOutput[] = [];
  for (const artifact of built.outputs) {
    if (artifact.kind !== 'entry-point' && artifact.kind !== 'chunk') continue;
    const path = posix.basename(artifact.path);
    const entry = entries.find((one) => `${one.name}.js` === path);
    if (artifact.kind === 'entry-point' && entry === undefined) {
      throw failed(`the vendor build emitted ${path}, which is none of its entries`);
    }
    const code = stripDebugId(await artifact.text());
    outputs.push({ path, ...(entry === undefined ? {} : { file: entry.name }), code });
  }
  // Named by its bytes (#1075), as every island output is: `immutable` is a promise about them.
  const linked = linkOutputs(outputs);
  const urlOf = (one: (typeof linked)[number]): string =>
    one.file === undefined
      ? `${basePath}/${sharedChunkName(one.identity)}`
      : `${basePath}/${one.file}.${one.identity}.js`;
  const byName = new Map(linked.map((one) => [posix.basename(urlOf(one)), one]));
  const loadsOf = (start: (typeof linked)[number]): readonly string[] => {
    const seen = new Set<string>([urlOf(start)]);
    const walk = (names: readonly string[]): void => {
      for (const name of names) {
        const next = byName.get(name);
        // An entry importing the other entry would be renamed as a chunk by `linkOutputs`: refused
        // by name rather than served as an import of a file nothing serves.
        if (next === undefined)
          throw failed(`a vendor file imports ${name}, which it never emitted`);
        if (seen.has(urlOf(next))) continue;
        seen.add(urlOf(next));
        walk(next.imports);
      }
    };
    walk(start.imports);
    return [...seen].sort();
  };
  const files = linked
    .map((one) => ({ url: urlOf(one), loads: loadsOf(one), one }))
    .map(({ url, loads, one }) => ({ url, loads, ...stableChunk(url, one.identity, one.code) }));
  const specifiers = new Map<VendorPackage, string>();
  for (const one of linked) {
    const entry = entries.find((candidate) => candidate.name === one.file);
    for (const pkg of entry?.packages ?? []) specifiers.set(pkg, `./${posix.basename(urlOf(one))}`);
  }
  return {
    // Every package a placeholder names is one some entry answers: `vendorEntries` gives each
    // imported package an entry, and `linkVendor` asks only for packages it found imported.
    specifierOf: (pkg) => specifiers.get(pkg) ?? '',
    files,
  };
}

function vendorEntryPlugin(entries: readonly VendorEntry[]): BunPlugin {
  return {
    name: 'ultimate-vendor-solid-entry',
    setup(build) {
      build.onResolve({ filter: ENTRY }, (args) => ({
        path: args.path.replace(ENTRY, '$1'),
        namespace: NAMESPACE,
      }));
      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, (args) => ({
        contents: entries.find((entry) => entry.name === args.path)?.source ?? '',
        loader: 'js',
      }));
    },
  };
}

/** The vendor entries `code` imports — statically or by `import()` — by their relative names. */
function vendorImports(code: string, vendor: VendorChunk): readonly string[] {
  const paths = new Set(
    new Bun.Transpiler({ loader: 'js' }).scan(code).imports.map((one) => one.path),
  );
  return vendor.files
    .filter((file) => paths.has(`./${posix.basename(file.url)}`))
    .flatMap((file) => file.loads);
}

/**
 * Every entry whose own code or a shared chunk it loads imports the vendor names what that costs
 * among its `imports`, so a precache, a preload and a budget count it — once, by URL.
 */
export function loadingVendor(
  chunks: readonly IslandChunk[],
  shared: readonly SharedChunk[],
  vendor: VendorChunk,
): readonly IslandChunk[] {
  const sharedLoads = new Map(shared.map((one) => [one.url, vendorImports(one.code, vendor)]));
  return chunks.map((chunk) => {
    const loads = [
      ...vendorImports(chunk.code, vendor),
      ...chunk.imports.flatMap((url) => sharedLoads.get(url) ?? []),
    ];
    return loads.length === 0
      ? chunk
      : { ...chunk, imports: [...new Set([...chunk.imports, ...loads])].sort() };
  });
}

/** The vendor's files as the bundle's shared assets, each with the islands that load it. */
export function vendorShared(
  vendor: VendorChunk,
  chunks: readonly IslandChunk[],
): readonly SharedChunk[] {
  return vendor.files.flatMap(({ url, code, bytes }) => {
    const importers = chunks
      .filter((chunk) => chunk.imports.includes(url))
      .map((chunk) => chunk.file)
      .sort();
    return importers.length === 0 ? [] : [{ url, code, bytes, importers, sources: [] }];
  });
}

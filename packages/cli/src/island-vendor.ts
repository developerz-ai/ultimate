// Solid as ONE output beside the islands: `vendor-solid.<contentHash>.js`, re-exporting exactly the
// `solid-js` and `@solidjs/web` names the islands import (`island-vendor-imports.ts`), once per
// `buildIslands` call. Every island imports it by a relative name, so islands built apart — a
// layout island and a page island — download one Solid, not one each (#1773).

// why: Bun ships no path API; the vendor's URL is basePath joined to its file name.
import { posix } from 'node:path';
import { contentHash } from '@ultimat3/render/server';
import type { BunPlugin } from 'bun';
import { IslandBuildFailedError } from './errors';
import type { IslandChunk, SharedChunk } from './island-bundle';
import { describeBuildError, stableChunk, stripDebugId } from './island-identity';
import { frameworkDedupePlugins } from './island-package-dedupe';
import { nodeEnv, solidDedupePlugin } from './island-solid-dedupe';
import type { VendorNeeds } from './island-vendor-imports';
import { vendorSource } from './island-vendor-imports';

export { VENDOR_SPECIFIER } from './island-vendor-imports';

const ENTRY = 'ultimate:vendor-solid';
const NAMESPACE = 'ultimate-vendor-solid';

/**
 * `vendor-solid.<identity>.js` — the dot, as `page-runtime.<identity>.js` has it: a module id is
 * `[a-z0-9-]` only, so no island entry (`<moduleId>-<identity>.js`) can be served at this name.
 */
const VENDOR_FILE = /^vendor-solid\.[0-9a-z]+\.js$/;

/** Whether `url` (any base path) is the Solid vendor chunk — the one predicate, never a prefix. */
export function isVendorChunk(url: string): boolean {
  return VENDOR_FILE.test(posix.basename(url));
}

export interface VendorChunk {
  readonly url: string;
  /** `./vendor-solid.<identity>.js`: what an island's code imports, resolved beside it. */
  readonly specifier: string;
  readonly code: string;
  readonly bytes: number;
}

/** The vendor for what a build's islands import — each distinct entry built once per call. */
export type Vendors = (needs: VendorNeeds) => Promise<VendorChunk>;

export function vendorBuilder(root: string, basePath: string, development = false): Vendors {
  const built = new Map<string, Promise<VendorChunk>>();
  return (needs) => {
    const source = vendorSource(needs);
    let one = built.get(source);
    if (one === undefined) {
      one = buildVendor(root, basePath, source, development);
      built.set(source, one);
    }
    return one;
  };
}

async function buildVendor(
  root: string,
  basePath: string,
  source: string,
  development: boolean,
): Promise<VendorChunk> {
  let built: Awaited<ReturnType<typeof Bun.build>>;
  try {
    built = await Bun.build({
      entrypoints: [ENTRY],
      root,
      target: 'browser',
      format: 'esm',
      minify: true,
      // The app's one Solid copy (`island-solid-dedupe.ts`) — the copy every island was built
      // against before this file existed — under the same build `island-bundle.ts` defines.
      plugins: [
        vendorEntryPlugin(source),
        solidDedupePlugin(root, development),
        ...frameworkDedupePlugins(root),
      ],
      define: { 'process.env.NODE_ENV': nodeEnv(development) },
    });
  } catch (error) {
    throw new IslandBuildFailedError({ file: 'solid-js', logs: describeBuildError(error) });
  }
  const output = built.outputs.find((artifact) => artifact.kind === 'entry-point');
  if (!built.success || output === undefined) {
    throw new IslandBuildFailedError({
      file: 'solid-js',
      logs: built.logs.map((log) => String(log)).join('; '),
    });
  }
  // Named by its bytes (#1075), as every island output is: `immutable` is a promise about them.
  const code = stripDebugId(await output.text());
  const identity = contentHash(code);
  const name = `vendor-solid.${identity}.js`;
  const url = `${basePath}/${name}`;
  return { url, specifier: `./${name}`, ...stableChunk(url, identity, code) };
}

function vendorEntryPlugin(source: string): BunPlugin {
  return {
    name: 'ultimate-vendor-solid-entry',
    setup(build) {
      build.onResolve({ filter: /^ultimate:vendor-solid$/ }, () => ({
        path: 'entry',
        namespace: NAMESPACE,
      }));
      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, () => ({
        contents: source,
        loader: 'js',
      }));
    },
  };
}

/** Whether `code` imports the vendor — statically or by `import()`. */
function importsVendor(code: string, vendor: VendorChunk): boolean {
  return new Bun.Transpiler({ loader: 'js' })
    .scan(code)
    .imports.some((one) => one.path === vendor.specifier);
}

/**
 * Every entry whose own code or a shared chunk it loads imports the vendor names it among its
 * `imports`, so a precache, a preload and a budget count it — once, by URL.
 */
export function loadingVendor(
  chunks: readonly IslandChunk[],
  shared: readonly SharedChunk[],
  vendor: VendorChunk,
): readonly IslandChunk[] {
  const sharedLoads = new Set(
    shared.filter((one) => importsVendor(one.code, vendor)).map((one) => one.url),
  );
  return chunks.map((chunk) =>
    importsVendor(chunk.code, vendor) || chunk.imports.some((url) => sharedLoads.has(url))
      ? { ...chunk, imports: [...new Set([...chunk.imports, vendor.url])].sort() }
      : chunk,
  );
}

/** The vendor as the bundle's shared asset, with the islands that load it; none, no asset. */
export function vendorShared(
  vendor: VendorChunk,
  chunks: readonly IslandChunk[],
): readonly SharedChunk[] {
  const importers = chunks
    .filter((chunk) => chunk.imports.includes(vendor.url))
    .map((chunk) => chunk.file)
    .sort();
  if (importers.length === 0) return [];
  const { url, code, bytes } = vendor;
  return [{ url, code, bytes, importers, sources: [] }];
}

// The Solid vendor's second pass (#1773): every group built or cached, their imports make ONE
// vendor, and each group's placeholder imports become its relative name. Each group is relinked
// (`island-link.ts`) and renamed by its final bytes, so a cache entry never names a vendor hash and
// a new import in one island leaves no stale import in another.

// why: Bun ships no path API; `basename`/`dirname` of a served URL.
import { posix } from 'node:path';
import type { BunPlugin } from 'bun';
import type { IslandChunk, SharedChunk } from './island-bundle';
import { stableChunk } from './island-identity';
import type { BuiltOutput } from './island-link';
import { linkOutputs, sharedChunkName } from './island-link';
import { isRuntimeChunk } from './island-runtime';
import type { VendorChunk, Vendors } from './island-vendor';
import { loadingVendor, vendorBuilder, vendorShared } from './island-vendor';
import {
  holdsVendorSpecifier,
  newVendorNonce,
  swapVendorSpecifiers,
  vendorNeedsOf,
  vendorPlaceholderPlugin,
} from './island-vendor-imports';

export interface VendorGroup {
  readonly chunks: readonly IslandChunk[];
  readonly shared: readonly SharedChunk[];
  /**
   * The nonce its placeholders carry (`vendorPlaceholder`): the call's, or the one a cache entry
   * was written under. Absent, the group was built with Solid bundled in and holds none.
   */
  readonly vendorNonce?: string;
}

/** One group with the vendor swapped in, every output renamed by its new bytes. */
function relinkGroup(group: VendorGroup, vendor: VendorChunk): VendorGroup {
  const nonce = group.vendorNonce;
  if (nonce === undefined) return group;
  const swapped = (code: string): string =>
    swapVendorSpecifiers(code, nonce, (pkg) => vendor.specifierOf(pkg));
  const [runtime, own] = [
    group.shared.filter((one) => isRuntimeChunk(one.url)),
    group.shared.filter((one) => !isRuntimeChunk(one.url)),
  ];
  if (![...group.chunks, ...own].some((one) => holdsVendorSpecifier(one.code, nonce))) return group;
  const outputs: BuiltOutput[] = [
    ...own.map((one) => ({ path: posix.basename(one.url), code: swapped(one.code) })),
    ...group.chunks.map((one) => ({
      path: posix.basename(one.url),
      file: one.file,
      code: swapped(one.code),
    })),
  ];
  const linked = new Map(linkOutputs(outputs).map((one) => [one.path, one]));
  const renamed = new Map<string, string>();
  const shared = own.map((one): SharedChunk => {
    const done = linked.get(posix.basename(one.url));
    if (done === undefined) return one;
    const url = `${posix.dirname(one.url)}/${sharedChunkName(done.identity)}`;
    renamed.set(one.url, url);
    return { ...one, url, ...stableChunk(url, done.identity, done.code) };
  });
  const chunks = group.chunks.map((one): IslandChunk => {
    const done = linked.get(posix.basename(one.url));
    if (done === undefined) return one;
    return {
      ...one,
      url: `${posix.dirname(one.url)}/${one.moduleId}-${done.identity}.js`,
      ...stableChunk(one.file, done.identity, done.code),
      imports: one.imports.map((url) => renamed.get(url) ?? url).sort(),
    };
  });
  return { chunks: loadingVendor(chunks, shared, vendor), shared: [...shared, ...runtime] };
}

/**
 * Every group with ONE vendor linked in, plus the vendor as a group of its own. Groups none of
 * whose outputs import Solid are returned as they are, and with no Solid import anywhere no vendor
 * is built at all.
 */
export async function linkVendor(
  groups: readonly VendorGroup[],
  vendors: Vendors,
): Promise<readonly VendorGroup[]> {
  const needs = vendorNeedsOf(
    groups.flatMap(({ chunks, shared, vendorNonce }) =>
      vendorNonce === undefined
        ? []
        : [...chunks, ...shared].map(({ code }) => ({ code, nonce: vendorNonce })),
    ),
  );
  if (needs === undefined) return groups;
  const vendor = await vendors(needs);
  const linked = groups.map((group) => relinkGroup(group, vendor));
  return [
    ...linked,
    {
      chunks: [],
      shared: vendorShared(
        vendor,
        linked.flatMap((g) => g.chunks),
      ),
    },
  ];
}

/** What a vendored `buildIslands` call holds: the plugin every group builds with, then the link. */
export interface VendorStage {
  /** This call's nonce: every group it builds carries it, and its cache entry stores it. */
  readonly nonce: string;
  readonly plugin: BunPlugin;
  link(groups: readonly VendorGroup[]): Promise<readonly VendorGroup[]>;
}

/**
 * Loaded by `island-bundle.ts` only when the vendor is on, by `import()`: off by default, so no
 * role's module graph pays for the three vendor modules (`serve-graph.test.ts`).
 */
export function vendorStage(root: string, basePath: string, development: boolean): VendorStage {
  const vendors = vendorBuilder(root, basePath, development);
  const nonce = newVendorNonce();
  return {
    nonce,
    plugin: vendorPlaceholderPlugin(nonce),
    link: (groups) => linkVendor(groups, vendors),
  };
}

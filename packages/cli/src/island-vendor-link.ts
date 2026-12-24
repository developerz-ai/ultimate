// The Solid vendor's second pass (#1773): every group built or cached, their imports make ONE
// vendor, and each group's placeholder imports become its relative name. Each group is relinked
// (`island-link.ts`) and renamed by its final bytes, so a cache entry never names a vendor hash and
// a new import in one island leaves no stale import in another.

// why: Bun ships no path API; `basename`/`dirname` of a served URL.
import { posix } from 'node:path';
import { contentHash } from '@ultimat3/render/server';
import type { BunPlugin } from 'bun';
import type { IslandChunk, SharedChunk } from './island-bundle';
import { stableChunk } from './island-identity';
import type { BuiltOutput } from './island-link';
import { linkOutputs, sharedChunkName } from './island-link';
import { isRuntimeChunk } from './island-runtime';
import type { VendorChunk, Vendors } from './island-vendor';
import { loadingVendor, vendorBuilder, vendorShared } from './island-vendor';
import { factoryVendor, ownSolid } from './island-vendor-factory';
import type { VendorNeeds } from './island-vendor-imports';
import {
  holdsVendorSpecifier,
  newVendorNonce,
  swapVendorSpecifiers,
  unionNeeds,
  VENDOR_PACKAGES,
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

/**
 * One group with the vendor swapped in, every output renamed by its new bytes. `swap` is how a file
 * reaches it: by import, one Solid for every group that does, unless the caller says otherwise.
 */
function relinkGroup(
  group: VendorGroup,
  vendor: VendorChunk,
  swap: (code: string, nonce: string) => string = (code, nonce) =>
    swapVendorSpecifiers(code, nonce, (pkg) => vendor.specifierOf(pkg)),
): VendorGroup {
  const nonce = group.vendorNonce;
  if (nonce === undefined) return group;
  const swapped = (code: string): string => swap(code, nonce);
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
      ...(one.lazy === undefined
        ? {}
        : { lazy: one.lazy.map((url) => renamed.get(url) ?? url).sort() }),
    };
  });
  return { chunks: loadingVendor(chunks, shared, vendor), shared: [...shared, ...runtime] };
}

const outputsOf = ({ chunks, shared, vendorNonce: nonce }: VendorGroup) =>
  nonce === undefined ? [] : [...chunks, ...shared].map(({ code }) => ({ code, nonce }));

/**
 * What the group imports of Solid when all of it can come off a call (`ownSolid`). `undefined` when
 * it takes no name, or takes one in another form: a namespace or a dynamic import, which needs all
 * 180 kB of the package, or an `export … from`.
 */
export function callableNeeds(group: VendorGroup): VendorNeeds | undefined {
  const outputs = outputsOf(group);
  const held = outputs.some(({ code, nonce }) =>
    holdsVendorSpecifier(ownSolid(code, nonce, '', ''), nonce),
  );
  const needs = held ? undefined : vendorNeedsOf(outputs);
  return VENDOR_PACKAGES.some((pkg) => (needs?.[pkg].names.size ?? 0) > 0) ? needs : undefined;
}

/** One group on a Solid of its own, off a `factoryVendor`: keyed by its files, so all of them agree. */
export function linkOwn(group: VendorGroup, vendor: VendorChunk): VendorGroup {
  const key = contentHash(group.chunks.map((one) => one.file).join('\n'));
  return relinkGroup(group, vendor, (code, nonce) =>
    ownSolid(code, nonce, vendor.specifierOf('solid-js'), key),
  );
}

/**
 * Every group on one downloaded vendor, plus the vendor as a group of its own. The groups are
 * separate Solids (`island-vendor-factory.ts`), as they are when each carries its copy: what one
 * throws or waits for stays in it. Those importing a package whole load that package as it is,
 * among themselves. One importing no Solid is returned as it is, and with none no vendor is built.
 */
export async function linkVendor(
  groups: readonly VendorGroup[],
  vendors: Vendors,
): Promise<readonly VendorGroup[]> {
  const callable = groups.map(callableNeeds);
  const named = callable.filter((one) => one !== undefined);
  const rest = vendorNeedsOf(
    groups.filter((_, at) => callable[at] === undefined).flatMap(outputsOf),
  );
  const own = named.length === 0 ? undefined : factoryVendor(await vendors(unionNeeds(named)));
  const whole = rest === undefined ? undefined : await vendors(rest);
  const linked = groups.map((group, at) => {
    if (callable[at] !== undefined && own !== undefined) return linkOwn(group, own);
    return whole === undefined ? group : relinkGroup(group, whole);
  });
  const chunks = linked.flatMap((group) => group.chunks);
  const shared = [own, whole].flatMap((one) =>
    one === undefined ? [] : vendorShared(one, chunks),
  );
  return shared.length === 0 ? linked : [...linked, { chunks: [], shared }];
}

/** What a build leaving Solid out holds: the plugin each such group builds with, then the link. */
export interface VendorStage {
  /** This call's nonce: every group it builds carries it, and its cache entry stores it. */
  readonly nonce: string;
  readonly plugin: BunPlugin;
  /** The builder behind `link`, for the caller that fits a vendor per route. */
  readonly vendors: Vendors;
  link(groups: readonly VendorGroup[]): Promise<readonly VendorGroup[]>;
}

/**
 * Loaded by `island-bundle.ts` only when something will share a Solid, by `import()`, so no role's
 * module graph pays for the vendor modules (`serve-graph.test.ts`).
 */
export function vendorStage(root: string, basePath: string, development: boolean): VendorStage {
  const vendors = vendorBuilder(root, basePath, development);
  const nonce = newVendorNonce();
  return {
    nonce,
    plugin: vendorPlaceholderPlugin(nonce),
    vendors,
    link: (groups) => linkVendor(groups, vendors),
  };
}

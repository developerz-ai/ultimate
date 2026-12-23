// One Solid download per route that renders two or more islands built apart (#1773): each such route
// gets a vendor holding exactly the Solid its own islands import, and its islands a second form that
// loads it. Every other route keeps the self-contained forms, byte for byte and URL for URL.
//
// The bytes are shared, never the instance: each group calls the vendor for a Solid of its own
// (`island-vendor-factory.ts`), so an error or a pending read in one island stays in it.
//
// Fitted to the route, never one vendor for the app: tree shaking keeps what ANY importer names, and
// Solid's cost is in its names — 34,762 B for a signal and a template, +24,407 B once anyone imports
// `createStore` (As of 2026-12-23, Bun 1.5.0, solid-js 2.0.5). So an edit to one page's island never
// moves another page's bytes, and a shared route is weighed against its own self-contained cost: it
// keeps the shared forms only when they are fewer bytes. One Solid for the whole app, cached from
// page to page, is `islands: { vendorSolid: true }`.
//
// Loaded by `import()`, only when an app builds two or more Solid groups (`island-bundle.ts`).

import { surfaceOf } from '@ultimat3/render';
import { boundedMap } from './island-build-pool';
import type { IslandChunk, SharedChunk } from './island-bundle';
import type { GroupBuild } from './island-group-cache';
import type { IslandReferences } from './island-groups';
import { ISLAND_BASE_PATH } from './island-outputs';
import { renderedIslands } from './island-route-reach';
import type { VendorChunk } from './island-vendor';
import { vendorShared } from './island-vendor';
import { factoryVendor } from './island-vendor-factory';
import type { VendorNeeds } from './island-vendor-imports';
import { unionNeeds, vendorEntries } from './island-vendor-imports';
import type { VendorGroup, VendorStage } from './island-vendor-link';
import { callableNeeds, linkOwn, vendorStage } from './island-vendor-link';

export interface RouteShareInput {
  readonly root: string;
  readonly groups: readonly (readonly string[])[];
  /** Each group's self-contained build, in `groups`' order: what sharing is weighed against. */
  readonly built: readonly GroupBuild[];
  readonly references: IslandReferences;
  /**
   * The surfaces the client router moves between (`navigation.client`), whose routes never share: a
   * tab keeps an island's module, by URL, across its swaps, so a second form of one is a second
   * copy of its module state — a sidebar open on one page and shut on the next.
   */
  readonly routed: readonly string[];
  readonly development: boolean;
  /** `environmentDigest`, which says when Solid itself may have changed; `''` reuses nothing. */
  readonly environment: string;
  /** Builds admitted at once (`islandBuildWidth`). */
  readonly width: number;
  /** One group built again with Solid left as `vendor`'s placeholder import. */
  readonly open: (vendor: VendorStage, group: readonly string[]) => Promise<GroupBuild>;
}

/** The routes that load the same groups together, so one vendor and one set of forms serve all. */
interface Plan {
  readonly groups: readonly number[];
  readonly routes: string[];
}

/** The bytes a document rendering `islands` loads of `forms`: each file once, by URL. */
function weigh(islands: ReadonlySet<string>, forms: readonly VendorGroup[]): number {
  const bytes = new Map(forms.flatMap((one) => one.shared.map((file) => [file.url, file.bytes])));
  const loaded = new Map<string, number>();
  for (const chunk of forms.flatMap((one) => one.chunks)) {
    if (!islands.has(chunk.file)) continue;
    loaded.set(chunk.url, chunk.bytes);
    for (const url of chunk.imports) loaded.set(url, bytes.get(url) ?? 0);
  }
  return [...loaded.values()].reduce((sum, one) => sum + one, 0);
}

/** The routes with two or more groups `has` answers for, keyed by which ones. */
function plansOf(
  groups: readonly (readonly string[])[],
  rendered: ReadonlyMap<string, ReadonlySet<string>>,
  has: (group: number) => boolean,
): readonly Plan[] {
  const groupOf = new Map(
    groups.flatMap((group, index) => group.map((file) => [file, index] as const)),
  );
  const plans = new Map<string, Plan>();
  for (const [route, islands] of [...rendered].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const indexes = new Set([...islands].flatMap((file) => groupOf.get(file) ?? []));
    const sharing = [...indexes].filter(has).sort((a, b) => a - b);
    if (sharing.length < 2) continue;
    const key = sharing.join(',');
    const plan = plans.get(key) ?? { groups: sharing, routes: [] };
    plan.routes.push(route);
    plans.set(key, plan);
  }
  return [...plans.values()];
}

/**
 * The last call's vendors, by everything they are built from. A save in `x dev` moves one island's
 * names at most, and rebuilding every route's vendor for it made a 30-page app's rebuild several
 * times slower. Replaced whole by each call, so it holds one app's and never grows.
 */
let kept: ReadonlyMap<string, Promise<VendorChunk>> = new Map();

/**
 * The extra forms, as groups to merge beside the self-contained ones: each chunk names the routes it
 * is for (`IslandChunk.routes`), and a form two plans both reach is one chunk for the routes of both.
 */
export async function sharedForms(input: RouteShareInput): Promise<readonly VendorGroup[]> {
  const { root, groups, built, width } = input;
  const rendered = new Map(
    [...(await renderedIslands(root, input.references))].filter(
      ([route]) => !input.routed.includes(surfaceOf(route) ?? ''),
    ),
  );
  const wanted = new Set(
    plansOf(groups, rendered, (index) => built[index]?.solid === true).flatMap((one) => one.groups),
  );
  const stage = vendorStage(root, ISLAND_BASE_PATH, input.development);
  const used = new Map<string, Promise<VendorChunk>>();
  const vendorOf = (needs: VendorNeeds): Promise<VendorChunk> => {
    const key = JSON.stringify([root, input.development, input.environment, vendorEntries(needs)]);
    const known = used.get(key) ?? (input.environment === '' ? undefined : kept.get(key));
    const vendor = known ?? stage.vendors(needs).then(factoryVendor);
    used.set(key, vendor);
    return vendor;
  };
  const opened = new Map<number, { readonly group: VendorGroup; readonly needs: VendorNeeds }>();
  await boundedMap([...wanted], width, async (index) => {
    const group = await input.open(stage, groups[index] ?? []);
    const needs = callableNeeds(group);
    if (needs !== undefined) opened.set(index, { group, needs });
  });
  const shares = await boundedMap(
    plansOf(groups, rendered, (index) => opened.has(index)),
    width,
    async (plan) => {
      const members = plan.groups.flatMap((index) => opened.get(index) ?? []);
      const vendor = await vendorOf(unionNeeds(members.map((one) => one.needs)));
      const linked = members.map(({ group }) => linkOwn(group, vendor));
      const chunks = linked.flatMap((one) => one.chunks);
      const forms: readonly VendorGroup[] = [
        ...linked,
        { chunks: [], shared: vendorShared(vendor, chunks) },
      ];
      const apart = plan.groups.flatMap((index) => built[index] ?? []);
      const routes = plan.routes.filter((route) => {
        const islands = rendered.get(route) ?? new Set<string>();
        return weigh(islands, forms) < weigh(islands, apart);
      });
      return routes.length === 0 ? [] : forms.map((one) => forRoutes(one, routes));
    },
  );
  if (input.environment !== '') kept = used;
  return [onceByUrl(shares.flat())];
}

const forRoutes = (group: VendorGroup, routes: readonly string[]): VendorGroup => ({
  ...group,
  chunks: group.chunks.map((chunk) => ({ ...chunk, routes })),
});

/** Two plans needing the same Solid link the same bytes: one chunk, for the routes of both. */
function onceByUrl(groups: readonly VendorGroup[]): VendorGroup {
  const byUrl = new Map<string, IslandChunk>();
  for (const chunk of groups.flatMap((one) => one.chunks)) {
    const routes = [...(byUrl.get(chunk.url)?.routes ?? []), ...(chunk.routes ?? [])].sort();
    byUrl.set(chunk.url, { ...chunk, routes });
  }
  const shared: readonly SharedChunk[] = groups.flatMap((one) => one.shared);
  return { chunks: [...byUrl.values()], shared };
}

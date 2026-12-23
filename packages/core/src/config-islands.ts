// Single responsibility: the `islands` block of `app.config.ts` — how the build bundles the app's
// `*.island.tsx` client entries (`@ultimat3/cli`'s `island-bundle.ts`). Its own file for the
// reason `config-navigation.ts` is: shape, merge and screen are one subject, and `config.ts` is at
// its 500-line ceiling.

import { describeValue } from './error-render';

/**
 * Off, the build groups islands by route (`@ultimat3/cli`'s `island-groups.ts`): islands rendered
 * on exactly the same set of routes are one split build, every other island is built alone.
 * `sharedChunks: true` is one group holding every island — ONE split bundle, so a module two
 * islands import is one shared chunk a page fetches once and a browser caches across pages. OFF BY
 * DEFAULT, and the reason is measured rather than cautious: tree shaking across one split build
 * keeps whatever ANY importer uses, so an island that imports one helper from a module other
 * islands use heavily pays for all of it. `examples/dummy`'s plain-DOM update banner went
 * 712 → 16,288 B with it on; one adopter's `/afiliados` with two upload islands went
 * 55,585 → 42,331 B — the win route grouping now takes by default where islands co-render. Turn
 * it on only where cross-page caching of shared code is worth it, and weigh the routes with
 * `x verify`.
 *
 * `vendorSolid` left out, a route rendering two or more Solid islands built apart downloads Solid
 * once and every other route is byte for byte what it was (`island-route-share.ts`). `false` is a
 * copy per island on every route. `true` is one `/islands/vendor-solid.<hash>.js` for the whole
 * app: cheaper from the second page on, dearer on a page with one island.
 */
export interface IslandsConfig {
  readonly sharedChunks: boolean;
  /** `false` when no layer said, too: `vendorSolidAuto` tells that from the app's own `false`. */
  readonly vendorSolid: boolean;
  /** Set when no layer said `vendorSolid`: the build decides per route. Never written by an app. */
  readonly vendorSolidAuto?: true;
}

export interface IslandsSection {
  readonly islands: IslandsConfig;
}

export interface IslandsSectionInput {
  readonly islands?:
    | {
        readonly sharedChunks?: boolean | undefined;
        readonly vendorSolid?: boolean | undefined;
      }
    | undefined;
}

/** An app's own section, or a resolved one merged again, whose `vendorSolid` may be nobody's word. */
interface IslandsLayer {
  readonly islands?:
    | (NonNullable<IslandsSectionInput['islands']> &
        Partial<Pick<IslandsConfig, 'vendorSolidAuto'>>)
    | undefined;
}

/** The last layer that said it wins, as every scalar does. */
export function mergeIslands(layers: readonly IslandsLayer[]): IslandsSection {
  let sharedChunks = false;
  let vendorSolid: boolean | undefined;
  for (const layer of layers) {
    const said = layer.islands?.sharedChunks;
    if (said !== undefined) sharedChunks = said;
    const vendor = layer.islands?.vendorSolid;
    if (vendor !== undefined && layer.islands?.vendorSolidAuto !== true) vendorSolid = vendor;
  }
  return {
    islands:
      vendorSolid === undefined
        ? { sharedChunks, vendorSolid: false, vendorSolidAuto: true }
        : { sharedChunks, vendorSolid },
  };
}

/** Appends every refusal the section earns to `issues`, `config.ts`' one list. */
export function islandsIssues(config: IslandsSection, issues: string[]): void {
  // `unknown`: an untyped config file reaches this validator with whatever it wrote.
  for (const key of ['sharedChunks', 'vendorSolid'] as const) {
    const said: unknown = config.islands[key];
    if (typeof said !== 'boolean') {
      issues.push(`islands.${key} must be true or false, not ${describeValue(said)}`);
    }
  }
}

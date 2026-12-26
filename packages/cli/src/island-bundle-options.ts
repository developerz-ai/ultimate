// What a caller may ask of `buildIslands`: one island, the split and what it folds, the cache, the
// realtime answer, Solid as a vendor, and a coverage build. Split from `island-bundle.ts`, which
// builds.

export interface BuildIslandsOptions {
  /**
   * Build ONE island, named app-root-relative — the whole option surface. A test that mounts a
   * single island otherwise pays every OTHER island's Babel pass and `Bun.build` on every file,
   * and the reference app is the one that feels it.
   *
   * Optional, and it must stay optional: `buildIslands` is on `@ultimat3/cli`'s public surface and
   * `@ultimat3/testing`'s `IslandBuilder` satisfies it STRUCTURALLY as `(root: string) => …`, which
   * is what keeps the `cli -> testing` edge pointing the one legal way.
   */
  readonly only?: string;
  /**
   * One split build over every island (`app.config.ts`'s `islands.sharedChunks`, off by default),
   * or one build per route group (`island-groups.ts`). Passed, it overrides the app's config — the
   * seam a test asks both questions of one fixture through.
   */
  readonly sharedChunks?: boolean;
  /**
   * `app.config.ts`'s `islands.minChunkSize`, in source bytes; passed, it overrides the app's. Only
   * a split build has a chunk to fold: an island built alone is the same files whatever it says,
   * unless it defers an `import()`, which is built split.
   */
  readonly minChunkSize?: number;
  /**
   * Reuse a group's output from `.x/cache/islands/` while every file it read is unchanged
   * (`island-group-cache.ts`) — on by default. `false` is the seam a determinism test builds
   * through: a reused byte string proves nothing about the bundler that emitted it.
   */
  readonly reuse?: boolean;
  /**
   * Whether the app persists records (`appPersistsRecords`), asked only by a group one of whose
   * islands reaches realtime, and once per call. `x dev` builds islands BESIDE the app load
   * (`buildGeneration`), so it passes the answer the registry gives once the load settles; read
   * any earlier it is the empty registry's `undefined`, and every reader islands is held. Absent,
   * the registry is read as it stands: the caller loaded the app first.
   */
  readonly persists?: () => Promise<boolean | undefined>;
  /**
   * `app.config.ts`'s `islands.vendorSolid`; passed, it overrides the app's. Undeclared by both, a
   * route rendering two or more Solid islands built apart downloads Solid once, each island keeping
   * an instance of its own, and every other route is untouched (`island-route-share.ts`). `false`
   * bundles a copy into each island, everywhere. `true` is one vendor for the whole app,
   * each build still calling it for its own (`island-vendor-link.ts`): every island's names in one file, so a route
   * rendering one Solid island pays for the others' (+10,576…+15,867 B on examples/dummy, As of
   * 2026-12-21, Bun 1.5.0, solid-js 2.0.5) and the second page visited costs only its islands. A
   * namespace, default, dynamic or star import needs its package whole, and then each package is
   * its own file over one shared chunk, so each namespace holds exactly its package's exports.
   */
  readonly vendorSolid?: boolean;
  /**
   * A build for `mountIsland` under a coverage run: whitespace kept, Babel's lines kept, the map on
   * every chunk — so the chunk's lines count for the island's source. Never cached, never shipped.
   */
  readonly coverage?: boolean;
  /**
   * Solid's DEVELOPMENT build, not the production one every shipped chunk carries: its checks
   * throw where production stays silent — a signal written in a component body
   * (`REACTIVE_WRITE_IN_OWNED_SCOPE`), an `onCleanup` in a ref callback. `x dev` and `mountIsland`
   * build this way, so a mistake the production build would hide fails in front of the author;
   * `x build` and `x serve` never do. Its own cache entries: other bytes, so another key.
   */
  readonly development?: boolean;
}

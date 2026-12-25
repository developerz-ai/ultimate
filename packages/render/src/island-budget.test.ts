// The derived island budget: the number, where it came from, and the three properties it has to
// keep. Split from `modes.test.ts` because it asserts a MEASUREMENT rather than a mode rule — the
// table below is bytes off disk, and it is the only thing standing between the default and the
// four-kilobyte figure that was calibrated on an island importing no `solid-js` at all.

import { describe, expect, test } from 'bun:test';
import { hydrateRuntimeBytes } from './hydrate';
import { DEFAULT_ISLAND_JS_BYTES, defaultIslandBudget } from './modes';
import { DEFAULT_ISLAND_HYDRATE } from './route';
import { SURFACE_SPECS } from './surfaces';

describe('DEFAULT_ISLAND_JS_BYTES', () => {
  /**
   * Measured with `buildIslands` from `@ultimat3/cli`, minified, production Solid resolved, on
   * 2026-08-21. Not imported: this package may not reach tier 5, and a budget test that built a
   * bundle would be an `.e2e.` suite rather than a unit one. Restated here so the constant above
   * has a number to fail against — a budget with no test is the state that shipped a default no
   * island could meet.
   */
  const MEASURED = {
    nonSolidIsland: 875,
    solidFloor: 12_588,
    /**
     * Reconstructed, +/- ~30 B: the island it came from is committed nowhere, so unlike its three
     * neighbours this one has no reproduction. Not load-bearing — `solidFloor` and
     * `referenceAppIsland` bracket it — and kept only to show the shape between them.
     */
    trivialCounter: 13_663,
    referenceAppIsland: 17_797,
    /**
     * `idle` — `defaultHydrate('app')`, so what an `app/` island reached WITHOUT a route-level
     * `hydrate` pays. Moved 774 -> 1,744 on 2026-09-22, when `idle` learned to catch a press made
     * before it mounted and replay it, through the same `catchUp` as `interaction` (+641 B): a click
     * in the idle wait was otherwise lost, which is every app's first click. +329 B more, for both,
     * when the replay learned to aim a keyboard or scripted press — `detail: 0` at (0, 0) — by the
     * pressed node's PATH rather than a hit test of the page's corner. Since then `idle` is the
     * HEAVIEST single-strategy runtime, so the ceiling below is taken over the worse of the two.
     * 1,744 -> 1,784 on 2026-09-28 (+40 B in the shared prelude): `each` visits an island root once
     * per tab, so the client router can re-run this runtime over a swapped-in body.
     * 1,784 -> 1,843 on 2026-10-05 (+59 B in the shared `catchUp`): a capture listener lets go on
     * the first event after a mount something else made — a held island (`island-hold.ts`) is
     * booted by the hold, so its first click after the reveal was replayed into it, running twice.
     * 1,843 -> 1,943 on 2026-11-19 (+100 B in the shared prelude, every strategy): `boot` reads the
     * props script inside its own wrapper, and one by id only when it sits in no other island's — a
     * modal's island otherwise booted with the props of the page under it, the same id per render.
     * 1,943 -> 2,078 on 2026-12-23 (+135 B in the shared prelude, every strategy): a field that hears
     * a trusted `input` or `change` is marked, so `mountOver` tells a person's edit from a value the
     * browser restored on Back. An island that saves on `change` stored the restored one unasked.
     * 2,078 -> 2,197 on 2026-12-24 (+119 B: 92 in the shared prelude, 27 in `catchUp`): a chunk whose
     * request failed is asked for again by the next press. One dropped connection left the island
     * dead until a reload. `visible`, which had no way back at all, pays 184 B in total.
     * 2,197 -> 2,163 on 2026-12-25 (-34 B): the runtime asks once by itself (+146 B in the prelude),
     * and all of it is written in arrows (-180 B), which every browser that runs a module has.
     * 2,163 -> 2,284 on 2026-12-25 (+121 B, in the prelude): it asks again while the server is away,
     * once a script and not once an island, and marks a script that is gone for good. Asked once, an
     * island whose script a deploy cut off stayed dead behind a server that was back. The text is
     * shorter as well: no line breaks in it, and no `hush`, which one place used.
     */
    hydrateRuntimeIdle: 2_284,
    /**
     * `DEFAULT_ISLAND_HYDRATE` is `'interaction'` (`route.ts:33`), so THIS is the runtime an island
     * route declaring no `hydrate` actually ships. The budget derivation used `idle` and understated
     * the worst case by 266 B; the conclusion survived, the arithmetic did not.
     *
     * Moved 881 -> 1,010 on 2026-08-21, when the prelude learned to mark a mount's OUTCOME
     * (`data-x-mounted` / `data-x-failed`): +139 B for the markers, -10 B for a dead `var Q={};`
     * the same change deleted, so +129 B once in the shared prelude whatever the strategy mix.
     *
     * Moved 1,010 -> 1,067 on 2026-08-23, when the three runtimes learned to TERMINATE the chain
     * `boot` starts: `hush` in the shared prelude (+18 B, so `idle` 744 -> 774 and `visible`
     * 816 -> 846) and, here, an `off` that runs on the rejection arm as well — one unhandled
     * rejection per user event, and a queue of retained `Event` objects, otherwise.
     *
     * Moved 1,067 -> 1,251 on 2026-08-25, when the replay learned WHERE to land: `aim` re-checks
     * containment after the mount and hit-tests a pointer event whose target the mount detached.
     * +184 B, and all of it in the `interaction` part — `idle` is still 774 and `visible` 846, so
     * a route that declares its strategy pays nothing for this.
     *
     * Moved 1,251 -> 1,629 on 2026-09-22: `aim` and the queue moved into `catchUp`, shared with
     * `idle` (+49 B for the call), and the replay learned to aim by the pressed node's path (+329 B).
     *
     * Moved 1,629 -> 1,669 on 2026-09-28: the prelude's `each` marks the roots it visited (+40 B),
     * so the runtime is safe to run again over a body the client router swapped in.
     *
     * Moved 1,669 -> 1,728 on 2026-10-05: `catchUp`'s `on` detaches once the island is mounted
     * (+59 B, the same bytes as `idle`'s) — the held-island double run, above.
     *
     * Moved 1,728 -> 1,828 on 2026-11-19: the prelude's wrapper-first props lookup (+100 B), above.
     *
     * Moved 1,828 -> 1,963 on 2026-12-23: the prelude marks what a person edited (+135 B), above.
     *
     * Moved 1,963 -> 2,082 on 2026-12-24: a failed chunk request is asked again (+119 B), above.
     *
     * Moved 2,082 -> 2,056 on 2026-12-25: asked once by itself, and written in arrows, above.
     *
     * Moved 2,056 -> 2,193 on 2026-12-25: asked again while the server is away (+137 B), above.
     */
    hydrateRuntimeDefault: 2_193,
  } as const;

  /** What the allowance has to clear: the costlier of the two runtimes an island gets unasked. */
  const HYDRATE_RUNTIME_WORST = Math.max(
    MEASURED.hydrateRuntimeIdle,
    MEASURED.hydrateRuntimeDefault,
  );

  test('a Solid island can reach it — the property 4096 did not have', () => {
    // The floor is what `render()` costs before an author writes a line. A default below it is a
    // ceiling every JSX island fails on arrival, whatever it contains.
    expect(DEFAULT_ISLAND_JS_BYTES).toBeGreaterThan(MEASURED.solidFloor + HYDRATE_RUNTIME_WORST);
    expect(DEFAULT_ISLAND_JS_BYTES).toBeGreaterThan(
      MEASURED.referenceAppIsland + HYDRATE_RUNTIME_WORST,
    );
  });

  test('it is still a ceiling — headroom over the real island, not a blank cheque', () => {
    const spent = MEASURED.referenceAppIsland + HYDRATE_RUNTIME_WORST;
    // Under 2x, so a second copy of the same island is refused rather than waved through, which is
    // the shape of the defect this check exists for: `three` and `three/webgpu` bundled twice.
    expect(DEFAULT_ISLAND_JS_BYTES).toBeLessThan(spent * 2);
    expect(DEFAULT_ISLAND_JS_BYTES % 1024).toBe(0);
  });

  test('the derived ceiling is the surface baseline plus the allowance, per surface', () => {
    // Relative, never absolute: `site/` starts at 0 and `app/` at 14kb, so one number would be
    // either a ceiling `app/` fails on arrival or one `site/` can never reach.
    for (const surface of ['site', 'app'] as const) {
      const bytes = SURFACE_SPECS[surface].jsBaselineBytes + DEFAULT_ISLAND_JS_BYTES;
      expect(defaultIslandBudget(surface)).toBe(`${bytes / 1024}kb`);
    }
    expect(defaultIslandBudget('site')).toBe('20kb');
    expect(defaultIslandBudget('app')).toBe('34kb');
  });

  test('the non-Solid island the old default was calibrated on still fits, with room', () => {
    // Not a regression guard on 875 B — a statement that raising the number did not stop the
    // cheapest shape from being cheap. It is the *calibration* that was wrong, not the island.
    expect(MEASURED.nonSolidIsland).toBeLessThan(DEFAULT_ISLAND_JS_BYTES);
    expect(MEASURED.trivialCounter).toBeLessThan(DEFAULT_ISLAND_JS_BYTES);
  });

  test('the runtime the derivation adds is the one an undeclared island route really ships', () => {
    // The pair that drifted: the comment added `idle` (615) while `route.ts:253` gives an island
    // route with no `hydrate` the `interaction` runtime (881). Derived here rather than restated,
    // so changing `DEFAULT_ISLAND_HYDRATE` reds this instead of silently understating the budget.
    const directive = {
      islandId: 'i1',
      moduleId: 'm',
      strategy: DEFAULT_ISLAND_HYDRATE,
      entry: '/islands/x-abc.js',
      props: {},
    } as const;

    expect(hydrateRuntimeBytes([directive])).toBe(MEASURED.hydrateRuntimeDefault);
    // And the other one an island gets without asking — `idle`, `defaultHydrate('app')`. Both are
    // derived, so a runtime that grows reds here before it silently eats the headroom.
    expect(hydrateRuntimeBytes([{ ...directive, strategy: 'idle' }])).toBe(
      MEASURED.hydrateRuntimeIdle,
    );
  });
});

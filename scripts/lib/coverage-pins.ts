// The coverage bar every package must clear, and the packages allowed to sit under it today.
// Data only: `scripts/coverage-gate.ts` owns what the ratchet does with it. Split out for the
// reason `gated-apps.ts` is split out — the pins are the part a human edits, and every landed
// test deletes a line here.

import { COVERAGE_BAR } from '../../packages/cli/src/coverage-floor';

/** Where the pins live, so `X_COVERAGE_PIN_STALE` can name the file to edit. */
export const PINS_FILE = 'scripts/lib/coverage-pins.ts';

/**
 * Line and function coverage a unit's own source must reach. One number for every package, for
 * `scripts/` and for every app built on the framework — it IS `COVERAGE_BAR`, the constant an
 * app's `x verify` holds its own floor to (`packages/cli/src/coverage-floor.ts`), never a second
 * literal. A per-package target negotiated downward is not a bar, it is a record of what happened.
 *
 * **This number is a FLOOR, and it is not the bar.** Coverage measures execution, not
 * validation — 100% is reachable with zero assertions, and the well-documented failure of a
 * coverage KPI is a team that raised its number by writing tests that assert nothing. A run
 * mutation-tested after such a push scored 3% against a reported 30%.
 *
 * So the rule this repo holds itself to, and the one that makes the number mean anything:
 *
 * > **Every test added to raise coverage must be proven by mutation** — break the source it
 * > covers, watch the test go red, restore. A branch covered by a test that cannot fail is worse
 * > than an uncovered branch, because it reads as done.
 *
 * That is not enforceable by this gate and is deliberately written here rather than left implied:
 * the 26 packages that reached this bar on 2026-08-19 did so under roughly 300 applied mutations,
 * five of which initially SURVIVED and were closed. If a future push raises a package without
 * that evidence, the number will be true and worthless.
 */
export const COVERAGE_TARGET = COVERAGE_BAR;

/**
 * How far above its pin a package may drift before the pin is stale. A pin is a claim about
 * today; left alone it becomes a ceiling nobody notices they are under. Narrow enough that a
 * real improvement trips it, wide enough that adding one uncovered line to a large package does
 * not fail the build twice in one commit.
 */
export const PIN_SLACK = 1.5;

/**
 * What a pinned unit has to read before the pin has to go: clear of the target. A cut unit's functions
 * are a lower bound that moves with how its files were dealt: at the target itself it read 95.01 in one
 * run and 94.88 in another, red with the pin and red without it.
 */
export const TARGET_CLEARED = COVERAGE_TARGET + 0.5;

/**
 * **Every number below is measured with NO live services.** `bun test packages/<pkg>` with no
 * `TEST_DATABASE_URL`, no Redis and no NATS skips every `*.live.test.ts`, so the pg halves of
 * `db` and `jobs`, the smtp half of `mail` and the nats half of `realtime` measure as unreached.
 *
 * That is deliberate and the CI job must match it: coverage has to be the same number on a
 * laptop and on a runner, or a pin is a claim nobody can reproduce and `X_COVERAGE_PIN_STALE`
 * fires on a runner for work nobody did. The live paths are not untested — `x verify`'s `live`
 * step runs them against a real Postgres; they are simply not what this gate measures.
 */

export interface CoveragePin {
  /** Line coverage this unit is at today, as a percentage of its own source. */
  readonly lines: number;
  /** Function coverage this package is at today. */
  readonly funcs: number;
  /** What is uncovered and who owns closing it. Deleted, never edited downward. */
  readonly why: string;
}

/**
 * Units below `COVERAGE_TARGET`, each pinned at what it measures today. A unit ABSENT from this
 * table must clear the target — that is what makes the gate blocking while the last few are
 * still being written. Both directions fail: under the pin is a regression, and comfortably over
 * it is a pin that has outlived its reason.
 *
 * **No package is pinned, `As of 2026-08-19`**: all 30 clear 95% lines and 95% functions on their
 * own `src/`. It started at 18 pinned with `admin` lowest at 77.93%.
 *
 * `scripts` joined the gate on 2026-10-01 as one more unit, measured for the first time.
 *
 * `jobs` was pinned on 2026-10-27 by the runtime (Bun 1.4.4 counts fewer functions under
 * `--coverage`) and unpinned on 2026-11-03 by tests: 98.56% / 95.29%.
 *
 * A new entry here is a regression that someone chose not to fix yet, and it needs the reason
 * written in `why`. Re-measure with `bun run scripts/coverage-gate.ts --all --json`.
 */
export const COVERAGE_PINS: Readonly<Record<string, CoveragePin>> = {
  cli: {
    lines: 95,
    funcs: 94.3,
    why:
      'Cut into two runners on 2026-11-17 (`scripts/lib/coverage-parts.ts`, ' +
      'docs/history/ci-split.md): lines fold exactly, functions only as each file’s best part — ' +
      'Bun’s lcov counts functions and names none, so the fold is a LOWER bound, never over the ' +
      'truth. One run read 96.59% / 95.23% (CI run 44167916553); the weight-band fold of the same ' +
      'tree reads 96.61% / 94.88%: 34 functions only a heavy suite reaches, in files a light test ' +
      'also loads (db-diagnostics.ts 4, verify-checks.ts 3, verify-skip-reason.ts 3, …). Lines ' +
      'stay at the bar; functions are held at 94.5, 0.38 under the fold (one run cleared 95% by ' +
      '0.23). ' +
      'Deleted when the fold clears 95.5% (X_COVERAGE_PIN_STALE says so): a unit test beside each ' +
      'of those functions, or a Bun that writes FN: records. ' +
      'Functions 94.5 -> 94.3 on next, 2026-12-07: main merged into the major-32 lane reads ' +
      '96.15% / 94.31% (`coverage-gate.ts --package cli`), each lane alone at or over 94.5 — ' +
      "main's verify planner and next's strict gate each add functions only a spawned `x` " +
      'reaches (cmd-heavy.ts 0 of 8 in-process). Back to 94.5 with unit tests beside them.',
  },
  scripts: {
    lines: 86,
    funcs: 91,
    why:
      'First measurement, 2026-10-01: 80.35% lines / 88.21% functions over 139 files, a file no ' +
      "test loads counted at 0%. What is uncovered is each script's `import.meta.main` block " +
      '(argv, report, exit — release.ts 171 lines, trust-publishers.ts 130, new-package.ts 119, ' +
      'side-effects.ts 102) and seven entry points nothing imports (setup.ts, ' +
      'list-workspaces.ts, the four bench/restart-bench*.ts, lib/guard-preload.ts). Closed by ' +
      "moving each main block's logic into an exported function its test calls; the pin rises " +
      'with every script that does. 2026-10-04: 82.74% / 89.52% after slice 14a. 2026-10-06: ' +
      '83.81% / 90.55% (CI) after sweep 11b: the guards it tightened each gained fixture tests. ' +
      '2026-10-27, Bun 1.4.4: 83.28% / 89.48%, functions 90 -> 89 with no test or source ' +
      'changed — over the same files lcov counts 202 uncovered functions on both, of 2657 on ' +
      '1.4.3 and 2397 on 1.4.4.' +
      ' Raised 83/89 -> 84/90 in plan 101b sweep 8b (measured 84.77% / 90.61%): the health rules, ratchet mains and pin-edit writer are now tested; the 95 bar still waits on the main-block extraction of release.ts, upgrade-fixtures-*, bench/* and trust-publishers.ts.' +
      " Raised 84/90 -> 86/91 at the 31.35.0 release (CI measured 86.43% / 91.5%): the error-reference split's reader, index generator and page writer arrived tested.",
  },
};

/**
 * Paths inside a package's `src/` that do not count toward its own coverage.
 *
 * `src/bin.ts` is an executable entry point — a shebang, a top-level `await` and a
 * `process.exit(code)`. Importing it from a test runs the CLI against the TEST RUNNER's own argv
 * (`bun test packages/cli` parses as `x test packages/cli`, spawning a nested suite) and then
 * kills the runner. Everything it does lives in `dispatch.ts`, which is covered.
 *
 * `src/preload.ts` is the bunfig preload. The runner loads it once per process before any test
 * file, so it is never imported BY a test and cannot appear in a report a test produced.
 *
 * A `type-pins` module exists to fail `tsc`, not to run: it asserts type-level facts a test file
 * could never check, because `tsconfig.json` excludes test files from the build and a type
 * assertion written in one is never read by the compiler. `x verify`'s `typecheck` step is its
 * gate, and the only one that can be.
 *
 * `icons/glyphs/` is 23,073 lines of GENERATED data — `build-icons.ts` writes one namespace per
 * Lucide glyph, each an array literal. Counting them measures the generator's output volume, not
 * the package's tested surface: they would move `@ultimat3/ui`'s denominator by an order of
 * magnitude while saying nothing about whether a component works.
 */
export const COVERAGE_EXCLUDED = [
  '/icons/glyphs/',
  '/src/bin.ts',
  '/src/preload.ts',
  '/type-pins.',
] as const;

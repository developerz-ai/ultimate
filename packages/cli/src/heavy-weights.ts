// What each heavy command reserves: its MEASURED peak, whole process tree, rounded up to 64 MB. A
// weight is a claim the ledger's bound rests on, so each carries the command that re-reads it, run
// on a clean `git archive` snapshot through `bun run scripts/heavy-peak.ts -- <command>`. Measured
// 2026-11-18 (8 cores / 31 GB, Bun 1.4.4, TS 7.0.2, 4 threads), the typecheck build 2026-11-29.

import { PARENT_RESERVE_BYTES, WORKER_BYTES } from './test-workers';

const MIB = 2 ** 20;

/**
 * How many projects `tsc -b` builds at once. Each concurrent builder holds a whole program, so the
 * width is the compiler's memory. Cold over this repository's 32 projects, 12 cores / 45 GB, Bun
 * 1.4.4, TypeScript 7.0.2, box at load 30-50, `As of 2026-11-29` (max RSS, `/usr/bin/time -f %M`):
 *
 *   | flags                               | peak            | wall        |
 *   |-------------------------------------|-----------------|-------------|
 *   | default width, GOMAXPROCS=4         | 8,167 MB        | 224 s       |
 *   | default width, GOMAXPROCS=2         | 4,851 MB        | 158 s       |
 *   | default width, GOMAXPROCS unset     | 5,267 MB        | 157 s       |
 *   | default width, GOMEMLIMIT=2GiB      | 3,966 MB        | 172 s       |
 *   | `--checkers 1`, GOMAXPROCS=4        | 4,682 MB        | 89 s        |
 *   | `--builders 4`, GOMAXPROCS=4        | 6,042 MB        | 103 s       |
 *   | `--builders 2`, GOMAXPROCS=4 (x2)   | 3,419-4,136 MB  | 85-102 s    |
 *   | `--builders 2`, GOMAXPROCS unset    | 4,037 MB        | 74 s        |
 *   | `--builders 1`, GOMAXPROCS=4        | 3,238 MB        | 126 s       |
 *
 * The ledger hands tsc `GOMAXPROCS=<core cap>` (4 on a quiet box), the row that peaked highest:
 * 8.2 GB alone is past an 8 GB laptop, and inside a 10 GB cap it left the rest of the gate 1.8 GB.
 * Two builders cut it by half and are no slower — the default width only queued more programs in
 * memory; a soft `GOMEMLIMIT` bought less for more wall time (the GC thrashes at the live heap).
 */
export const TSC_BUILDERS = 2;

/** `tsc -b --builders 2` from cold, GOMAXPROCS=4: its highest reading, 4,251 MB (below), rounded up. */
export const TYPECHECK_BUILD_PEAK_MB = 4288;

/**
 * The heaviest compiler a host check starts: `tsc -p tsconfig.tests.json`, every test source as one
 * program. CI, five runs, `As of 2026-12-21`: 3,566-3,859 MB.
 */
export const CHECK_COMPILER_PEAK_MB = 3904;

/**
 * `tsc -p . --pretty false --noEmit` in `examples/dummy`, one program: 2,383 MB and 34 s from cold,
 * 978 MB and 12 s over the build info that run left (`As of 2026-12-25`). A gate runs either.
 */
export const TYPECHECK_APP_PEAK_MB = 2432;

/**
 * The narrower builds, for a limit two builders do not fit: `tsc -b --builders 2` under a 4 GB cap
 * was OOM-killed (exit 137). Same corpus, cold, GOMAXPROCS=4, 8 cores / 31 GB, the cgroup's own
 * `memory.peak`, `As of 2026-12-23`: two builders 4,251 MB in 54 s; one 3,217 MB in 57 s; one with
 * one checker 2,336 MB in 84 s. Widest first; each peak rounded up to 64 MB.
 */
const TYPECHECK_WIDTHS = [
  { flags: ['--builders', String(TSC_BUILDERS)], peakMb: TYPECHECK_BUILD_PEAK_MB },
  { flags: ['--builders', '1'], peakMb: 3264 },
  { flags: ['--builders', '1', '--checkers', '1'], peakMb: 2368 },
] as const;

/** The widest build whose measured peak `bytes` holds; the narrowest there is when none fits. */
export const typecheckWidthFlags = (bytes: number): readonly string[] =>
  (TYPECHECK_WIDTHS.find((width) => width.peakMb * MIB <= bytes) ?? TYPECHECK_WIDTHS[2]).flags;

/** `-b` walks every project of a monorepo; `-p .` is the one program of a scaffolded app. */
export const typecheckPeakMb = (argv: readonly string[]): number => {
  if (!argv.includes('-b')) return TYPECHECK_APP_PEAK_MB;
  const one = (flag: string): boolean => argv[argv.indexOf(flag) + 1] === '1';
  const [full, builder, checker] = TYPECHECK_WIDTHS;
  if (!one('--builders')) return full.peakMb;
  return one('--checkers') ? checker.peakMb : builder.peakMb;
};

/**
 * `biome check .` at this repository's root on four threads, whole-tree RSS, 8 cores / 31 GB,
 * `As of 2026-12-25`: 2,564 MB in 96 s. It grows with the tree: 2,072 MB on 2026-11-18. Two days
 * later `biome check packages` alone took 2,576 MB.
 */
export const LINT_PEAK_MB = 2624;

/**
 * One `bun test` worker: the planner's figure (`WORKER_BYTES`, with its table in `test-workers.ts`).
 * Re-read here: `bun test ./packages/core ./packages/schema ./packages/entity ./packages/action`,
 * one process tree, peaked at 1,229 MB. Under coverage no more: 98 files of `packages/cli` on four
 * workers, one tree with the parent, read 4,674 MB on 2026-12-27, where four are charged 5,824.
 */
export const TEST_WORKER_PEAK_MB = Math.ceil(WORKER_BYTES / MIB);

/** What a test run costs beside its workers (`PARENT_RESERVE_BYTES`, with its measurement). */
export const TEST_RUN_BASE_MB = Math.ceil(PARENT_RESERVE_BYTES / MIB);

/**
 * `x test e2e` in `examples/dummy`, app server and browser: 2,871 MB. That run ended red on the
 * snapshot, so the figure is a floor and this keeps a margin above it.
 */
export const E2E_LANE_PEAK_MB = 3072;

/**
 * The same step at this repository's root, the one place it overlaps `live` (`verify-e2e-lane.ts`):
 * files that boot apps, build them and run nested gates. CI, 34 runs, `As of 2026-12-21`:
 * 6,361-7,630 MB as an RSS SUM, which counts Chrome's shared pages once per process: an upper bound
 * to plan by, never a floor to refuse below. Its two heaviest files, `upgrade` and `six-deploys`,
 * read 3,951 MB so and ran under a real 4 GB cap at 1,816 MB charged, page cache apart.
 */
export const REPO_E2E_PEAK_MB = 7680;

/**
 * The `manifest` step at this repository's root, the gate's parent included: one `tsc` over every
 * test source beside the whole-tree reads. CI, five runs, `As of 2026-12-21`: 4,500-4,832 MB.
 */
export const MANIFEST_PEAK_MB = 4864;

/**
 * The gate's own process at its largest, with every in-process check (`boundaries`, `filesize`,
 * `package-shape`, `errors`) loaded: 934-995 MB on the same runs, so those four cost nothing more.
 */
export const GATE_PARENT_PEAK_MB = 1024;

/** At most this many selected files run free: a worker's own files never queue behind a gate. */
export const FREE_RUN_FILES = 3;

/** `x heavy run` with no `--mb`: an unknown command is assumed to cost a whole-repo typecheck. */
export const DEFAULT_RUN_MB = TYPECHECK_BUILD_PEAK_MB;

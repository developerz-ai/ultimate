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

/** `tsc -b --builders 2` from cold, GOMAXPROCS=4: the table's highest such row, rounded up. */
export const TYPECHECK_BUILD_PEAK_MB = 4160;

/** `tsc -p . --pretty false --noEmit` in `examples/dummy`, one program: 763 MB, 8 s. */
export const TYPECHECK_APP_PEAK_MB = 768;

/** `-b` walks every project of a monorepo; `-p .` is the one program of a scaffolded app. */
export const typecheckPeakMb = (argv: readonly string[]): number =>
  argv.includes('-b') ? TYPECHECK_BUILD_PEAK_MB : TYPECHECK_APP_PEAK_MB;

/** `biome check .` at this repository's root: 2,072 MB (1,855 in `examples/dummy`). */
export const LINT_PEAK_MB = 2112;

/**
 * One `bun test` worker: the planner's figure (`WORKER_BYTES`, with its table in `test-workers.ts`).
 * Re-read here: `bun test ./packages/core ./packages/schema ./packages/entity ./packages/action`,
 * one process tree, peaked at 1,229 MB.
 */
export const TEST_WORKER_PEAK_MB = Math.ceil(WORKER_BYTES / MIB);

/** What a test run costs beside its workers (`PARENT_RESERVE_BYTES`, with its measurement). */
export const TEST_RUN_BASE_MB = Math.ceil(PARENT_RESERVE_BYTES / MIB);

/**
 * `x test e2e` in `examples/dummy`, app server and browser: 2,871 MB. That run ended red on the
 * snapshot, so the figure is a floor and this keeps a margin above it.
 */
export const E2E_LANE_PEAK_MB = 3072;

/** At most this many selected files run free: a worker's own files never queue behind a gate. */
export const FREE_RUN_FILES = 3;

/** `x heavy run` with no `--mb`: an unknown command is assumed to cost a whole-repo typecheck. */
export const DEFAULT_RUN_MB = TYPECHECK_BUILD_PEAK_MB;

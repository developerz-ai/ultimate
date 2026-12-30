// The `bun test` that measures one unit's coverage, and why each flag of it is there. The run, the
// reading and the verdict are `scripts/coverage-gate.ts`'s.

// why: Bun ships no path joiner.
import { join } from 'node:path';
import { E2E_PATH_GLOBS } from '../../packages/cli/src/verify-tests';
import type { CoverageUnit } from './coverage-units';

export const coverageJUnitPath = (dir: string): string => join(dir, 'junit.xml');

/**
 * The `bun test` one unit is measured by. One worker is the command this gate always ran: ONE
 * process, every file sharing it. More is `--parallel=<n>`, which implies `--isolate`: n processes,
 * every FILE in a fresh global, the way `x verify`'s `unit` step already runs every one of them —
 * and Bun folds the coverage of every file and worker into one lcov by FUNCTION IDENTITY, which
 * this gate cannot do itself (its lcov carries counts, no `FN:` lines).
 * `coverage-gate-parallel.test.ts` holds that premise against the real `bun`.
 *
 * Measured 2026-11-05, Bun 1.4.4, one process against isolated workers on the same tree, same
 * denominators: `cli` 96.54% / 95.51% one process, 96.51% / 95.50% on four; `scripts`, `core`,
 * `db`, `testing`, `admin`, `http`, `ai`, `action`, `auth`, `scraping`, `entity`, `jobs`
 * identical to the hundredth. Lower, and the same at 1, 2 and 4 workers: `render` functions
 * 97.12% → 96.87% (`registry.ts`), `ui` 97.45% → 97.34% — functions reached only through state
 * an EARLIER file left in the one process, which no test of their own calls. A number that
 * depends on which file ran first is not one this gate should report. (`render` and `ui` stay one
 * process under `FILES_PER_WORKER` today; the number is what they would read widened.)
 *
 * Isolated and not `--no-isolate`, which costs a third less CPU: with files sharing a worker's
 * registry, WHICH files share one is decided by the clock, and two suites green in one process
 * went red that way, every run (`entity`'s `test-driver.test.ts`, `cli`'s
 * `unscanned-admin.test.ts`) — a failure a rerun can move is a flake this gate would mint.
 * `--isolate` alone was refused on 2026-09-05 because Bun's lcov then kept the last file's record,
 * not the union (`packages/admin` 92.04% against 99.73%); Bun 1.4.4 unions them, and the premise
 * test above fails if a Bun stops.
 *
 * Every e2e path is left out (`E2E_PATH_GLOBS`, the one definition the e2e step selects by). An
 * e2e suite drives a built app through a browser and child processes, which no in-process lcov
 * sees, and it already runs in its own gate step: here it was `cli`'s long pole twice over.
 * Measured 2026-11-09, one tree, four workers: `cli` 285 s → 195 s, 96.15/95.46 → 96.14/95.42;
 * the five other units carrying e2e suites unmoved against their bars. Contract, live and job
 * suites stay in: `jobs` is measured by its job suites, and without them read 92.13/91.22.
 *
 * `timings` is what each file takes, in Bun's own form: the workers start with the slowest, where
 * they went by name and `cli#1/4` ended on 72 s of `runtime-queue-replaced.test.ts` alone. A widened
 * unit only: isolated files read the same in any order, and one process's do not (above).
 */
export function testCommand(
  unit: CoverageUnit,
  dir: string,
  workers: number,
  {
    files,
    timings,
  }: {
    readonly files?: readonly string[] | undefined;
    readonly timings?: string | undefined;
  } = {},
): readonly string[] {
  const wide =
    workers > 1
      ? [
          `--parallel=${String(workers)}`,
          ...(timings === undefined ? [] : [`--timings=${timings}`]),
        ]
      : [];
  return [
    'bun',
    'test',
    '--coverage',
    '--coverage-reporter=lcov',
    `--coverage-dir=${dir}`,
    '--reporter=junit',
    `--reporter-outfile=${coverageJUnitPath(dir)}`,
    '--reporter-junit-suites=flat',
    ...wide,
    ...E2E_PATH_GLOBS.map((glob) => `--path-ignore-patterns=${glob}`),
    // A part names its files, each `./`-prefixed: a bare path is a substring filter to `bun test`.
    ...(files === undefined ? [unit.test] : files.map((file) => `./${file}`)),
  ];
}

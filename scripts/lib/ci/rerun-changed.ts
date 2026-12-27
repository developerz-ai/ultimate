#!/usr/bin/env bun
// The test files ci.yml's `flaky` job reruns, and how often: every one a pull request changed, of
// the suites the gate's unit parts run, as `./`-anchored paths. None is left out: a file costs what
// it was measured at, and when time is short the dear ones run twice and the cheap ones five times.
// Selection only: the job runs `bun test`, and any of the runs failing is its red.
//
//   bun run scripts/lib/ci/rerun-changed.ts <file-of-changed-paths> [--json]

// why: Bun ships no synchronous existence check for a path; `Bun.file().exists()` is async.
import { existsSync } from 'node:fs';
import { isIgnoredTestPath } from '../../../packages/cli/src/test-ignores';
import { costBy, readTimings, type Timings } from '../../../packages/cli/src/verify-shard';
import { ownerOf } from '../../../packages/cli/src/verify-tests';
import { parseChangedFiles } from '../../ci-changes';
import { parseScriptArgs } from '../args';
import { report } from '../log';
import { WEIGHTS_FILE } from './test-weights';

/** Runs of a changed file when time allows: a flake that fails one run in three is missed by five 13% of the time. */
export const RERUN_MOST = 5;

/**
 * Runs every changed file gets: what a test leaves in a loaded module (a registry, a cache, a `Set` of
 * what was logged) is there from the second on. A global or an env value is not: the preload puts
 * those back between runs, so they reach no other test either.
 */
export const RERUN_LEAST = 2;

/** How long the runs may take, by the estimate, before a file gets fewer than `RERUN_MOST`. */
export const RERUN_WALL_MS = 240_000;

/** Files the runner gets through at a time: 220 s of them took 82.6 s (job 160393026671). */
const AT_ONCE = 2.6;

/**
 * The suites the gate's `unit-N` parts run, beside the one Postgres the job starts. `live`, `e2e`
 * and `eval` need servers, a browser or a recording this job does not start: a skip is no rerun.
 */
const RERUN_SUITES: readonly string[] = ['unit', 'contract', 'job'];

const TEST_FILE = /\.test\.tsx?$/;

/** The changed paths worth rerunning, posix, anchored, sorted, once each. */
export function rerunPaths(
  changed: readonly string[],
  exists: (path: string) => boolean,
): readonly string[] {
  const kept = changed
    .map((path) => path.replace(/\r$/, '').split('\\').join('/'))
    .filter(
      (path) =>
        TEST_FILE.test(path) &&
        !isIgnoredTestPath(path) &&
        RERUN_SUITES.includes(ownerOf(path)) &&
        exists(path),
    );
  return [...new Set(kept)].sort().map((path) => `./${path}`);
}

/** Files that run equally often, so one `bun test --rerun-each <times>` answers for them. */
export interface RerunGroup {
  readonly times: number;
  readonly paths: readonly string[];
}

export interface RerunPlan {
  /** Most runs first. Each path is in exactly one. */
  readonly groups: readonly RerunGroup[];
  readonly estimateMs: number;
}

/**
 * How often each path runs: `RERUN_LEAST` times whatever it costs, and up to `RERUN_MOST` while the
 * whole stays inside `RERUN_WALL_MS`, the cheapest first, so most files get all five. One file's
 * runs follow each other in one process, so a group lasts at least as long as its dearest file.
 *
 * Sorted by cost, a group is a stretch of files: its total is one subtraction and its dearest is its
 * last. So each count, from the most, takes the longest stretch that fits with all after it at the
 * least, and every end is asked: two dear files fit together where the one would not fit alone.
 */
export function rerunPlan(paths: readonly string[], timings: Timings): RerunPlan {
  const files = paths.map((path) => path.replace(/^\.\//, ''));
  const byCost = files
    .map(costBy(files, timings))
    .map((ms, at) => ({ ms, at }))
    .sort((a, b) => a.ms - b.ms);
  const before = [0];
  for (const { ms } of byCost) before.push((before.at(-1) ?? 0) + ms);
  /** What the files `from` up to `to` take together, run `times` each. */
  const lasts = (times: number, from: number, to: number): number =>
    from === to
      ? 0
      : times *
        Math.max(((before[to] ?? 0) - (before[from] ?? 0)) / AT_ONCE, byCost[to - 1]?.ms ?? 0);
  const all = byCost.length;
  const runs = new Map<number, number>();
  let estimateMs = 0;
  let from = 0;
  // Too long at the least already: nothing is raised, and all of it runs.
  const most = lasts(RERUN_LEAST, 0, all) > RERUN_WALL_MS ? RERUN_LEAST : RERUN_MOST;
  for (let times = most; times >= RERUN_LEAST && from < all; times -= 1) {
    let to = all;
    const whole = (): number => estimateMs + lasts(times, from, to) + lasts(RERUN_LEAST, to, all);
    while (times > RERUN_LEAST && to > from && whole() > RERUN_WALL_MS) to -= 1;
    estimateMs += lasts(times, from, to);
    for (const { at } of byCost.slice(from, to)) runs.set(at, times);
    from = to;
  }
  const groups: RerunGroup[] = [];
  for (let times = RERUN_MOST; times >= RERUN_LEAST; times -= 1) {
    const some = paths.filter((_, at) => runs.get(at) === times);
    if (some.length > 0) groups.push({ times, paths: some });
  }
  return { groups, estimateMs: Math.round(estimateMs) };
}

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  const list = args.positionals[0];
  const file = list === undefined ? undefined : Bun.file(list);
  const text = file !== undefined && (await file.exists()) ? await file.text() : undefined;
  const paths = rerunPaths(parseChangedFiles(text), (path) => existsSync(path));
  const { groups, estimateMs } = rerunPlan(paths, await readTimings(WEIGHTS_FILE));
  const often = groups.map(
    (one) => `${String(one.paths.length)} of them ${String(one.times)} times`,
  );
  report(
    {
      ok: true,
      script: 'rerun-changed',
      summary:
        paths.length === 0
          ? 'no changed test file of the unit parts'
          : `${String(paths.length)} changed test file(s), ${often.join(', ')}: about ${String(Math.ceil(estimateMs / 1000))} s`,
      data: { files: paths.length, estimateMs, groups: groups.map((one) => ({ ...one })) },
      lines: groups.flatMap((one) => one.paths.map((path) => `${String(one.times)}x ${path}`)),
    },
    args.json,
  );
}

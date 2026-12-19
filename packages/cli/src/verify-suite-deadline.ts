// A suite step's deadline as a function of the suite: from the last run's per-file timings
// (`.x/test-timings.json`) when they cover most of the step's files, from the file count when they
// do not, and capped so no deadline outlives the CI job it is meant to name a hang inside.
//
// Why not a constant: the fixed 480 s killed a 1,336 s unit run whose every test was green, and
// the app's only way out was to shard it by hand.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { TestType } from '@ultimat3/testing';
import { TEST_TYPES } from '@ultimat3/testing';
import { TEST_TIMINGS_FILE } from './test-shards';
import { loadTimings } from './test-timings';
import { SUITE_DEADLINE_CEILING_MS, SUITE_STEP_TIMEOUT_MS } from './verify-step-deadline';
import type { FileSelecting } from './verify-tests';
import { stepTestFiles } from './verify-tests';

export { SUITE_DEADLINE_CEILING_MS } from './verify-step-deadline';

/** A first run's unit of growth: the fixed suite number per this many files. */
export const FILES_PER_SUITE_SPAN = 400;

/** Headroom over the measured tail: a loaded machine runs the same files slower than last time. */
export const MEASURED_SLACK = 1.5;

/** A suite step's deadline before any override or pace, and whether timings measured it. */
export interface SuiteDeadline {
  readonly ms: number;
  readonly measured: boolean;
}

/** Nearest-rank 95th percentile; `0` for none. */
export const percentile95 = (values: readonly number[]): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
};

/**
 * The share of a step's files the cache must time before its p95 stands for the rest: one 5 ms
 * entry among 2,000 files is a sample of nothing, and sized the suite at the 480 s floor.
 */
export const MEASURED_COVERAGE = 0.8;

/** The class number per 400 files, the sizing a suite gets until the cache knows most of it. */
const byCount = (files: number): SuiteDeadline => {
  const spans = Math.max(1, Math.ceil(files / FILES_PER_SUITE_SPAN));
  return {
    ms: Math.min(SUITE_DEADLINE_CEILING_MS, SUITE_STEP_TIMEOUT_MS * spans),
    measured: false,
  };
};

/**
 * `min(ceiling, max(files × p95, serial sum) × 1.5)` over the timings the last run left for THIS
 * step's files, the untimed rest counted at the same p95, once they cover `MEASURED_COVERAGE` of
 * the files — the sum so a slow file above the p95 is never sized out; with
 * fewer, `min(ceiling, 480 s × ceil(files / 400))`. The p95 and not the mean: a suite's slow tail
 * is what a deadline has to cover, and files × p95 is the serial bound, which keeps the number
 * honest on a machine narrower than the one that measured it. A tail under 480 s answers the
 * 480 s floor UNMEASURED: the floor is the class number, so the machine's pace still stretches it.
 */
export function suiteDeadline(input: {
  readonly files: number;
  readonly perFileMs: readonly number[];
}): SuiteDeadline {
  if (input.perFileMs.length < input.files * MEASURED_COVERAGE) return byCount(input.files);
  const p95 = percentile95(input.perFileMs);
  // The serial sum too: a few known-slow files under 5 % of the suite sit above the p95, and
  // `files × p95` alone sized them out of the deadline (20 files at 30 s among 480 at 100 ms).
  const untimed = Math.max(0, input.files - input.perFileMs.length);
  const serial = input.perFileMs.reduce((sum, ms) => sum + ms, 0) + untimed * p95;
  const tail = Math.round(Math.max(input.files * p95, serial) * MEASURED_SLACK);
  if (tail <= SUITE_STEP_TIMEOUT_MS) return { ms: SUITE_STEP_TIMEOUT_MS, measured: false };
  return { ms: Math.min(SUITE_DEADLINE_CEILING_MS, tail), measured: true };
}

/** The deadline for a step running `files` (root-relative, as discovered), from the cache at `root`. */
export async function suiteDeadlineFrom(
  root: string,
  files: readonly string[],
): Promise<SuiteDeadline> {
  const timings = await loadTimings(join(root, TEST_TIMINGS_FILE));
  const perFileMs = files.flatMap((file) => {
    const ms = Object.hasOwn(timings, file) ? timings[file] : undefined;
    return ms === undefined ? [] : [ms];
  });
  return suiteDeadline({ files: files.length, perFileMs });
}

const isSuite = (step: string): step is TestType =>
  (TEST_TYPES as readonly string[]).includes(step);

/**
 * A suite step's own number, sized from the files it RUNS (`--changed`, `--shard`), or `undefined`
 * for a check step — and for a suite whose files cannot be listed, which then runs under the class
 * number rather than failing before it starts.
 */
export async function suiteStepDeadline(
  ctx: FileSelecting,
  step: string,
): Promise<SuiteDeadline | undefined> {
  if (!isSuite(step)) return undefined;
  try {
    return await suiteDeadlineFrom(ctx.root, await stepTestFiles(ctx, step));
  } catch {
    return undefined;
  }
}

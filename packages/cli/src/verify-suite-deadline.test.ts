// A suite step's deadline grows with the suite it runs: the last run's per-file p95 when the timings
// cache knows the files, the file count alone on a first run, and never past the ceiling.

import { afterEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove.
import { tmpdir } from 'node:os'; // why: Bun exposes no tmpdir().
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { TEST_TIMINGS_FILE } from './test-shards';
import { SUITE_STEP_TIMEOUT_MS, stepDeadline } from './verify-step-deadline';
import {
  percentile95,
  SUITE_DEADLINE_CEILING_MS,
  suiteDeadline,
  suiteDeadlineFrom,
  suiteStepDeadline,
} from './verify-suite-deadline';
import { resetTestDiscovery } from './verify-tests';

const corpus = (n: number): readonly string[] =>
  Array.from({ length: n }, (_, at) => `src/f${String(at)}.test.ts`);

describe('unit · suiteDeadline', () => {
  test('a first run of 2,000 files gets 480 s per 400 files, well past the fixed 480 s', () => {
    expect(suiteDeadline({ files: 2_000, perFileMs: [] })).toEqual({
      ms: SUITE_STEP_TIMEOUT_MS * 5,
      measured: false,
    });
  });

  test('a first run of a few files keeps the 480 s floor', () => {
    expect(suiteDeadline({ files: 12, perFileMs: [] }).ms).toBe(SUITE_STEP_TIMEOUT_MS);
  });

  test('100,000 files are capped at the 45-minute ceiling, first run or measured', () => {
    expect(suiteDeadline({ files: 100_000, perFileMs: [] }).ms).toBe(SUITE_DEADLINE_CEILING_MS);
    expect(suiteDeadline({ files: 100_000, perFileMs: [400, 500] }).ms).toBe(
      SUITE_DEADLINE_CEILING_MS,
    );
    expect(SUITE_DEADLINE_CEILING_MS).toBe(45 * 60_000);
  });

  test('measured: files × last-run p95 × 1.5, the slow tail and not the mean', () => {
    // 1,800 fast files and 200 slow: p95 is the slow file, so 2,000 × 600 ms × 1.5 = 1,800 s.
    const perFileMs = [...Array.from({ length: 1_800 }, () => 10), ...Array(200).fill(600)];
    expect(suiteDeadline({ files: 2_000, perFileMs })).toEqual({ ms: 1_800_000, measured: true });
  });

  test('the untimed fifth of a suite is extrapolated at the timed p95', () => {
    // 1,600 of 2,000 timed at 600 ms: the other 400 count at 600 ms too.
    const perFileMs = Array(1_600).fill(600);
    expect(suiteDeadline({ files: 2_000, perFileMs })).toEqual({ ms: 1_800_000, measured: true });
  });

  test('a few known-slow files below the p95 still count: the serial sum is a floor of the tail', () => {
    // 480 files at 100 ms and 20 at 30 s run 648 s serially; files × p95 (100 ms) said 75 s.
    const perFileMs = [...Array(480).fill(100), ...Array(20).fill(30_000)];
    expect(suiteDeadline({ files: 500, perFileMs })).toEqual({ ms: 972_000, measured: true });
    // 1,999 fast files and one 600 s file: the one file is in the estimate, not dropped as an outlier.
    const oneSlow = [...Array(1_999).fill(50), 600_000];
    expect(suiteDeadline({ files: 2_000, perFileMs: oneSlow })).toEqual({
      ms: Math.round((1_999 * 50 + 600_000) * 1.5),
      measured: true,
    });
  });

  test('a handful of timed files is no measurement: one 5 ms entry of 2,000 sizes by count', () => {
    expect(suiteDeadline({ files: 2_000, perFileMs: [5] })).toEqual({
      ms: SUITE_STEP_TIMEOUT_MS * 5,
      measured: false,
    });
  });

  // The floor is the class number, not this machine's measurement, so the pace still stretches it:
  // a measured tail under 480 s handed a 3x-loaded box 480 s instead of 1,440 s (#1416).
  test('measured below the floor keeps 480 s, unmeasured, so the pace stretches it', () => {
    const suite = suiteDeadline({ files: 40, perFileMs: Array(40).fill(1_000) });
    expect(suite).toEqual({ ms: SUITE_STEP_TIMEOUT_MS, measured: false });
    expect(stepDeadline('unit', [], 3, suite)).toEqual({
      ms: SUITE_STEP_TIMEOUT_MS * 3,
      declaredMs: SUITE_STEP_TIMEOUT_MS,
      pace: 3,
    });
  });

  test('p95 is nearest-rank over the values given', () => {
    expect(percentile95([])).toBe(0);
    expect(percentile95([7])).toBe(7);
    expect(percentile95(Array.from({ length: 100 }, (_, at) => at + 1))).toBe(95);
  });
});

describe('unit · suiteDeadlineFrom reads the timings cache', () => {
  const root = join(tmpdir(), `x-suite-deadline-${String(process.pid)}`);
  afterEach(() => rm(root, { recursive: true, force: true }));

  test('no cache is a first run; a cache naming the files is measured, others ignored', async () => {
    const files = corpus(2_000);
    expect((await suiteDeadlineFrom(root, files)).measured).toBe(false);
    const timed = Object.fromEntries(files.slice(0, 1_600).map((path) => [path, 300]));
    await Bun.write(
      join(root, TEST_TIMINGS_FILE),
      JSON.stringify({ version: 1, files: { ...timed, 'elsewhere.test.ts': 9_999_999 } }),
    );
    // 2,000 × 300 ms × 1.5 = 900 s; the file outside the step's list does not count.
    expect(await suiteDeadlineFrom(root, files)).toEqual({ ms: 900_000, measured: true });
  });
});

describe('unit · suiteStepDeadline sizes the step by its own discovered files', () => {
  const root = join(tmpdir(), `x-suite-step-${String(process.pid)}`);
  afterEach(async () => {
    resetTestDiscovery();
    await rm(root, { recursive: true, force: true });
  });

  test('a check step has none; a unit suite is sized by its files and their timings', async () => {
    await Bun.write(join(root, 'src/a.test.ts'), '');
    await Bun.write(join(root, 'src/b.contract.test.ts'), '');
    expect(await suiteStepDeadline({ root }, 'lint')).toBeUndefined();
    expect(await suiteStepDeadline({ root }, 'unit')).toEqual({
      ms: SUITE_STEP_TIMEOUT_MS,
      measured: false,
    });
    resetTestDiscovery();
    // The contract file's timing is not the unit step's: only src/a.test.ts is measured.
    await Bun.write(
      join(root, TEST_TIMINGS_FILE),
      JSON.stringify({ files: { 'src/a.test.ts': 400_000, 'src/b.contract.test.ts': 9_999_999 } }),
    );
    // 1 × 400 s × 1.5 = 600 s: the contract file's 9,999 s would have hit the ceiling.
    expect(await suiteStepDeadline({ root }, 'unit')).toEqual({ ms: 600_000, measured: true });
  });

  test('a --shard slice is sized by the files it runs, not the whole suite', async () => {
    // 2,000 unit files: 40 min cold for the suite, 16 min for the 500 a 1/4 shard runs.
    for (let n = 0; n < 2_000; n += 1) await Bun.write(join(root, `src/f${String(n)}.test.ts`), '');
    expect(await suiteStepDeadline({ root }, 'unit')).toEqual({
      ms: SUITE_STEP_TIMEOUT_MS * 5,
      measured: false,
    });
    const shard = { index: 1, total: 4 };
    expect(await suiteStepDeadline({ root, shard }, 'unit')).toEqual({
      ms: SUITE_STEP_TIMEOUT_MS * 2,
      measured: false,
    });
  });
});

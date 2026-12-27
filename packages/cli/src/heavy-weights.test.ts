// A weight is a promise to the ledger and to the width picker: never below the highest reading
// recorded for its command, or a run is let in where it was measured not to fit.

import { describe, expect, test } from 'bun:test';
import {
  LINT_PEAK_MB,
  TEST_RUN_BASE_MB,
  TEST_WORKER_PEAK_MB,
  TSC_BUILDERS,
  TYPECHECK_BUILD_PEAK_MB,
  typecheckPeakMb,
  typecheckWidthFlags,
} from './heavy-weights';

const MIB = 2 ** 20;
/** `tsc -b --builders 2`, the cgroup's own `memory.peak`, `As of 2026-12-23`. */
const TWO_BUILDERS_READ_MB = 4251;
/** `tsc -p .` in `examples/dummy` with no build info, whole-tree RSS, `As of 2026-12-25`. */
const APP_FROM_COLD_READ_MB = 2383;
/** `biome check packages` here, four threads, whole-tree RSS, `As of 2026-12-27`; `.` read 2,564. */
const LINT_READ_MB = 2576;
/** One coverage part of `packages/cli`, 98 files on four workers, whole-tree RSS, `As of 2026-12-27`. */
const COVERAGE_PART_READ_MB = 4674;

describe('unit · heavy weights', () => {
  test('two builders are charged, and run, at no less than their highest reading', () => {
    const full = ['--builders', String(TSC_BUILDERS)];
    expect(typecheckWidthFlags((TWO_BUILDERS_READ_MB - 1) * MIB)).toEqual(['--builders', '1']);
    expect(typecheckWidthFlags(TYPECHECK_BUILD_PEAK_MB * MIB)).toEqual(full);
    expect(typecheckPeakMb(['tsc', '-b', ...full])).toBeGreaterThanOrEqual(TWO_BUILDERS_READ_MB);
  });

  test("an app's typecheck is charged what it takes with no build info to start from", () => {
    expect(typecheckPeakMb(['tsc', '-p', '.'])).toBeGreaterThanOrEqual(APP_FROM_COLD_READ_MB);
  });

  test('four workers under coverage are charged no less than the part that was read', () => {
    expect(TEST_RUN_BASE_MB + 4 * TEST_WORKER_PEAK_MB).toBeGreaterThanOrEqual(
      COVERAGE_PART_READ_MB,
    );
  });

  test('the lint step is charged no less than its highest reading', () => {
    expect(LINT_PEAK_MB).toBeGreaterThanOrEqual(LINT_READ_MB);
  });
});

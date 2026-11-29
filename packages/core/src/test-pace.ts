// How much slower this machine runs than the one a test's deadline was measured on: `x verify`
// measures it (`packages/cli/src/verify-pace.ts`) and passes it as `ULTIMATE_TEST_PACE`. On core's
// own subpath so a test in any tier reads one number: `@ultimat3/core/test-pace` is its one import.

import { registerErrorCodes } from './error-codes';
import { UltimateError } from './errors';

// Registered HERE, not in `core-error-codes.ts`: that table rides every browser page, and a test's
// pace is never read there (axiom 6).
registerErrorCodes(
  { X_TEST_PACE_INVALID: { title: 'ULTIMATE_TEST_PACE is not a number at or above 1' } },
  { owner: 'framework' },
);

/** Set by `x verify` on each test run it starts. Absent — a hand-run `bun test` — is pace 1. */
export const TEST_PACE_ENV = 'ULTIMATE_TEST_PACE';

/** A pace that does not parse, or one below 1: a machine is never read as faster than the bound. */
export class TestPaceInvalidError extends UltimateError {
  constructor(value: string) {
    super({
      code: 'X_TEST_PACE_INVALID',
      cause: `${TEST_PACE_ENV}=${JSON.stringify(value)} is not a number at or above 1`,
      fix: `env -u ${TEST_PACE_ENV} bun test <file>   # the gate measures the pace and sets it on each test run itself; unset is pace 1`,
    });
  }
}

/** The pace this process was started at. */
export function testPace(env: Readonly<Record<string, string | undefined>> = Bun.env): number {
  const raw = env[TEST_PACE_ENV];
  if (raw === undefined || raw.trim() === '') return 1;
  const pace = Number(raw);
  if (!Number.isFinite(pace) || pace < 1) throw new TestPaceInvalidError(raw);
  return pace;
}

/**
 * A declared test deadline at this machine's pace: `test(name, body, paced(90_000))`. The number
 * stays the one measured on a fast machine; only a slower one stretches it.
 */
export const paced = (ms: number, env?: Readonly<Record<string, string | undefined>>): number =>
  Math.round(ms * testPace(env));

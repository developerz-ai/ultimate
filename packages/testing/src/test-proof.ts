// Single responsibility: the ONE switch for a green test that proved nothing, or less than it reads
// as. `'warn'` keeps the run green and says so, loudly; `'strict'` makes it the failure it is.
//
// The cases: a run that ended before its summary, an `evalTest` with nothing to judge, a job driver
// that breaks a rule `jobDriverConformance` gained in a minor, a step name `toEmitSteps` took twice.
// An environment variable and not a setter: `x verify` judges the first in a process of its own,
// where no test preload runs. No import: `quiet-logs.ts` may load this before `@ultimat3/core`.

export type TestProof = 'warn' | 'strict';

/**
 * `'warn'` through 33.x: `'strict'` turns an app's green gate red, which waits for the major
 * (`wiki/Stability.md`). On `next` this constant becomes `'strict'` and nothing else moves.
 */
export const DEFAULT_TEST_PROOF: TestProof = 'warn';

/** Read by the test processes and by the `x verify` / `x test` that started them. */
export const TEST_PROOF_ENV = 'ULTIMATE_TEST_PROOF';

type Env = Readonly<Record<string, string | undefined>>;

/** Whether `env` asks for the failure itself. Neither word is the default: a typo weakens nothing. */
export function isStrictProof(env: Env = process.env): boolean {
  const asked = env[TEST_PROOF_ENV];
  return (asked === 'warn' || asked === 'strict' ? asked : DEFAULT_TEST_PROOF) === 'strict';
}

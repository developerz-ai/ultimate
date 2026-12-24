// `evalTest`'s judgement: every case run, scored, and held to the threshold. Beside the registrar so
// a refusal is a value a test can read rather than a failing test.

import { assert, describeValue } from '@ultimat3/core';
import { TestEvalThresholdError } from './errors';
import { isStrictProof } from './test-proof';
import type { EvalOptions } from './test-types';
import type { WarnTest } from './test-warning';
import { warnTest } from './test-warning';

/** `a=0.40`, or what came back in place of a score. */
const scoredAs = (name: string, score: unknown): string =>
  typeof score === 'number' && Number.isFinite(score)
    ? `${name}=${score.toFixed(2)}`
    : `${name}=${describeValue(score)} (not a number from 0 to 1)`;

/** How a judgement that rests on nothing is reported. */
export interface EvalProof {
  /** Absent asks `isStrictProof()`. */
  readonly strict?: boolean;
  readonly warn?: WarnTest;
}

/**
 * Passes only on evidence. `NaN < threshold` is false whichever side is `NaN`, and a list with no
 * case has no failing one, so each of those three was a green eval that judged nothing. Strict, each
 * is red; under `ULTIMATE_TEST_PROOF=warn` it is said instead (`test-proof.ts`). A number below the
 * threshold is red either way.
 */
export async function judgeEval<TInput, TOutput>(
  name: string,
  options: Pick<EvalOptions<TInput, TOutput>, 'threshold' | 'cases' | 'run'>,
  { strict = isStrictProof(), warn = warnTest }: EvalProof = {},
): Promise<void> {
  const { threshold, cases } = options;
  const required = (held: boolean, cause: string, fix: string): void => {
    if (strict) assert(held, cause, fix);
    else if (!held) warn({ cause, fix });
  };
  const heldTo = Number.isFinite(threshold);
  required(
    heldTo,
    `evalTest('${name}') has a threshold of ${describeValue(threshold)}, so no score can be below it`,
    `evalTest('${name}', { threshold: 0.8, … })   # a number from 0 to 1, in the file that declares it`,
  );
  required(
    cases.length > 0,
    `evalTest('${name}') has no cases, so nothing was run and nothing was scored`,
    `evalTest('${name}', { cases: [{ name: 'refund', input: …, score: (output) => … }], … })   # a list read from a file came back empty`,
  );
  const failures: string[] = [];
  const unscored: string[] = [];
  for (const testCase of cases) {
    const score: unknown = await testCase.score(await options.run(testCase.input));
    const isNumber = typeof score === 'number' && Number.isFinite(score);
    if (isNumber ? score < threshold : strict) failures.push(scoredAs(testCase.name, score));
    else if (!isNumber) unscored.push(scoredAs(testCase.name, score));
  }
  if (failures.length > 0) {
    throw new TestEvalThresholdError({ name, threshold, detail: failures.join(', ') });
  }
  if (unscored.length > 0) {
    warn({
      cause: `evalTest('${name}') passed on a score that is no number, which is below no threshold: ${unscored.join(', ')}`,
      fix: `score: (output) => (output.includes('refund') ? 1 : 0)   # a finite number from 0 to 1, in each case named`,
    });
  }
}

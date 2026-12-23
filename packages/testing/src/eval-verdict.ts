// `evalTest`'s judgement: every case run, scored, and held to the threshold. Beside the registrar so
// a refusal is a value a test can read rather than a failing test.

import { assert, describeValue } from '@ultimat3/core';
import { TestEvalThresholdError } from './errors';
import type { EvalOptions } from './test-types';

/** `a=0.40`, or what came back in place of a score. */
const scoredAs = (name: string, score: unknown): string =>
  typeof score === 'number' && Number.isFinite(score)
    ? `${name}=${score.toFixed(2)}`
    : `${name}=${describeValue(score)} (not a number from 0 to 1)`;

/**
 * Passes only on evidence. `NaN < threshold` is false whichever side is `NaN`, and a list with no
 * case has no failing one, so each of those three was a green eval that judged nothing.
 */
export async function judgeEval<TInput, TOutput>(
  name: string,
  options: Pick<EvalOptions<TInput, TOutput>, 'threshold' | 'cases' | 'run'>,
): Promise<void> {
  const { threshold, cases } = options;
  assert(
    Number.isFinite(threshold),
    `evalTest('${name}') has a threshold of ${describeValue(threshold)}, so no score can be below it`,
    `evalTest('${name}', { threshold: 0.8, … })   # a number from 0 to 1, in the file that declares it`,
  );
  assert(
    cases.length > 0,
    `evalTest('${name}') has no cases, so nothing was run and nothing was scored`,
    `evalTest('${name}', { cases: [{ name: 'refund', input: …, score: (output) => … }], … })   # a list read from a file came back empty`,
  );
  const failures: string[] = [];
  for (const testCase of cases) {
    const score: unknown = await testCase.score(await options.run(testCase.input));
    const passed = typeof score === 'number' && Number.isFinite(score) && score >= threshold;
    if (!passed) failures.push(scoredAs(testCase.name, score));
  }
  if (failures.length > 0) {
    throw new TestEvalThresholdError({ name, threshold, detail: failures.join(', ') });
  }
}

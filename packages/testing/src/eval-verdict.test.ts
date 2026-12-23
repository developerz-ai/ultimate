// `evalTest` green on nothing: no case, a score that is no number, a threshold that is none. Each
// passed, because `NaN < 0.9` is false and an empty list has no failure in it.

import { describe, expect, test } from 'bun:test';
import { stringField } from '@ultimat3/core';
import { judgeEval } from './eval-verdict';

const scoring = (score: unknown) => [
  { name: 'a', input: 1, score: () => score as number },
  { name: 'b', input: 2, score: () => 1 },
];
const refusal = async (threshold: unknown, cases = scoring(1)): Promise<string> => {
  const error: unknown = await judgeEval('summary', {
    threshold: threshold as number,
    cases,
    run: async () => 'answer',
  }).then(
    () => 'passed',
    (caught: unknown) => caught,
  );
  return typeof error === 'string'
    ? error
    : `${String(stringField(error, 'code'))} ${String(stringField(error, 'cause'))}`;
};

describe('judgeEval', () => {
  test('scores at and above the threshold pass; one below names its case', async () => {
    expect(await refusal(1)).toBe('passed');
    expect(await refusal(0.5, scoring(0.4))).toBe(
      'X_TEST_EVAL_THRESHOLD eval "summary" scored below 0.5: a=0.40',
    );
  });

  test.each([
    ['NaN', Number.NaN],
    ['undefined', undefined],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a string', '1'],
    ['null', null],
  ])('a score of %s is below every threshold, 0 included', async (_name, score) => {
    for (const threshold of [0, 0.9]) {
      expect(await refusal(threshold, scoring(score))).toMatch(
        /^X_TEST_EVAL_THRESHOLD .*: a=.* \(not a number from 0 to 1\)$/,
      );
    }
  });

  test('no cases is a refusal, not a pass', async () => {
    expect(await refusal(0.9, [])).toBe(
      `X_INVARIANT evalTest('summary') has no cases, so nothing was run and nothing was scored`,
    );
  });

  test.each([
    ['undefined', undefined],
    ['NaN', Number('nope')],
    ['null', null],
  ])('a threshold of %s is refused before anything runs', async (_name, threshold) => {
    let ran = 0;
    const options = {
      threshold: threshold as number,
      cases: scoring(1),
      run: async () => (ran += 1),
    };
    const error: unknown = await judgeEval('summary', options).catch((caught: unknown) => caught);
    expect(stringField(error, 'code')).toBe('X_INVARIANT');
    expect(stringField(error, 'fix')).toContain("evalTest('summary', { threshold: 0.8");
    expect(ran).toBe(0);
  });
});

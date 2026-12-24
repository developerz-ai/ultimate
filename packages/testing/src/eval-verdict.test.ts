// `evalTest` green on nothing: no case, a score that is no number, a threshold that is none. Each
// passed, because `NaN < 0.9` is false and an empty list has no failure in it. Red here and from the
// next major; until then an app is told, with the same cause and fix.

import { describe, expect, test } from 'bun:test';
import { stringField } from '@ultimat3/core';
import { judgeEval } from './eval-verdict';
import type { TestWarning } from './test-warning';

const scoring = (score: unknown) => [
  { name: 'a', input: 1, score: () => score as number },
  { name: 'b', input: 2, score: () => 1 },
];
const refusal = async (threshold: unknown, cases = scoring(1)): Promise<string> => {
  const options = { threshold: threshold as number, cases, run: async () => 'answer' };
  const error: unknown = await judgeEval('summary', options, { strict: true }).then(
    () => 'passed',
    (caught: unknown) => caught,
  );
  return typeof error === 'string'
    ? error
    : `${String(stringField(error, 'code'))} ${String(stringField(error, 'cause'))}`;
};

describe('judgeEval, strict', () => {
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
    const error: unknown = await judgeEval('summary', options, { strict: true }).catch(
      (caught: unknown) => caught,
    );
    expect(stringField(error, 'code')).toBe('X_INVARIANT');
    expect(stringField(error, 'fix')).toContain("evalTest('summary', { threshold: 0.8");
    expect(ran).toBe(0);
  });
});

describe('judgeEval, in an app until the next major', () => {
  const told = async (threshold: unknown, cases = scoring(1)): Promise<readonly TestWarning[]> => {
    const said: TestWarning[] = [];
    let ran = 0;
    const options = {
      threshold: threshold as number,
      cases,
      run: async () => {
        ran += 1;
      },
    };
    await judgeEval('summary', options, { strict: false, warn: (one) => said.push(one) });
    // Judged on nothing or not, every case still ran: one that throws fails the test, as before.
    expect(ran).toBe(cases.length);
    return said;
  };

  test('a held eval says nothing', async () => {
    expect(await told(0.9)).toEqual([]);
  });

  test('no cases passes, and says that nothing was scored', async () => {
    const [said, ...more] = await told(0.9, []);
    expect(said?.cause).toBe(
      "evalTest('summary') has no cases, so nothing was run and nothing was scored",
    );
    expect(said?.fix).toStartWith("evalTest('summary', { cases: [");
    expect(more).toEqual([]);
  });

  test.each([
    ['undefined', undefined],
    ['NaN', Number.NaN],
    ['null', null],
  ])('a threshold of %s passes, and says that no score can be below it', async (_name, value) => {
    const [said, ...more] = await told(value);
    expect(said?.cause).toContain('so no score can be below it');
    expect(said?.fix).toStartWith("evalTest('summary', { threshold: 0.8");
    expect(more).toEqual([]);
  });

  test.each([
    ['NaN', Number.NaN],
    ['undefined', undefined],
    ['a string', '1'],
  ])('a score of %s passes, and names its case', async (_name, score) => {
    const [said, ...more] = await told(0.9, scoring(score));
    expect(said?.cause).toMatch(/^evalTest\('summary'\) .*: a=.* \(not a number from 0 to 1\)/);
    expect(more).toEqual([]);
  });

  test('a number below the threshold is red, as it always was', async () => {
    const options = { threshold: 0.5, cases: scoring(0.4), run: async () => 'answer' };
    await expect(judgeEval('summary', options, { strict: false })).rejects.toMatchObject({
      code: 'X_TEST_EVAL_THRESHOLD',
    });
  });
});

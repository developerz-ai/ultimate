// `guardBaseline` in `x.verify.json`: a per-guard count that may only fall — read through when
// it is one, a problem naming the key when it is anything else. Split from `verify-floor.test.ts`
// at the 500-line ceiling.

import { describe, expect, test } from 'bun:test';
import { floorProblemFindings, parseVerifyFloor } from './verify-floor';

const DECLARED = ['unit', 'contract', 'job', 'e2e'] as const;

const parse = (text: string) => parseVerifyFloor(text, DECLARED);

describe('guardBaseline: a per-guard count that may only fall', () => {
  test('a count per guard reads through, and absent is none', () => {
    expect(parse('{"steps":[],"guardBaseline":{"no-eval":3}}').guardBaseline).toEqual({
      'no-eval': 3,
    });
    expect(parse('{"steps":[]}').guardBaseline).toBeUndefined();
  });

  test('anything else is a problem, whose fix repairs that key', () => {
    for (const bad of ['[]', '{"no-eval":-1}', '{"no-eval":1.5}', '{"../x":1}']) {
      const floor = parse(`{"steps":[],"guardBaseline":${bad}}`);
      expect(floor.guardBaseline).toBeUndefined();
      expect(floor.problems[0]).toContain('"guardBaseline"');
      expect(floorProblemFindings(floor)[0]?.fix).toContain('"guardBaseline"');
    }
  });
});

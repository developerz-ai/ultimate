import { afterEach, describe, expect, test } from 'bun:test';
import { asyncRefusal } from './bounds-fixture';
import { echoProvider } from './echo-provider';
import { providerGateway } from './gateway';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';
import { definePrompt, resetPrompts } from './prompt';
import type { GenerateRequest, Provider, StopReason } from './provider';
import {
  clampScore,
  contains,
  exact,
  jsonSchemaValid,
  jsonValid,
  llmJudge,
  numericTolerance,
} from './scorers';
import { scriptedProvider } from './scripted-provider';

// The framework registers no model: this suite registers the rows it names (`model-fixture.ts`).
useFixtureModels();

afterEach(() => {
  resetPrompts();
});

describe('unit · built-in scorers', () => {
  test('contains is case-insensitive; exact is not forgiving', () => {
    expect(contains.score({ output: 'The Answer is 42.', expected: 'answer' })).toBe(1);
    expect(exact.score({ output: ' 42 ', expected: '42' })).toBe(1);
    expect(exact.score({ output: 'forty two', expected: '42' })).toBe(0);
  });

  test('json-valid separates parseable output from prose about JSON', () => {
    expect(jsonValid.score({ output: '{"a":1}' })).toBe(1);
    expect(jsonValid.score({ output: 'Here is your JSON: {"a":1}' })).toBe(0);
  });

  test('json-schema-valid grades partial structure rather than pass/fail', () => {
    const scorer = jsonSchemaValid(['id', 'name']);
    expect(scorer.score({ output: '{"id":"1","name":"a"}' })).toBe(1);
    expect(scorer.score({ output: '{"id":"1"}' })).toBe(0.5);
    expect(scorer.score({ output: 'not json' })).toBe(0);
  });

  /**
   * The keys are the CALLER's and the object is a `JSON.parse` result, so `record[key]` reads the
   * prototype for `constructor`, `toString`, `valueOf` and `hasOwnProperty` — an answer holding
   * none of them scored a full 1 on a scorer whose whole job is saying it did not. A `JSON.parse`
   * result has `Object.prototype`; only a `__proto__` key is special-cased away by the parser.
   */
  test('a required key that only Object.prototype supplies scores 0, not 1', () => {
    const scorer = jsonSchemaValid(['constructor', 'toString']);
    expect(scorer.score({ output: '{"id":"1"}' })).toBe(0);
    expect(scorer.score({ output: '{"constructor":"c"}' })).toBe(0.5);
  });

  test('a key present but explicitly null still counts', () => {
    // `record[key] !== undefined` also read a declared `null` as ABSENT, which is the opposite
    // error: `{"name": null}` answers the schema's question with a value.
    expect(jsonSchemaValid(['name']).score({ output: '{"name":null}' })).toBe(1);
  });

  test('numeric tolerance degrades linearly to the tolerance edge', () => {
    const scorer = numericTolerance(10);
    expect(scorer.score({ output: '100', expected: '100' })).toBe(1);
    expect(scorer.score({ output: '105', expected: '100' })).toBe(0.5);
    expect(scorer.score({ output: '120', expected: '100' })).toBe(0);
  });

  // `delta >= tolerance` read 0 >= 0 as "too far": an exact match scored 0 at tolerance 0, the
  // one setting whose whole meaning is "exact match only".
  test('tolerance 0 is exact match: 1 for equal, 0 for anything else', () => {
    const exact = numericTolerance(0);
    expect(exact.score({ output: '42', expected: '42' })).toBe(1);
    expect(exact.score({ output: '42.001', expected: '42' })).toBe(0);
  });

  test('a tolerance that is not a finite count is refused where it is declared', () => {
    for (const tolerance of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(() => numericTolerance(tolerance)).toThrow(
        expect.objectContaining({ code: 'X_INVARIANT' }),
      );
    }
  });
});

// `clampScore` is the last thing between an app's scorer and a recorded number, and every score
// in a run passes through it. A comparison against `NaN` is false in BOTH directions, so an
// unclamped `NaN` reaches `EvalResult.score`, `regressionsAgainst`'s `now < was - tolerance` is
// false for it, and `assert()` reports a pass over a run that measured nothing.
describe('unit · clampScore', () => {
  test('scores outside 0..1 are pulled to the edge', () => {
    expect(clampScore(-3)).toBe(0);
    expect(clampScore(1.5)).toBe(1);
    expect(clampScore(0.25)).toBe(0.25);
    expect(clampScore(0)).toBe(0);
    expect(clampScore(1)).toBe(1);
  });

  test('a non-finite score is zero, not a pass nobody measured', () => {
    // The trigger is ordinary: `output.length / expected.length` on a case with no `expected`.
    expect(clampScore(Number.NaN)).toBe(0);
    expect(clampScore(Number.POSITIVE_INFINITY)).toBe(1);
    expect(clampScore(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(Number.isFinite(clampScore(0 / 0))).toBe(true);
  });
});

describe('unit · llm judge', () => {
  const judgePrompt = () =>
    definePrompt<{ output: string; expected: string }>({
      id: 'judge.rubric',
      version: '1',
      template: 'Score 0..1. Answer: {{output}}. Reference: {{expected}}.',
    });

  test('the judge prompt hash is part of the scorer name, so a judge edit is visible', () => {
    const judge = judgePrompt();
    const gateway = providerGateway({ defaultModel: FIXTURE_MODEL, providers: [echoProvider()] });
    expect(llmJudge({ gateway, judge }).name).toBe(`llm-judge@${judge.hash}`);
  });

  test('a judge that answers anything but a number scores zero rather than guessing', async () => {
    const judge = judgePrompt();
    const rendered = (output: string) => judge.render({ output, expected: 'ref' });
    const gateway = providerGateway({
      defaultModel: FIXTURE_MODEL,
      providers: [
        echoProvider({
          replies: { [rendered('good')]: '0.8', [rendered('vague')]: 'pretty good, I think' },
        }),
      ],
    });
    const scorer = llmJudge({ gateway, judge });

    expect(await scorer.score({ output: 'good', expected: 'ref' })).toBe(0.8);
    expect(await scorer.score({ output: 'vague', expected: 'ref' })).toBe(0);
  });

  // Each of these is the START of a number, and `parseFloat` read that start: 8, 90, 7 and 1, all
  // clamped to a perfect score. A judge that answers on another scale has not answered.
  test.each([
    ['8/10', 0],
    ['90%', 0],
    ['7', 0],
    ['1 of the 5 facts is right', 0],
    ['0.8 because it cites the source', 0],
    ['-0.4', 0],
    ['1.01', 0],
    // Rounded to a `number` first, this one was in range.
    ['1.00000000000000001', 0],
    ['1.', 0],
    ['.', 0],
    ['01.10', 0],
    ['00.5', 0.5],
    ['1.000', 1],
    ['Infinity', 0],
    ['0x1', 0],
    ['0,8', 0],
    ['', 0],
    ['0', 0],
    ['1', 1],
    ['1.0', 1],
    ['0.2', 0.2],
    ['.75', 0.75],
    ['  0.8\n', 0.8],
    ['+0.8', 0.8],
    ['+1', 1],
    ['+1.01', 0],
    ['++1', 0],
    ['+ 1', 0],
    ['+', 0],
  ])('the reply %j scores %d', async (reply, score) => {
    const judge = judgePrompt();
    const gateway = providerGateway({
      defaultModel: FIXTURE_MODEL,
      providers: [
        echoProvider({ replies: { [judge.render({ output: 'a', expected: 'ref' })]: reply } }),
      ],
    });
    expect(await llmJudge({ gateway, judge }).score({ output: 'a', expected: 'ref' })).toBe(score);
  });

  // The start of a reply that would have gone on: `1 of the 5 facts is right`, cut after the `1`.
  test.each<[StopReason, number]>([
    ['end_turn', 1],
    ['stop_sequence', 1],
    ['refusal', 0],
    ['max_tokens', 0],
    ['model_context_window_exceeded', 0],
  ])('a "1" that ended with %s scores %d', async (stop, score) => {
    const gateway = providerGateway({
      defaultModel: FIXTURE_MODEL,
      providers: [scriptedProvider({ turns: [{ text: '1', stop }] })],
    });
    const scorer = llmJudge({ gateway, judge: judgePrompt() });
    expect(await scorer.score({ output: 'a', expected: 'ref' })).toBe(score);
  });

  test('the judge is called with the whole prompt configuration it was declared with', async () => {
    // The scorer's NAME is the judge prompt's content hash, and `promptHash` covers `effort` and
    // `thinking` — so a call that drops either measures with a judge the name does not describe.
    const judge = definePrompt<{ output: string; expected: string }>({
      id: 'judge.configured',
      version: '1',
      template: 'Score 0..1. Answer: {{output}}. Reference: {{expected}}.',
      effort: 'low',
      thinking: 'disabled',
    });
    const seen: GenerateRequest[] = [];
    const echo = echoProvider();
    const recording: Provider = {
      name: 'recording',
      get models() {
        return echo.models;
      },
      generate(request) {
        seen.push(request);
        return echo.generate(request);
      },
      stream: (request) => echo.stream(request),
    };

    const scorer = llmJudge({
      gateway: providerGateway({ defaultModel: FIXTURE_MODEL, providers: [recording] }),
      judge,
    });
    await scorer.score({ output: 'good', expected: 'ref' });

    expect(seen.length).toBe(1);
    expect(seen[0]?.effort).toBe('low');
    expect(seen[0]?.thinking).toBe('disabled');
  });
});

/**
 * A judge is a model call, so it carries the same completion ceiling — and the same failure. A
 * `NaN` `maxTokens` becomes the pre-flight estimate, passes every budget scope, and then writes
 * itself onto the ledger and the per-process store: the eval that was measuring quality turns off
 * the spend ceiling for everything that runs after it. Refused per score, because `llmJudge` takes
 * the number as a plain field and there is no earlier seam to hold it at.
 */
describe('the judge screens its completion ceiling', () => {
  test('a maxTokens that is not a count never reaches the gateway', async () => {
    const judge = definePrompt<{ output: string; expected: string }>({
      id: 'judge.bounded',
      version: '1',
      template: 'Score 0..1. Answer: {{output}}. Reference: {{expected}}.',
    });
    const gateway = providerGateway({ defaultModel: FIXTURE_MODEL, providers: [echoProvider()] });
    const scorer = llmJudge({ gateway, judge, maxTokens: Number.NaN });
    const error = await asyncRefusal(() => scorer.score({ output: 'good', expected: 'ref' }));
    expect(error.code).toBe('X_INVARIANT');
    expect(error.cause).toContain('maxTokens');
    expect(error.fix).toContain('llmJudge');
  });

  test('an honest ceiling still scores — the non-vacuity half', async () => {
    const judge = definePrompt<{ output: string; expected: string }>({
      id: 'judge.bounded.ok',
      version: '1',
      template: 'Score 0..1. Answer: {{output}}. Reference: {{expected}}.',
    });
    const gateway = providerGateway({
      defaultModel: FIXTURE_MODEL,
      providers: [
        echoProvider({
          replies: { [judge.render({ output: 'good', expected: 'ref' })]: '0.9' },
        }),
      ],
    });
    const scorer = llmJudge({ gateway, judge, maxTokens: 128 });
    expect(await scorer.score({ output: 'good', expected: 'ref' })).toBe(0.9);
  });
});

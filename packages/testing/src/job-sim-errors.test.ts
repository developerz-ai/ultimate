// The job-crash and job-simulation refusal strings are code the agent pastes: hostile names must
// stay literal data in generated snippets, while the documented normal-case text stays byte-for-byte.

import { describe, expect, test } from 'bun:test';
import { isUltimateError, renderCauseValue } from '@ultimat3/core';
import {
  crashEffectPlace,
  JobCrashDivergedError,
  JobCrashUnboundedError,
  JobSimInvariantError,
  JobSimNondeterministicError,
} from './job-sim-errors';
import { testName } from './test-types';

const parse = new Bun.Transpiler({ loader: 'ts' });

const hostile = [
  'step`name',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture is literal source text, not a template.
  '${process.exit(1)}',
  '<script>',
  '</script>',
  'a\u2028b',
  'a\u2029b',
  "it's",
  'back\\slash',
  'line\nbreak',
];

/** The code before the fix's explanatory comment, with the paste-ready `…` marker removed. */
const snippet = (fix: string): string => {
  const cut = fix.indexOf('   # ');
  const code = cut === -1 ? fix : fix.slice(0, cut);
  return code.replaceAll('…', 'null');
};

describe(testName('unit', 'job simulation error fixes'), () => {
  test('crashEffectPlace keeps its documented normal-case place and remedy', () => {
    expect(crashEffectPlace({})).toEqual({
      place: 'it runs outside every step, before the first step',
      remedy:
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the remedy quotes a literal `${…}` placeholder.
        "wrap the effect made before the first step in step.run('<name>', async () => …); key an external call on `${jobId}:<step>`",
    });
    expect(crashEffectPlace({ after: 'charge' })).toEqual({
      place: 'it runs outside every step, after step "charge"',
      remedy:
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the remedy quotes a literal `${…}` placeholder.
        'wrap the effect made after step "charge" in step.run(\'<name>\', async () => …); key an external call on `${jobId}:<step>`',
    });
    expect(crashEffectPlace({ inside: 'send' })).toEqual({
      place: 'it runs inside step "send", whose body runs again until the step completes',
      remedy:
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the remedy quotes a literal `${…}` placeholder.
        'make the body of step "send" idempotent: key its external call on `${jobId}:<step>`, or move the effect into a step of its own',
    });
  });

  test('a hostile step name stays prose in the crash place and remedy', () => {
    for (const inside of hostile) {
      const { place, remedy } = crashEffectPlace({ inside });
      expect(place).toContain(renderCauseValue(inside));
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the assertion checks a literal `${…}` placeholder.
      expect(remedy).toContain('`${jobId}:<step>`');
      expect(remedy).toContain(renderCauseValue(inside));
      // The hostile name must not be interpolated into the placeholder, so the expected text is built as a template.
      expect(remedy).not.toContain(`\`\${jobId}:${inside}\``);
    }
  });

  test('X_JOB_CRASH_DIVERGED fixes are parseable TS with no raw hostile markers', () => {
    for (const inside of hostile) {
      const error = new JobCrashDivergedError({
        job: inside,
        boundary: inside,
        effect: inside,
        clean: 1,
        killed: 2,
        after: inside,
        inside,
      });
      expect(isUltimateError(error)).toBe(true);
      expect(error.code).toBe('X_JOB_CRASH_DIVERGED');
      const code = snippet(error.fix);
      expect(() => parse.transformSync(`void (${code});`)).not.toThrow();
      expect(code).not.toContain('<script>');
      expect(code).not.toContain('\u2028');
      expect(code).not.toContain('\u2029');
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the fix quotes a literal `${…}` placeholder.
      expect(error.fix).toContain('`${jobId}:<step>`');
    }
  });

  test('the other simulation fixes stay parseable and coded with hostile names', () => {
    const cases = [
      {
        error: new JobCrashUnboundedError({
          job: hostile[0] as string,
          points: 3,
          bound: 2,
          crossed: 4,
          shapes: hostile,
        }),
        code: 'X_JOB_CRASH_UNBOUNDED',
      },
      {
        error: new JobSimInvariantError({ seed: 7, faults: hostile, reason: hostile[1] as string }),
        code: 'X_JOB_SIM_INVARIANT',
      },
      {
        error: new JobSimNondeterministicError({
          seed: 7,
          at: 1,
          first: hostile[0] as string,
          second: hostile[2] as string,
        }),
        code: 'X_JOB_SIM_NONDETERMINISTIC',
      },
    ];
    for (const { error, code } of cases) {
      expect(isUltimateError(error)).toBe(true);
      expect(error.code).toBe(code);
      const source = snippet(error.fix);
      if (code === 'X_JOB_CRASH_UNBOUNDED') {
        expect(() => parse.transformSync(`void (${source});`)).not.toThrow();
        // The job name is a value in a code literal, not a piece of the generated template.
        expect(source).not.toContain('`step`');
      }
      expect(source).not.toContain('<script>');
      expect(source).not.toContain('\u2028');
      expect(source).not.toContain('\u2029');
    }
  });

  test('X_JOB_CRASH_DIVERGED normal-case fix stays the documented string', () => {
    const error = new JobCrashDivergedError({
      job: 'chargeCard',
      boundary: 'ack',
      effect: 'send email',
      clean: 1,
      killed: 2,
      after: 'charge',
      inside: 'send',
    });
    expect(error.code).toBe('X_JOB_CRASH_DIVERGED');
    expect(error.fix).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the fix quotes a literal `${…}` placeholder.
      'step.run("send", async () => …)   # in job("chargeCard"), for "send email": make the body of step "send" idempotent: key its external call on `${jobId}:<step>`, or move the effect into a step of its own; then: x test job --filter <the test file>',
    );
  });
});

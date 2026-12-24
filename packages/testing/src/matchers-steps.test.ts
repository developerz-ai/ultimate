// `recordSteps` drives a REAL `job()` through the documented step surface: the signal a step body
// is handed, `waitForEvent`, and a run's `ctx` / `attempt` / `progress` / `runId`.

import { describe, expect, spyOn, test } from 'bun:test';
import { stringField, tryUseContext } from '@ultimat3/core';
import { job, t } from '@ultimat3/jobs';
import './matchers';
import { recordSteps } from './matchers';
import { TEST_PROOF_ENV } from './test-proof';
import { testWarningsIn } from './test-warning';

const declared = { input: t.object({}), idempotencyKey: () => 'k' } as const;
const retry = { attempts: 1, backoff: 'exponential' } as const;

const fetcher = job({
  ...declared,
  tenant: 'none',
  name: 'matchers-steps-fetcher',
  retry,
  async run({ step }) {
    await step.run('fetch', async (signal) => (signal.aborted ? 0 : 1));
    await step.run('after', () => 2);
  },
});

const waiter = job({
  ...declared,
  tenant: 'none',
  name: 'matchers-steps-waiter',
  retry,
  async run({ step }) {
    await step.run('a', () => 1);
    const paid = await step.waitForEvent('paid', 'invoice.paid', {
      timeout: '1h',
      match: 'inv_1',
      schema: t.object({}),
    });
    // The timeout branch: the recorder never delivers an event.
    await step.run(paid === undefined ? 'timed-out' : 'paid-path', () => 2);
  },
});

const insistent = job({
  ...declared,
  tenant: 'none',
  name: 'matchers-steps-insistent',
  retry,
  async run({ step }) {
    await step.waitForEvent('paid', 'invoice.paid', {
      timeout: '2h',
      schema: t.object({}),
      required: true,
    });
    await step.run('never', () => 1);
  },
});

const seen: Record<string, unknown> = {};
const reader = job({
  ...declared,
  tenant: 'none',
  name: 'matchers-steps-reader',
  retry,
  async run({ step, ctx, attempt, finalAttempt, progress, runId, jobId }) {
    progress(0, 1);
    seen['attempt'] = attempt;
    seen['finalAttempt'] = finalAttempt;
    seen['runId'] = runId;
    seen['jobId'] = jobId;
    seen['role'] = ctx.role;
    seen['ambient'] = tryUseContext() === ctx;
    seen['signal'] = ctx.signal.aborted;
    await step.run('only', () => 1);
  },
});

describe('unit · recordSteps over a real job()', () => {
  test('a step body that reads its signal runs, and the sequence is recorded', async () => {
    expect(await recordSteps(fetcher)).toEqual(['fetch', 'after']);
    await expect(fetcher).toEmitSteps(['fetch', 'after']);
  });

  test('waitForEvent is a recorded step that answers the timeout branch', async () => {
    expect(await recordSteps(waiter)).toEqual(['a', 'paid', 'timed-out']);
    await expect(waiter).toEmitSteps(['a', 'paid', 'timed-out']);
  });

  test('a REQUIRED wait ends the run as the worker would: X_JOB_TIMEOUT, naming the step', async () => {
    const caught = await recordSteps(insistent).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caught).toBeUltimateError('X_JOB_TIMEOUT');
    expect(String((caught as { cause?: unknown }).cause)).toContain(
      '"paid" exceeded its 7200000ms',
    );
    expect(String((caught as { fix?: unknown }).fix)).toContain('drop required: true');
  });

  test("the body gets a worker's ctx, installed as the ambient one, and attempt 1 of its run", async () => {
    expect(await recordSteps(reader)).toEqual(['only']);
    expect(seen['attempt']).toBe(1);
    // `retry.attempts: 1` — the runner's own `isFinalAttempt` answer.
    expect(seen['finalAttempt']).toBe(true);
    expect(typeof seen['runId']).toBe('string');
    expect(typeof seen['jobId']).toBe('string');
    expect(seen['role']).toBe('worker');
    expect(seen['ambient']).toBe(true);
    expect(seen['signal']).toBe(false);
  });
});

type Body = Parameters<typeof job>[0]['run'];
let bodies = 0;
const jobOf = (body: Body) => {
  bodies += 1;
  const name = `matchers-steps-named-${String(bodies)}`;
  return job({ ...declared, tenant: 'none', name, retry, run: body });
};

describe('names a real worker refuses', () => {
  const codeOf = async (body: Body): Promise<string> => {
    const error: unknown = await recordSteps(jobOf(body)).then(
      (names) => `recorded ${names.join(',')}`,
      (caught: unknown) => caught,
    );
    return typeof error === 'string' ? error : String(stringField(error, 'code'));
  };

  test('one name twice, whichever two calls take it', async () => {
    const twice: Body = async ({ step }) => {
      await step.run('mail', () => 1);
      await step.run('mail', () => 2);
    };
    expect(await codeOf(twice)).toBe('X_STEP_DUPLICATE');
    expect(
      await codeOf(async ({ step }) => {
        await step.run('paid', () => 1);
        await step.waitForEvent('paid', 'invoice.paid', { timeout: '1h', schema: t.object({}) });
      }),
    ).toBe('X_STEP_DUPLICATE');
    expect(
      await codeOf(async ({ step }) => {
        await step.sleep('pause', '1h');
        await step.run('pause', () => 1);
      }),
    ).toBe('X_STEP_DUPLICATE');
  });

  test('the body that repeats a name does not run a second time', async () => {
    let ran = 0;
    await codeOf(async ({ step }) => {
      await step.run('mail', () => (ran += 1));
      await step.run('mail', () => (ran += 1));
    });
    expect(ran).toBe(1);
  });

  test('a name the framework writes', async () => {
    expect(await codeOf(async ({ step }) => void (await step.run('unwinding', () => 1)))).toBe(
      'X_JOB_DECLARATION_INVALID',
    );
  });

  // An app whose job a worker dead-letters had a green test for it: the switch gives it time.
  test('under ULTIMATE_TEST_PROOF=warn: recorded as in 33.x, and said', async () => {
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
    const before = Bun.env[TEST_PROOF_ENV];
    Bun.env[TEST_PROOF_ENV] = 'warn';
    try {
      const names = await codeOf(async ({ step }) => {
        await step.run('mail', () => 1);
        await step.run('mail', () => 2);
        await step.sleep('mail', '1h');
        await step.run('after', () => 3);
      });
      expect(names).toBe('recorded mail,mail,after');
      const said = testWarningsIn(stderr.mock.calls.map(([line]) => String(line)).join(''));
      expect(said).toHaveLength(1);
      expect(said[0]).toStartWith('toEmitSteps passed on a job a worker refuses to run: ');
      expect(said[0]).toContain('"mail"');
      expect(said[0]).toContain(' — fix: ');
    } finally {
      Bun.env[TEST_PROOF_ENV] = before;
      stderr.mockRestore();
    }
  });

  test('a poll loop on one duration is legal, as it is on a worker', async () => {
    expect(
      await codeOf(async ({ step }) => {
        for (const page of [1, 2, 3]) {
          await step.run(`page-${String(page)}`, () => page);
          await step.sleep('1h');
        }
      }),
    ).toBe('recorded page-1,page-2,page-3');
  });
});

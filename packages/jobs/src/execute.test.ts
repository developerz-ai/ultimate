// The deadline is a cancellation, not just a rejection. What is proven here is the ORDER — the
// body is told to stop before the nack that hands its job to another worker — and the fence that
// holds when the body ignores it: a step from the timed-out attempt never reaches the store.
// Fake time (`fake-time-fixture.ts`) fires the deadline: no wait here is the runner's to decide.

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Ctx, ErrorReport } from '@ultimat3/core';
import {
  collectMetrics,
  ctxOf,
  logger,
  memoryErrorReporter,
  resetErrorReporting,
  resetMetrics,
  UltimateError,
} from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import type { ClaimedJob, JobDriver, NackOptions } from './driver';
import { memoryJobDriver } from './driver-memory';
import { executeJob } from './execute';
import type { JobExecution } from './execute-result';
import { useFakeTime } from './fake-time-fixture';
import type { AnyJobHandle, JobRunArgs } from './job';
import { job, resetJobs } from './job';
import type { RetryPolicy } from './retry';

function passthrough<T>(): StandardSchemaV1<unknown, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'ultimate-test',
      validate: (value: unknown) => ({ value: value as T }),
    },
  };
}

const time = useFakeTime();

/** Moves fake time until `condition` holds: every wait below is for an ABANDONED body. */
const until = (condition: () => boolean): Promise<void> => time.until(condition, 2_000, 1);

/**
 * Work that ENDS at the cancellation rather than racing it. `Bun.sleep(40)` under a 5ms deadline
 * is two entries on one timer queue, and a runner carrying six test shards delivered the sleep
 * first: the attempt reported `completed`, the deadline was enforced by nobody, and the failure
 * named scheduling instead of the behaviour under test. Nothing here can settle before the abort.
 */
function pastTheDeadline(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

interface Harness {
  readonly driver: JobDriver;
  readonly claimed: ClaimedJob;
  execute(ctx?: Ctx): Promise<JobExecution>;
  nacks(): readonly NackOptions[];
}

/** One job on a memory queue, claimed, with every `nack` observable as the worker would make it. */
async function claimOne(
  options: {
    readonly timeout?: string;
    /** Fails settlement the way a pool timeout does: the body already ran, `ack` did not land. */
    readonly ackFails?: () => Error;
    /** The store takes the nack, and the connection is gone before it says so. */
    readonly nackUnanswered?: () => Error;
    readonly retry?: RetryPolicy;
    run(args: JobRunArgs<{ n: number }>): Promise<unknown>;
  },
  onNack?: (nack: NackOptions) => void,
): Promise<Harness> {
  resetJobs();
  const handle = job<{ n: number }>({
    tenant: 'none',
    name: 'cancellable',
    input: passthrough<{ n: number }>(),
    idempotencyKey: ({ n }) => `cancellable:${n}`,
    retry: options.retry ?? { attempts: 3, jitter: 'none' },
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    run: options.run,
  });
  const base = memoryJobDriver();
  const nacks: NackOptions[] = [];
  const driver: JobDriver = {
    ...base,
    async ack(jobId, by) {
      const failure = options.ackFails?.();
      if (failure !== undefined) throw failure;
      return base.ack(jobId, by);
    },
    async nack(jobId, nack) {
      nacks.push(nack);
      onNack?.(nack);
      const landed = await base.nack(jobId, nack);
      const failure = options.nackUnanswered?.();
      if (failure !== undefined) throw failure;
      return landed;
    },
  };
  await driver.enqueue({
    name: 'cancellable',
    queue: 'default',
    input: { n: 1 },
    idempotencyKey: 'cancellable:1',
    maxAttempts: 3,
  });
  const claimed = (
    await driver.claim({
      queues: ['default'],
      limit: 1,
      visibilityTimeoutMs: 30_000,
      workerId: 'worker-test',
    })
  )[0] as ClaimedJob;
  return {
    driver,
    claimed,
    execute: (ctx = ctxOf({ role: 'worker', buildId: 'test' })) =>
      time.settles(executeJob({ driver, claimed, handle: handle as AnyJobHandle, ctx }), 2_000, 1),
    nacks: () => nacks,
  };
}

afterAll(() => {
  resetJobs();
});

describe('a timed-out job is cancelled, not orphaned', () => {
  test('the body sees ctx.signal aborted, and sees it BEFORE the job is re-queued', async () => {
    let abortedInBody: boolean | undefined;
    let abortedAtNack: boolean | undefined;
    let bodySignal: AbortSignal | undefined;
    const harness = await claimOne(
      {
        timeout: '5ms',
        run: async ({ ctx }) => {
          bodySignal = ctx.signal;
          await pastTheDeadline(ctx.signal);
          abortedInBody = ctx.signal.aborted;
        },
      },
      () => {
        abortedAtNack = bodySignal?.aborted;
      },
    );

    const execution = await harness.execute();

    expect(execution.outcome).toBe('retried');
    expect(execution.error).toContain('X_JOB_TIMEOUT');
    // The nack makes the job claimable by another worker, so the body must already have been told
    // to stop by the time it happens — otherwise two copies of one job run side by side.
    expect(abortedAtNack).toBe(true);
    await until(() => abortedInBody !== undefined);
    expect(abortedInBody).toBe(true);
  });

  test('a step the timed-out body finishes anyway is refused, not written', async () => {
    let late: Promise<unknown> | undefined;
    const harness = await claimOne({
      timeout: '5ms',
      // The uncooperative handler: it never reads the signal itself and its work lands late.
      run: ({ ctx, step }) => {
        late = step.run('late', () => pastTheDeadline(ctx.signal).then(() => 'done'));
        return late;
      },
    });

    await harness.execute();
    // The step's own promise is the deterministic signal that its late write was reached and
    // refused — a sleep sized against the 40ms body would race it on a loaded runner.
    await expect(late).rejects.toThrow(/X_ABORTED/);

    // Neither a `completed` record the retry would replay as already-done, nor a `failed` one
    // written over whatever the attempt that replaced this one has put there.
    expect(await harness.driver.steps.get(harness.claimed.runId, 'late')).toBeUndefined();
  });

  test('the run settling ends the attempt, so a step left in flight cannot write either', async () => {
    let forgotten: Promise<unknown> | undefined;
    const harness = await claimOne({
      run: ({ step }) => {
        // A handler that does not await its own step: the run returns, the step keeps going.
        forgotten = step.run('forgotten', () => time.sleep(20).then(() => 'done'));
        return Promise.resolve();
      },
    });

    const execution = await harness.execute();

    expect(execution.outcome).toBe('completed');
    // Caught before time moves, so the refusal is read here and never an unhandled rejection. Not
    // `expect(...).rejects`: it runs the loop until the promise settles, and fake time never moves.
    const refused = Promise.resolve(forgotten).then(
      () => 'written',
      (error: unknown) => String(error),
    );
    await time.advance(20);
    expect(await refused).toContain('X_ABORTED');
    expect(await harness.driver.steps.get(harness.claimed.runId, 'forgotten')).toBeUndefined();
  });

  test('a body that runs past its deadline is named in the log', async () => {
    const warn = spyOn(logger, 'warn');
    const harness = await claimOne({
      timeout: '5ms',
      run: ({ ctx }) => pastTheDeadline(ctx.signal),
    });

    await harness.execute();
    await until(() => warn.mock.calls.some((call) => call[0] === 'jobs.timeout.abandoned'));
    const abandoned = warn.mock.calls.find((call) => call[0] === 'jobs.timeout.abandoned');
    warn.mockRestore();

    expect(abandoned?.[1]).toMatchObject({ job: 'cancellable', ended: 'resolved' });
  });

  test('a body that stops when cancelled is the intended end, and stays out of the log', async () => {
    const warn = spyOn(logger, 'warn');
    const harness = await claimOne({
      timeout: '5ms',
      // The cooperative handler: it watches the signal and unwinds when it fires.
      run: ({ ctx }) =>
        new Promise<void>((resolve, reject) => {
          // A resolve after the reject is a no-op: the abort is what ends this body.
          void time.sleep(40).then(resolve);
          ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason as Error), {
            once: true,
          });
        }),
    });

    await harness.execute();
    // An ABSENCE, so there is no condition to poll for: fake time past the 40ms at which an
    // uncooperative body would have logged, so every timer that could log has fired.
    await time.advance(60);
    const abandoned = warn.mock.calls.filter((call) => call[0] === 'jobs.timeout.abandoned');
    warn.mockRestore();

    expect(abandoned).toEqual([]);
  });

  test('a caller whose ctx was already going away gets no step history', async () => {
    const gone = new AbortController();
    gone.abort();
    let ran = false;
    const harness = await claimOne({
      run: ({ step }) =>
        step.run('never', () => {
          ran = true;
          return 'x';
        }),
    });

    const execution = await harness.execute(
      ctxOf({ role: 'worker', buildId: 'test', signal: gone.signal }),
    );

    // Not started: its record could never land, so the attempt that owns the run would do it again.
    expect(ran).toBe(false);
    expect(execution.error).toContain('X_ABORTED');
    expect(await harness.driver.steps.get(harness.claimed.runId, 'never')).toBeUndefined();
  });

  test('a ctx that arrived across a cast without a signal still runs', async () => {
    const harness = await claimOne({ run: ({ step }) => step.run('quick', () => 'ok') });

    // `@ultimat3/http`'s `asCtx` casts a request context into a `Ctx` without one, so the field
    // the type promises is not always there. A job must not crash on that.
    const execution = await harness.execute({ signal: undefined } as unknown as Ctx);

    expect(execution.outcome).toBe('completed');
  });

  test('an ack that fails is a settlement failure, never a retry of finished work', async () => {
    let ran = 0;
    const harness = await claimOne({
      ackFails: () => new Error('connection reset'),
      run: async ({ step }) => {
        ran += 1;
        await step.run('charge', () => 'ok');
      },
    });

    // The body ran to completion, so the queue must NOT be told the attempt failed: a nack here
    // re-delivers work whose side effects outside a step already happened, and reports the run as
    // `retried` — a failure `jobs_total{outcome}` would count that never occurred. The worker
    // observes this rejection as `jobs.worker.settle-failed` and the lapsed lease re-delivers.
    await expect(harness.execute()).rejects.toThrow('connection reset');

    expect(ran).toBe(1);
    expect(harness.nacks()).toEqual([]);
    // The step still stands: settlement failed, the work did not.
    expect(await harness.driver.steps.get(harness.claimed.runId, 'charge')).toMatchObject({
      status: 'completed',
    });
  });

  test('a job inside its timeout is untouched by any of this', async () => {
    const harness = await claimOne({
      timeout: '5s',
      run: async ({ step, ctx }) => {
        expect(ctx.signal.aborted).toBe(false);
        await step.run('quick', () => 'ok');
      },
    });

    const execution = await harness.execute();

    expect(execution.outcome).toBe('completed');
    expect(harness.nacks()).toEqual([]);
    expect(await harness.driver.steps.get(harness.claimed.runId, 'quick')).toMatchObject({
      status: 'completed',
      output: 'ok',
    });
  });
});

// The tracker pages on what nobody recovered from. A retry is the queue doing its job: it is a
// count on a dashboard, never an issue — one expected retry opened six issues in production.
describe('a retried attempt is counted, not reported', () => {
  const reporter = memoryErrorReporter();

  beforeEach(() => {
    resetMetrics();
    resetErrorReporting();
    reporter.reset();
    installErrorReporter(reporter);
  });

  afterEach(() => {
    resetErrorReporting();
  });

  const retried = (job: string, code: string): number | undefined =>
    collectMetrics()
      .metrics.find((metric) => metric.descriptor.name === 'jobs_retried_total')
      ?.points.find((point) => point.attributes['job'] === job && point.attributes['code'] === code)
      ?.value;

  const downstream = (): UltimateError =>
    new UltimateError({
      code: 'X_TEST_DOWNSTREAM',
      cause: 'the dependency is down',
      fix: 'wait for the dependency',
    });

  test('a retry reaches no tracker and increments jobs_retried_total by job and code', async () => {
    const harness = await claimOne({
      run: async () => {
        throw downstream();
      },
    });

    const execution = await harness.execute();

    expect(execution.outcome).toBe('retried');
    expect(reporter.events).toEqual([]);
    expect(retried('cancellable', 'X_TEST_DOWNSTREAM')).toBe(1);
  });

  test('an uncoded retry counts under code "uncoded"', async () => {
    const harness = await claimOne({
      // Input to the body under test, not a verdict: a failure with no `X_*` code.
      run: () => Promise.reject(new TypeError('the dependency is down')),
    });

    await harness.execute();

    expect(reporter.events).toEqual([]);
    expect(retried('cancellable', 'uncoded')).toBe(1);
  });

  test('a dead letter after the last retry reports once, as an error, and is not counted', async () => {
    const harness = await claimOne({
      retry: { attempts: 1, jitter: 'none' },
      run: async () => {
        throw downstream();
      },
    });

    const execution = await harness.execute();

    expect(execution.outcome).toBe('dead-lettered');
    expect(reporter.events).toHaveLength(1);
    const event = reporter.events[0] as ErrorReport;
    expect(event.severity).toBe('error');
    expect(event.scope.operation).toBe('cancellable');
    expect(retried('cancellable', 'X_TEST_DOWNSTREAM')).toBeUndefined();
  });

  // The row is dead: no later attempt finds what this one alone holds.
  test('a dead letter whose settle got no answer is reported all the same', async () => {
    const harness = await claimOne({
      retry: { attempts: 1, jitter: 'none' },
      nackUnanswered: () => new TypeError('connection reset'),
      run: () => Promise.reject(downstream()),
    });

    await expect(harness.execute()).rejects.toThrow('connection reset');

    expect((await harness.driver.introspect?.job(harness.claimed.id))?.state).toBe('dead');
    expect(reporter.events).toHaveLength(1);
    expect(reporter.events[0]).toMatchObject({
      ...{ severity: 'error', error: { code: 'X_TEST_DOWNSTREAM' } },
    });
  });

  test('a retry whose settle got no answer reaches no tracker either', async () => {
    const harness = await claimOne({
      nackUnanswered: () => new TypeError('connection reset'),
      run: () => Promise.reject(downstream()),
    });

    await expect(harness.execute()).rejects.toThrow('connection reset');

    expect(reporter.events).toEqual([]);
  });

  test('a job declaring retry.report "every-attempt" reports its retry as a warning', async () => {
    const harness = await claimOne({
      retry: { attempts: 3, jitter: 'none', report: 'every-attempt' },
      run: async () => {
        throw downstream();
      },
    });

    await harness.execute();

    expect(reporter.events).toHaveLength(1);
    expect((reporter.events[0] as ErrorReport).severity).toBe('warning');
    // Opting into the tracker never takes the count away.
    expect(retried('cancellable', 'X_TEST_DOWNSTREAM')).toBe(1);
  });
});

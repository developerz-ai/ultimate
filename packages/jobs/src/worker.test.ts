// The `queue_depth` gauge `docker/helm`'s worker HPA scales on. The worker is the only process
// that reads its own queue, so it is the only thing that can publish the number — and it must
// publish it without letting the read cost a tick or repeat itself sixty times a scrape.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ErrorReport } from '@ultimat3/core';
import {
  collectMetrics,
  ctxOf,
  memoryErrorReporter,
  resetErrorReporting,
  resetMetrics,
} from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import type { ClaimedJob, JobDriver, QueueStats } from './driver';
import { memoryJobDriver } from './driver-memory';
import { job, resetJobs } from './job';
import { concurrencyLimiter } from './limits';
import { jobWorker } from './worker';

function passthrough<T>(): StandardSchemaV1<unknown, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'ultimate-test',
      validate: (value: unknown) => ({ value: value as T }),
    },
  };
}

const queue = (name: string, ready: number): QueueStats => ({
  queue: name,
  ready,
  delayed: 0,
  running: 0,
  suspended: 0,
  failed: 0,
  dead: 0,
  oldestReadyMs: 0,
});

interface CountingDriver {
  readonly driver: JobDriver;
  calls(): { stats: number; claim: number };
}

/** The memory driver's real `steps` store with the two methods under test swapped out. */
function countingDriver(stats: () => Promise<readonly QueueStats[]>): CountingDriver {
  let statsCalls = 0;
  let claimCalls = 0;
  const base = memoryJobDriver();
  return {
    driver: {
      ...base,
      async stats(): Promise<readonly QueueStats[]> {
        statsCalls += 1;
        return await stats();
      },
      async claim(): Promise<readonly ClaimedJob[]> {
        claimCalls += 1;
        return [];
      },
    },
    calls: () => ({ stats: statsCalls, claim: claimCalls }),
  };
}

const depthOf = (name: string): number | undefined =>
  collectMetrics()
    .metrics.find((metric) => metric.descriptor.name === 'queue_depth')
    ?.points.find((point) => point.attributes['queue'] === name)?.value;

const worker = (driver: JobDriver) =>
  jobWorker({ driver, context: () => ctxOf({ role: 'worker', buildId: 'test' }) });

beforeEach(() => {
  resetMetrics();
});

describe('the worker publishes queue depth', () => {
  test('one series per queue the driver reports, labelled by queue', async () => {
    const counting = countingDriver(async () => [queue('default', 41), queue('emails', 7)]);
    await worker(counting.driver).tick();

    expect(depthOf('default')).toBe(41);
    // Every queue, not only the ones this process serves: depth is the queue's fact, and a queue
    // no pod published is a queue no autoscaler can see.
    expect(depthOf('emails')).toBe(7);
  });

  test('claimable only — a job parked until Tuesday is not backlog', async () => {
    const counting = countingDriver(async () => [
      { ...queue('default', 2), delayed: 900, suspended: 40, dead: 5 },
    ]);
    await worker(counting.driver).tick();

    expect(depthOf('default')).toBe(2);
  });

  test('the read is throttled, so polling does not multiply the queue read load', async () => {
    const counting = countingDriver(async () => [queue('default', 3)]);
    const running = worker(counting.driver);
    await running.tick();
    await running.tick();
    await running.tick();

    expect(counting.calls()).toEqual({ stats: 1, claim: 3 });
  });

  test('a queue that cannot be measured is still worked', async () => {
    const counting = countingDriver(() => Promise.reject(new Error('connection reset')));
    await worker(counting.driver).tick();

    // Instrumentation is never allowed to stop the claim loop; the tick that could not read the
    // depth still asked for work.
    expect(counting.calls().claim).toBe(1);
    expect(depthOf('default')).toBeUndefined();
  });
});

/**
 * The half of the gauge the limiter could switch off. A shed hands the job straight back — over a
 * tenant, queue or global cap, or over `job.concurrency` — and it used to land in `suspended`
 * beside a 3-day `step.sleep`, which `stats()` excludes from `ready` and from `oldestReadyMs`. So
 * `queue_depth` FELL as the queue filled, and the pod that shed the work published the number the
 * autoscaler used to decide no more pods were needed.
 */
describe('a job the worker shed is still backlog', () => {
  const shedJob = (name: string): void => {
    job({
      tenant: 'none',
      name,
      input: passthrough<Record<string, never>>(),
      idempotencyKey: () => `${name}:1`,
      retry: { attempts: 3, jitter: 'none' },
      run: () => Promise.resolve(),
    });
  };

  test('the depth gauge counts it, and it is not filed as a suspension', async () => {
    const driver = memoryJobDriver();
    // The global slot is taken by the test itself, so every claimed job is shed and no job body
    // runs: the assertion is about the rows the tick leaves behind, and nothing else.
    const limiter = concurrencyLimiter({ global: 1 });
    expect(limiter.tryAcquire({ queue: 'default' })).toBeDefined();
    for (const name of ['shedA', 'shedB', 'shedC']) {
      shedJob(name);
      await driver.enqueue({
        name,
        queue: 'default',
        input: {},
        idempotencyKey: `${name}:1`,
        maxAttempts: 3,
      });
    }

    const shedding = jobWorker({
      driver,
      limiter,
      concurrency: 4,
      // The shed's own delay, so the row is claimable again the instant it lands and the bucket
      // under test is not `delayed` for a quarter of a second first.
      pollIntervalMs: 0,
      context: () => ctxOf({ role: 'worker', buildId: 'test' }),
      drainOnShutdown: false,
    });
    expect(await shedding.tick()).toEqual([]);

    const stats = (await driver.stats())[0];
    expect(stats?.ready).toBe(3);
    expect(stats?.suspended).toBe(0);
    expect(depthOf('default')).toBe(3);
  });

  test('it carries no lastError, because nothing about it failed', async () => {
    const driver = memoryJobDriver();
    const limiter = concurrencyLimiter({ global: 1 });
    limiter.tryAcquire({ queue: 'default' });
    shedJob('shedQuiet');
    const { id } = await driver.enqueue({
      name: 'shedQuiet',
      queue: 'default',
      input: {},
      idempotencyKey: 'shedQuiet:1',
      maxAttempts: 3,
    });

    await jobWorker({
      driver,
      limiter,
      concurrency: 4,
      pollIntervalMs: 0,
      context: () => ctxOf({ role: 'worker', buildId: 'test' }),
      drainOnShutdown: false,
    }).tick();

    // `x jobs show` reads this field. A `limited: …` here is a job reported as having failed when
    // it never ran at all.
    expect((await driver.introspect?.job(id))?.lastError).toBeUndefined();
  });
});

/**
 * `jobs_total` was declared in `runtime-metrics.ts` and never emitted, so the series existed and
 * was permanently empty — depth alone cannot tell a drained queue from one nothing ever claimed.
 */
describe('the worker counts what it finished', () => {
  const outcomeOf = (name: string, outcome: string): number | undefined =>
    collectMetrics()
      .metrics.find((metric) => metric.descriptor.name === 'jobs_total')
      ?.points.find(
        (point) => point.attributes['queue'] === name && point.attributes['outcome'] === outcome,
      )?.value;

  const reporter = memoryErrorReporter();

  const runOne = async (options: {
    attempts: number;
    fail: boolean;
    cancelled?: boolean;
  }): Promise<void> => {
    resetJobs();
    const handle = job<{ n: number }>({
      tenant: 'none',
      name: 'countedJob',
      input: passthrough<{ n: number }>(),
      idempotencyKey: ({ n }) => `counted:${n}`,
      retry: { attempts: options.attempts, jitter: 'none' },
      run: async ({ jobId }) => {
        if (options.cancelled === true) await driver.introspect?.cancel?.(jobId);
        if (options.fail) throw new TypeError('the dependency is down');
      },
    });
    const driver = memoryJobDriver();
    await driver.enqueue({
      name: 'countedJob',
      queue: 'default',
      input: { n: 1 },
      idempotencyKey: handle.idempotencyKeyFor({ n: 1 }),
      maxAttempts: options.attempts,
    });
    await jobWorker({
      driver,
      drainOnShutdown: false,
      context: () => ctxOf({ role: 'worker', buildId: 'test' }),
    }).tick();
  };

  beforeEach(() => {
    resetErrorReporting();
    reporter.reset();
    installErrorReporter(reporter);
  });

  afterEach(() => {
    resetJobs();
    resetErrorReporting();
  });

  test('a finished job lands in jobs_total, labelled by queue and outcome', async () => {
    await runOne({ attempts: 3, fail: false });

    expect(outcomeOf('default', 'ok')).toBe(1);
    // Two labels and no more: a label per job name is unbounded in the app's own vocabulary.
    const labels = collectMetrics()
      .metrics.find((metric) => metric.descriptor.name === 'jobs_total')
      ?.points.flatMap((point) => Object.keys(point.attributes));
    expect([...new Set(labels)].sort()).toEqual(['outcome', 'queue']);
  });

  test('an attempt that will be retried counts as failed and reaches no tracker', async () => {
    await runOne({ attempts: 3, fail: true });

    expect(outcomeOf('default', 'failed')).toBe(1);
    expect(outcomeOf('default', 'dead')).toBeUndefined();
    // Recovered from, so not a page: the queue will run it again (`execute-report.ts`).
    expect(reporter.events).toEqual([]);
  });

  test('an exhausted job counts as dead and is reported as an error, not a warning', async () => {
    await runOne({ attempts: 1, fail: true });

    expect(outcomeOf('default', 'dead')).toBe(1);
    expect((reporter.events[0] as ErrorReport).severity).toBe('error');
    expect((reporter.events[0] as ErrorReport).scope.extra?.['retry']).toBe(false);
  });

  test('a job cancelled as it ran is no dead letter, though its body threw', async () => {
    await runOne({ attempts: 1, fail: true, cancelled: true });

    expect(outcomeOf('default', 'dead')).toBeUndefined();
    expect(reporter.events).toEqual([]);
  });
});

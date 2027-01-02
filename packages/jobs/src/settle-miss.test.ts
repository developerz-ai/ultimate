// A settle that lands on nothing says which it was: a job cancelled under its own claim is the
// designed stop, at info; every other miss may be a job that ran twice, and stays a warning. 435 of
// 450 production warnings were cancels, so the 15 that mattered could not be seen.

import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from 'bun:test';
import { ctxOf, frozenClock, logger } from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import type { JobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { executeJob } from './execute';
import { jobsRetried } from './execute-report';
import type { JobExecution } from './execute-result';
import { job, resetJobs } from './job';
import { reportSettleMiss } from './settle-miss';
import { jobWorker } from './worker';

const any: StandardSchemaV1<unknown, object> = {
  '~standard': {
    version: 1,
    vendor: 'ultimate-test',
    validate: (value: unknown) => ({ value: value as object }),
  },
};

let info: Mock<typeof logger.info>;
let warn: Mock<typeof logger.warn>;

beforeEach(() => {
  info = spyOn(logger, 'info');
  warn = spyOn(logger, 'warn');
});

afterEach(() => {
  info.mockRestore();
  warn.mockRestore();
  resetJobs();
});

const said = (spy: Mock<typeof logger.info>, name: string): readonly unknown[] =>
  spy.mock.calls.filter((call) => call[0] === name).map((call) => call[1]);

const claimOnce = async (driver: JobDriver, workerId: string, visibilityTimeoutMs = 30_000) => {
  const [claimed] = await driver.claim({
    queues: ['default'],
    limit: 1,
    visibilityTimeoutMs,
    workerId,
  });
  return claimed ?? expect.unreachable('the row was claimable');
};

interface AttemptOptions {
  readonly attempts?: number;
  readonly visibilityTimeoutMs?: number;
  readonly driver?: JobDriver;
}

/** One attempt whose body does `during` to its own row, then returns or throws. */
async function attempt(
  during: (driver: JobDriver, jobId: string) => Promise<unknown>,
  thrown?: Error,
  { attempts = 3, visibilityTimeoutMs, driver = memoryJobDriver() }: AttemptOptions = {},
): Promise<JobExecution> {
  resetJobs();
  const handle = job({
    name: 'scrape',
    tenant: 'none',
    input: any,
    idempotencyKey: () => 'scrape',
    retry: { attempts },
    run: async ({ jobId }) => {
      await during(driver, jobId);
      if (thrown !== undefined) throw thrown;
    },
  });
  await driver.enqueue({
    name: 'scrape',
    queue: 'default',
    input: {},
    idempotencyKey: 'scrape',
    maxAttempts: attempts,
  });
  const claimed = await claimOnce(driver, 'w1', visibilityTimeoutMs);
  return executeJob({ driver, claimed, handle, ctx: ctxOf({ role: 'worker' }) });
}

const cancel = (driver: JobDriver, id: string) =>
  driver.introspect?.cancel?.(id) ?? expect.unreachable('memory cancels');

describe('a settle that matched no row', () => {
  test('cancelled while it ran: info, whether the body returned or threw', async () => {
    for (const thrown of [undefined, new RangeError('stopped')]) {
      info.mockClear();
      await attempt(cancel, thrown);
      expect(said(info, 'jobs.settle.cancelled')).toMatchObject([
        { job: 'scrape', workerId: 'w1', settling: thrown === undefined ? 'completed' : 'retried' },
      ]);
    }
    expect(said(warn, 'jobs.settle.unowned')).toEqual([]);
  });

  test('a body that cancels its own job and returns completed nothing: no success is counted', async () => {
    for (const compensates of [false, true]) {
      resetJobs();
      const driver = memoryJobDriver();
      const handle = job({
        ...{ name: 'scrape', tenant: 'none', input: any, idempotencyKey: () => 'scrape' },
        ...{ compensates, retry: { attempts: 1 } },
        run: async ({ jobId, step }) => {
          await step.run('fetch', () => 1, compensates ? { compensate: () => undefined } : {});
          await cancel(driver, jobId);
        },
      });
      await driver.enqueue({
        ...{ name: handle.name, queue: 'default', input: {}, idempotencyKey: 'scrape' },
        maxAttempts: 3,
      });
      const worker = jobWorker({
        ...{ driver, drainOnShutdown: false },
        context: () => ctxOf({ role: 'worker', buildId: 'test' }),
      });
      const [execution] = await worker.tick();
      const stopped = compensates ? { turnedRound: true } : { cancelled: true };
      expect(execution).toMatchObject({ outcome: 'completed', ...stopped });
      // Only the attempt that ends the row says it is cancelled.
      expect(execution?.cancelled).toBe(compensates ? undefined : true);
      expect((await worker.stats()).processed).toBe(0);
    }
  });

  test('a body that throws once its cancel turned the run round is no failure, on any try', async () => {
    for (const attempts of [1, 3]) {
      resetJobs();
      const clock = frozenClock('2026-12-30T00:00:00.000Z');
      const driver = memoryJobDriver({ clock });
      const effects: string[] = [];
      const handle = job({
        ...{ name: 'scrape', tenant: 'none', input: any, idempotencyKey: () => 'scrape' },
        ...{ compensates: true, retry: { attempts, backoff: 'fixed', delay: 0, jitter: 'none' } },
        run: async ({ jobId, step }) => {
          const compensate = () => void effects.push('refund');
          await step.run('charge', () => void effects.push('charge'), { compensate });
          await cancel(driver, jobId);
          await Promise.reject(new RangeError('stopped'));
        },
      });
      const { id } = await driver.enqueue({
        ...{ name: handle.name, queue: 'default', input: {}, idempotencyKey: 'scrape' },
        maxAttempts: attempts + 2,
      });
      const worker = jobWorker({
        ...{ driver, clock, drainOnShutdown: false },
        context: () => ctxOf({ role: 'worker', buildId: 'test' }),
      });
      const none = await worker.stats();
      const [stopped] = await worker.tick();
      expect(stopped).toMatchObject({ turnedRound: true });
      expect(stopped?.cancelled).toBeUndefined();
      // Past the lease of the worker it was taken from, the next attempt undoes the charge and ends it.
      clock.advance(3_600_000);
      const [undone] = await worker.tick();
      expect(undone).toMatchObject({ outcome: 'interrupted', cancelled: true });
      expect((await driver.introspect?.job(id))?.state).toBe('cancelled');
      expect(effects).toEqual(['charge', 'refund']);
      const { failed, deadLettered, interrupted, processed } = await worker.stats();
      expect({ ...none, failed, deadLettered, interrupted, processed }).toEqual(none);
    }
  });

  test('a body that ends on its cancel failed nothing: no failure said, counted or reported', async () => {
    const reports: string[] = [];
    const uninstall = installErrorReporter({
      report: ({ error }) => void reports.push(String(error)),
    });
    const retried = spyOn(jobsRetried, 'add');
    try {
      for (const attempts of [1, 3]) {
        const execution = await attempt(cancel, new RangeError('stopped'), { attempts });
        const outcome = attempts === 1 ? 'dead-lettered' : 'retried';
        expect(execution).toMatchObject({ outcome, cancelled: true });
        expect(execution.stopReason).toBe(attempts === 1 ? 'attempts-exhausted' : undefined);
      }
      // Taken by another worker: the row is that one's, and so is the word on how the run ended.
      await attempt((driver) => claimOnce(driver, 'w2'), new RangeError('late'), {
        ...{ attempts: 1, visibilityTimeoutMs: 0 },
      });
      expect(reports).toEqual([]);
      expect(retried).not.toHaveBeenCalled();
      expect(said(warn, 'jobs.attempt.failed')).toHaveLength(1);
    } finally {
      retried.mockRestore();
      uninstall();
    }
  });

  test('said before the attempt is over, however slow the read that names it', async () => {
    const base = memoryJobDriver();
    const introspect = base.introspect ?? expect.unreachable('memory introspects');
    const slow: JobDriver = {
      ...base,
      introspect: {
        ...introspect,
        job: async (id) => {
          // A turn of the event loop: past every microtask the attempt could end on.
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          return introspect.job(id);
        },
      },
    };
    await attempt(cancel, undefined, { driver: slow });
    expect(said(info, 'jobs.settle.cancelled')).toHaveLength(1);
  });

  test('taken by another worker: still a warning, naming the state it is in now', async () => {
    await attempt((driver) => claimOnce(driver, 'w2'), undefined, { visibilityTimeoutMs: 0 });
    expect(said(warn, 'jobs.settle.unowned')).toMatchObject([
      { workerId: 'w1', settling: 'completed', state: 'running' },
    ]);
    expect(said(info, 'jobs.settle.cancelled')).toEqual([]);
  });

  test('taken by another worker and cancelled THERE: this attempt ran beside it, a warning', async () => {
    await attempt(
      async (driver, id) => {
        await claimOnce(driver, 'w2');
        await cancel(driver, id);
      },
      undefined,
      { visibilityTimeoutMs: 0 },
    );
    expect(said(warn, 'jobs.settle.unowned')).toMatchObject([{ state: 'cancelled' }]);
  });

  test('a row no driver reads, whose read fails, or is not back in time, is not assumed cancelled', async () => {
    const driver = memoryJobDriver();
    await driver.enqueue({
      name: 'scrape',
      queue: 'default',
      input: {},
      idempotencyKey: 'k',
      maxAttempts: 3,
    });
    const claimed = await claimOnce(driver, 'w1');
    const miss = { claimed, settling: 'completed', maxWaitMs: 1 };
    await reportSettleMiss({ ...miss, driver: {} });
    const down = new RangeError('down');
    for (const read of [
      () => Promise.reject(down),
      // A driver of an app's own that throws before it answers a promise.
      () => {
        throw down;
      },
      () => new Promise<undefined>(() => undefined),
    ]) {
      const introspect = driver.introspect ?? expect.unreachable('memory introspects');
      await reportSettleMiss({ ...miss, driver: { introspect: { ...introspect, job: read } } });
    }
    expect(said(warn, 'jobs.settle.unowned')).toHaveLength(4);
  });
});

test('a wait that is no number is the default wait: the row is still read, and named', async () => {
  const driver = memoryJobDriver();
  const { id } = await driver.enqueue({
    name: 'scrape',
    queue: 'default',
    input: {},
    idempotencyKey: 'k',
    maxAttempts: 1,
  });
  const claimed = await claimOnce(driver, 'w');
  await driver.introspect?.cancel?.(id);
  // `setTimeout(fn, NaN)` fires after one 1 ms timer: five in a row, armed one by one, end after it.
  const introspect = {
    ...driver.introspect,
    job: async (jobId: string) => {
      for (let turn = 0; turn < 5; turn += 1) await new Promise((next) => setTimeout(next, 1));
      return driver.introspect?.job(jobId);
    },
  } as unknown as JobDriver['introspect'];
  const slow = { ...(introspect === undefined ? {} : { introspect }) };
  await reportSettleMiss({ driver: slow, claimed, settling: 'completed', maxWaitMs: Number.NaN });
  expect(said(info, 'jobs.settle.cancelled')).toHaveLength(1);
});

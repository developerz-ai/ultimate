// A body that was cancelled and does not stop — a vendor client that never reads its signal — is
// let go, by the limiter as by the job. It was not: the holder waited for a borrowed call no
// signal could end, so `stepTimeout` failed the step and the job never settled, never retried, and
// kept renewing the fleet's one slot for as long as the process lived.

import { afterEach, describe, expect, test } from 'bun:test';
import { ctxOf } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { ClaimedJob, JobDriver } from './driver';
import { installJobDriver, resetJobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { executeJob } from './execute';
import { useFakeTime } from './fake-time-fixture';
import type { AnyJobHandle, JobRunArgs } from './job';
import { job, resetJobs } from './job';
import { type JobLimiter, limiter, resetLimiters } from './limiter';
import { limiterLeaseKey } from './limiter-gate';
import { withLimiter } from './limiter-spend';

const time = useFakeTime();

afterEach(() => {
  resetJobDriver();
  resetLimiters();
  resetJobs();
});

const never = (): Promise<string> => new Promise<string>(() => undefined);

const install = (): JobDriver => {
  const driver = memoryJobDriver();
  installJobDriver(driver);
  return driver;
};

const heldOf = (driver: JobDriver, name: string): Promise<number> | undefined =>
  driver.leases?.held(limiterLeaseKey(name, 'concurrency'));

/** One attempt of a job whose body is `run`: how it ended, whenever it does. */
const start = async (
  driver: JobDriver,
  options: {
    limiter?: JobLimiter;
    stepTimeout?: number;
    timeout?: number;
    compensates?: true;
    attempts?: number;
  },
  run: (args: JobRunArgs<object>) => Promise<unknown>,
  signal?: AbortSignal,
): Promise<string> => {
  const { attempts = 2, ...declared } = options;
  const handle = job({
    name: `cancel-${crypto.randomUUID()}`,
    tenant: 'none',
    input: t.object({}),
    idempotencyKey: () => 'k',
    retry: { attempts, jitter: 'none' },
    ...declared,
    run: run as never,
  });
  await driver.enqueue({
    name: handle.name,
    queue: handle.name,
    input: {},
    idempotencyKey: 'k',
    maxAttempts: attempts,
  });
  const [claimed] = await driver.claim({
    queues: [handle.name],
    limit: 1,
    visibilityTimeoutMs: 30_000,
    workerId: 'w',
  });
  const { outcome, code } = await executeJob({
    driver,
    claimed: claimed as ClaimedJob,
    handle: handle as unknown as AnyJobHandle,
    ctx: ctxOf({ role: 'worker', buildId: 'test', ...(signal === undefined ? {} : { signal }) }),
  });
  return `${outcome} ${code ?? ''}`;
};

/** The same, moving time until it ends: one that never settles fails here, which is the finding. */
const attempt = (...args: Parameters<typeof start>): Promise<string> =>
  time.settles(start(...args), 2_000);

describe('a call that ignores its cancellation', () => {
  test('stepTimeout inside job({ limiter }): the attempt fails, is retried, and the slot is free', async () => {
    const driver = install();
    const vendor = limiter('vendor', { concurrency: 1 });
    expect(
      await attempt(driver, { limiter: vendor, stepTimeout: 20 }, ({ step }) =>
        step.run('charge', () => withLimiter(vendor, never)),
      ),
    ).toBe('retried X_JOB_TIMEOUT');
    expect(await heldOf(driver, 'vendor')).toBe(0);
    // Anyone else on the limiter runs: this process's own count was given back too.
    expect(await withLimiter(vendor, () => 'ran')).toBe('ran');
  });

  test('a timed-out step gives back a limiter it took itself', async () => {
    const driver = install();
    const other = limiter('other', { concurrency: 1 });
    expect(
      await attempt(driver, { stepTimeout: 20 }, ({ step }) =>
        step.run('charge', () => withLimiter(other, never)),
      ),
    ).toBe('retried X_JOB_TIMEOUT');
    expect(await heldOf(driver, 'other')).toBe(0);
    expect(await withLimiter(other, () => 'ran')).toBe('ran');
  });

  test("the job's own timeout gives its limiter back though the body never ends", async () => {
    const driver = install();
    const vendor = limiter('vendor', { concurrency: 1 });
    expect(await attempt(driver, { limiter: vendor, timeout: 20 }, never)).toBe(
      'retried X_JOB_TIMEOUT',
    );
    expect(await heldOf(driver, 'vendor')).toBe(0);
    expect(await withLimiter(vendor, () => 'ran')).toBe('ran');
  });

  test("the job's own timeout reaches a limiter taken inside a step", async () => {
    const driver = install();
    const vendor = limiter('vendor', { concurrency: 1 });
    expect(
      await attempt(driver, { timeout: 20 }, ({ step }) =>
        step.run('charge', () => withLimiter(vendor, never)),
      ),
    ).toBe('retried X_JOB_TIMEOUT');
    expect(await heldOf(driver, 'vendor')).toBe(0);
  });

  test('a compensator spends the limiter a timed-out step still hangs under', async () => {
    const driver = install();
    const vendor = limiter('vendor', { concurrency: 1 });
    let refunded = 0;
    const outcome = await attempt(
      driver,
      { limiter: vendor, stepTimeout: 40, compensates: true, attempts: 1 },
      async ({ step }) => {
        await step.run('charge', () => 'charged', {
          compensate: () =>
            withLimiter(vendor, () => {
              refunded += 1;
            }),
        });
        return step.run('ship', () => withLimiter(vendor, never));
      },
    );
    expect(outcome).toBe('dead-lettered X_JOB_TIMEOUT');
    expect(refunded).toBe(1);
  });

  test('a call still queued when its step was given up on never runs', async () => {
    const driver = install();
    const vendor = limiter('vendor', { concurrency: 1 });
    let charged = 0;
    expect(
      await attempt(driver, { limiter: vendor, stepTimeout: 20 }, ({ step }) =>
        step.run('charge', () =>
          Promise.all([
            withLimiter(vendor, never),
            withLimiter(vendor, () => {
              charged += 1;
            }),
          ]),
        ),
      ),
    ).toBe('retried X_JOB_TIMEOUT');
    // The retry charges. This attempt's late call would have been the second one.
    await time.advance(5);
    expect(charged).toBe(0);
  });

  test('given up on, a queued call does not let the next one start beside the one running', async () => {
    const driver = install();
    const vendor = limiter('vendor', { concurrency: 1 });
    let running = 0;
    let peak = 0;
    /** Outside every step, so no step's timeout ends it: it runs to its own end. */
    const call = (ms: number) => () => {
      running += 1;
      peak = Math.max(peak, running);
      return time.sleep(ms).then(() => {
        running -= 1;
      });
    };
    const outcome = await attempt(
      driver,
      { limiter: vendor, stepTimeout: 20 },
      async ({ step }) => {
        const first = withLimiter(vendor, call(80));
        const queued = step.run('gives up', () => withLimiter(vendor, call(1))).catch(() => 'gone');
        // Behind the step's call, which is queued once the step has read its record.
        await time.sleep(5);
        const last = withLimiter(vendor, call(1));
        await Promise.all([first, queued, last]);
      },
    );
    expect(outcome).toBe('completed ');
    expect(peak).toBe(1);
  });
});

// The budget was asked for in time and answered too late: the attempt was handed back meanwhile, so
// no call goes out on it. Kept, its rate row counted for the whole window a start that never was.
describe('a start granted after its deadline', () => {
  const DAY = 86_400_000;
  const rowsOf = async (driver: JobDriver): Promise<readonly (number | undefined)[]> => [
    await driver.leases?.held(limiterLeaseKey('vendor', 'rate')),
    await heldOf(driver, 'vendor'),
  ];

  /** The installed driver, its answers `ms` late: a stalled database. */
  const stalled = (ms: number): JobDriver => {
    const driver = install();
    const leases = driver.leases ?? expect.unreachable('memory has a lease store');
    installJobDriver({
      ...driver,
      leases: {
        ...leases,
        acquire: (...asked) => time.sleep(ms).then(() => leases.acquire(...asked)),
      },
    });
    return driver;
  };

  for (const declared of [true, false]) {
    const where = declared ? 'job({ limiter })' : 'withLimiter in a step';
    test(`${where}: gives its rate back, so the day's budget is still whole`, async () => {
      const driver = stalled(30);
      const vendor = limiter('vendor', { concurrency: 2, rate: { limit: 2, windowMs: DAY } });
      let charged = 0;
      const charge = () => {
        charged += 1;
      };
      for (const _ of ['one', 'two', 'three']) {
        const outcome = declared
          ? await attempt(driver, { limiter: vendor, timeout: 20 }, async () => charge())
          : await attempt(driver, { stepTimeout: 20 }, ({ step }) =>
              step.run('charge', () => withLimiter(vendor, charge)),
            );
        expect(outcome).toBe('retried X_JOB_TIMEOUT');
        await time.advance(100);
        expect(await rowsOf(driver)).toEqual([0, 0]);
      }
      expect(charged).toBe(0);
      installJobDriver(driver);
      expect(await withLimiter(vendor, () => 'ran')).toBe('ran');
      // That one did start, and stays counted.
      expect(await rowsOf(driver)).toEqual([1, 0]);
    });
  }
});

// The other half. Only a deadline stops the job waiting for its body: everything else that aborts
// the run's signal leaves a call that is still on the wire, and it still counts against the cap.
describe('a call that is cancelled, and still running', () => {
  const pending = () => {
    let end = (): void => undefined;
    const settled = new Promise<string>((resolve) => {
      end = () => resolve('ended');
    });
    return { settled, end: () => end() };
  };

  for (const declared of [true, false]) {
    const where = declared ? 'job({ limiter })' : 'withLimiter in a step';
    test(`${where}: a drain or a lost lease keeps the slot until the call ends`, async () => {
      const driver = install();
      const vendor = limiter('vendor', { concurrency: 1 });
      const call = pending();
      const worker = new AbortController();
      const outcome = start(
        driver,
        declared ? { limiter: vendor } : {},
        ({ step }) => step.run('charge', () => withLimiter(vendor, () => call.settled)),
        worker.signal,
      );
      await time.until(async () => (await heldOf(driver, 'vendor')) === 1);
      worker.abort(new Error('the lease was lost'));
      await time.advance(50);
      expect(await heldOf(driver, 'vendor')).toBe(1);
      await expect(withLimiter(vendor, () => 'ran')).rejects.toBeUltimateError('X_RATE_LIMITED');
      call.end();
      await outcome;
      expect(await heldOf(driver, 'vendor')).toBe(0);
      expect(await withLimiter(vendor, () => 'ran')).toBe('ran');
    });
  }

  test('an attempt that failed beside it keeps its slot until the call ends', async () => {
    const driver = install();
    const vendor = limiter('vendor', { concurrency: 1 });
    const call = pending();
    const outcome = await attempt(driver, {}, () =>
      Promise.all([
        withLimiter(vendor, () => call.settled),
        time.sleep(5).then(() => Promise.reject(new Error('the sibling failed'))),
      ]),
    );
    expect(outcome).toStartWith('retried');
    expect(await heldOf(driver, 'vendor')).toBe(1);
    call.end();
    await time.flush();
    expect(await heldOf(driver, 'vendor')).toBe(0);
  });
});

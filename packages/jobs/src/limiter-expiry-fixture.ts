// What a `limiter()` refusal does to a job's `expiresAt`, once over every driver: memory
// (`limiter-expiry.test.ts`), Postgres (`.job.test.ts`), Redis (`.live.test.ts`). Refused BEFORE its
// body, or its store gave no answer there, the run never started and its start-by time still stands;
// refused by a call INSIDE the body, it did start, and may have charged a card.

import { expect, test } from 'bun:test';
import { ctxOf } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { ClaimedJob, JobDriver, JobRecord } from './driver';
import { installJobDriver, resetJobDriver } from './driver';
import type { ExpiryHarness } from './driver-expiry-fixture';
import { DriverUnavailableError, JobDrainedError } from './errors';
import { executeJob } from './execute';
import type { AnyJobHandle, JobRunArgs } from './job';
import { job, resetJobs } from './job';
import { type JobLimiter, limiter, resetLimiters } from './limiter';
import { limiterLeaseKey } from './limiter-gate';
import { withLimiter } from './limiter-spend';

const HOUR = 3_600_000;

/** The slot is taken and the answer never comes back: a reset connection, a pool timeout. */
const slotAnswerLost = (driver: JobDriver): JobDriver => {
  const { leases } = driver;
  if (leases === undefined)
    return expect.unreachable('the harness hands every driver a lease store');
  return {
    ...driver,
    leases: {
      ...leases,
      acquire: async (...asked) => {
        await leases.acquire(...asked);
        throw new DriverUnavailableError({
          driver: 'lease store',
          cause: 'reset',
          fix: 'x doctor',
        });
      },
    },
  };
};

export function limiterExpiryScenarios(label: string, harness: ExpiryHarness): void {
  /** One refused attempt, then a claim past `expiresAt`: who was handed out, who was buried. */
  const refusedThenLate = async (
    options: { limiter?: JobLimiter; drained?: true; storeDown?: true; attempts?: number },
    run: (args: JobRunArgs<object>) => Promise<unknown>,
  ) => {
    const driver = await harness.driver();
    installJobDriver(options.storeDown ? slotAnswerLost(driver) : driver);
    try {
      // A peer elsewhere in the fleet holds the vendor's one slot.
      if (options.storeDown === undefined) {
        await driver.leases?.acquire(limiterLeaseKey('vendor', 'concurrency'), 1, HOUR, 'peer');
      }
      const handle = job({
        name: 'expiry.limited',
        tenant: 'none',
        input: t.object({}),
        idempotencyKey: () => 'k',
        retry: { attempts: options.attempts ?? 3, jitter: 'none' },
        ...(options.limiter === undefined ? {} : { limiter: options.limiter }),
        run: run as never,
      }) as unknown as AnyJobHandle;
      await driver.enqueue({
        name: handle.name,
        queue: 'expiry',
        input: {},
        idempotencyKey: 'k',
        maxAttempts: options.attempts ?? 3,
        expiresAt: (await harness.now(driver)) + 60_000,
      });
      const buried: JobRecord[] = [];
      const claim = (from: JobDriver): Promise<readonly ClaimedJob[]> =>
        from.claim({
          queues: ['expiry'],
          limit: 10,
          visibilityTimeoutMs: 30_000,
          workerId: 'w-expiry',
          onExhausted: (rows) => buried.push(...rows),
        });
      const [claimed] = await claim(driver);
      if (claimed === undefined) return expect.unreachable('the fresh row was claimable');
      const drain = new AbortController();
      if (options.drained) drain.abort(new JobDrainedError({ workerId: 'w', signal: 'SIGTERM' }));
      const { outcome, code } = await executeJob({
        driver,
        claimed,
        handle,
        ctx: ctxOf({ role: 'worker', buildId: 'test', signal: drain.signal }),
      });
      await harness.elapse(driver, 120_000);
      const again = await claim(driver);
      return { outcome, code, again: again.length, buried: buried.map((row) => row.lastError) };
    } finally {
      resetJobDriver();
      resetLimiters();
      resetJobs();
    }
  };

  const EXPIRED = { code: 'X_RATE_LIMITED', again: 0, buried: ['expired'] };

  test(`${label}: refused before its body, a job past expiresAt is settled expired, never run`, async () => {
    let ran = 0;
    const body = async () => {
      ran += 1;
    };
    const vendor = () => limiter('vendor', { concurrency: 1 });
    expect(await refusedThenLate({ limiter: vendor() }, body)).toEqual({
      outcome: 'retried',
      ...EXPIRED,
    });
    // The drain cut in while the budget was being asked: nothing had started then either.
    expect(await refusedThenLate({ limiter: vendor(), drained: true }, body)).toEqual({
      outcome: 'interrupted',
      ...EXPIRED,
    });
    expect(ran).toBe(0);
  });

  test(`${label}: refused inside its body, a job past expiresAt still runs: it may have charged`, async () => {
    let charged = 0;
    const outcome = await refusedThenLate({ limiter: limiter('own', { concurrency: 1 }) }, () => {
      charged += 1;
      return withLimiter(limiter('vendor', { concurrency: 1 }), () => 'receipt');
    });
    expect(charged).toBe(1);
    expect(outcome).toEqual({ outcome: 'retried', code: 'X_RATE_LIMITED', again: 1, buried: [] });
  });

  test(`${label}: another job's refusal, run from this body, is not this job's`, async () => {
    let charged = 0;
    const outcome = await refusedThenLate({}, (args) => {
      charged += 1;
      const inner = job({
        name: 'expiry.inner',
        tenant: 'none',
        input: t.object({}),
        idempotencyKey: () => 'inner',
        retry: { attempts: 1 },
        limiter: limiter('vendor', { concurrency: 1 }),
        run: async () => undefined,
      });
      return inner.run(args as never);
    });
    expect(charged).toBe(1);
    expect(outcome).toEqual({ outcome: 'retried', code: 'X_RATE_LIMITED', again: 1, buried: [] });
  });

  test(`${label}: a slot write that failed started nothing: no attempt spent, and expiresAt stands`, async () => {
    let ran = 0;
    const vendor = limiter('vendor', { concurrency: 1 });
    const { outcome, again, buried } = await refusedThenLate(
      { limiter: vendor, storeDown: true, attempts: 1 },
      async () => {
        ran += 1;
      },
    );
    // Its only attempt, and not dead: the store was down, the job had not run.
    expect({ outcome, again, buried, ran }).toEqual({
      outcome: 'retried',
      again: 0,
      buried: ['expired'],
      ran: 0,
    });
  });

  test(`${label}: the same failure inside the body is an attempt like any other`, async () => {
    let charged = 0;
    const { outcome, again, buried } = await refusedThenLate({ storeDown: true }, () => {
      charged += 1;
      return withLimiter(limiter('vendor', { concurrency: 1 }), () => 'receipt');
    });
    expect({ outcome, again, buried, charged }).toEqual({
      outcome: 'retried',
      again: 1,
      buried: [],
      charged: 1,
    });
  });
}

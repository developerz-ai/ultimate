// `onSettled` at least once (J11): a worker killed between its settle and the hook leaves a debt
// the leader re-drives once, `redriven: true`; a hook that returned paid its debt, so no pass
// re-drives it. Memory driver, fake clock: the grace passes by assignment, never by a sleep.

import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type { Clock, Ctx } from '@ultimat3/core';
import { ctxOf, isUltimateError, logger } from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import { type JsonValue, type StandardSchemaV1, t } from '@ultimat3/schema';
import type { JobDriver, SettleDebt } from './driver';
import { memoryJobDriver } from './driver-memory';
import { executeJob } from './execute';
import { job, resetJobs } from './job';
import { redriveLostSettles, SETTLE_GRACE_FACTOR } from './settle-redrive';
import type { JobSettled } from './settled';
import { ON_SETTLED_ATTEMPTS, ON_SETTLED_TIMEOUT_MS } from './settled';

interface OrgInput {
  readonly orgId: string;
}

const passthrough: StandardSchemaV1<unknown, OrgInput> = {
  '~standard': {
    version: 1,
    vendor: 'ultimate-test',
    validate: (value: unknown) => ({ value: value as OrgInput }),
  },
};

const GRACE_MS = ON_SETTLED_TIMEOUT_MS * SETTLE_GRACE_FACTOR;

const fakeClock = (): Clock & { advance(ms: number): void } => {
  let current = Date.UTC(2026, 10, 12);
  return {
    now: () => new Date(current),
    monotonic: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
};

const context = (): Ctx => ctxOf({ role: 'scheduler', buildId: 'test' });

/** A job whose hook records what it was told; `fail` makes its body throw, `returns` its result. */
function hookedJob(
  told: JobSettled<OrgInput, string | undefined>[],
  fail = false,
  returns: string | undefined = undefined,
) {
  return job<OrgInput, string | undefined>({
    name: 'notifyOrg',
    tenant: 'none',
    input: passthrough,
    idempotencyKey: ({ orgId }) => `notify:${orgId}`,
    retry: { attempts: 1, deadLetter: true },
    run: () => (fail ? Promise.reject(new TypeError('provider down')) : Promise.resolve(returns)),
    onSettled: (settled) => {
      told.push(settled);
      return Promise.resolve();
    },
  });
}

/** The memory driver with its debt's `clear` refused: a worker that died before paying. */
function unpaid(driver: JobDriver): { readonly driver: JobDriver; readonly cleared: unknown[][] } {
  const debt = driver.settleDebt;
  if (debt === undefined) return expect.unreachable('the memory driver records the debt');
  const cleared: unknown[][] = [];
  const dying: SettleDebt = {
    takeLost: (jobs, limit) => debt.takeLost(jobs, limit),
    clear: (...args) => {
      cleared.push(args);
      return Promise.resolve(false);
    },
  };
  return { driver: { ...driver, settleDebt: dying }, cleared };
}

async function claimOne(driver: JobDriver) {
  await driver.enqueue({
    name: 'notifyOrg',
    queue: 'default',
    input: { orgId: 'org-7' },
    idempotencyKey: 'notify:org-7',
    maxAttempts: 1,
  });
  const [claimed] = await driver.claim({
    queues: ['default'],
    limit: 1,
    visibilityTimeoutMs: 30_000,
    workerId: 'w1',
  });
  if (claimed === undefined) return expect.unreachable('the row is claimable');
  return claimed;
}

afterEach(() => {
  resetJobs();
  mock.restore();
});

describe('redriveLostSettles', () => {
  test('an ack whose worker died before the hook is re-driven once, redriven: true', async () => {
    spyOn(logger, 'warn').mockImplementation(() => undefined);
    const clock = fakeClock();
    const told: JobSettled<OrgInput, string | undefined>[] = [];
    hookedJob(told);
    const driver = memoryJobDriver({ clock });
    const claimed = await claimOne(driver);
    // Killed between the two: the ack recorded the debt, and the hook never ran.
    const by = { workerId: 'w1', claim: claimed.claim, owesSettle: true };
    expect(await driver.ack(claimed.id, by)).toBe(true);
    expect(await redriveLostSettles({ driver, context })).toBe(0);
    clock.advance(GRACE_MS);
    expect(await redriveLostSettles({ driver, context })).toBe(1);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      outcome: 'completed',
      redriven: true,
      reason: 'lost',
      result: undefined,
      jobId: claimed.id,
      input: { orgId: 'org-7' },
    });
    // Paid by the hook's return: a second reaper pass, past another grace, finds nothing.
    clock.advance(GRACE_MS);
    expect(await redriveLostSettles({ driver, context })).toBe(0);
    expect(told).toHaveLength(1);
  });

  test('executeJob records the debt on its ack and pays it once the hook returns', async () => {
    const clock = fakeClock();
    const told: JobSettled<OrgInput, string | undefined>[] = [];
    const handle = hookedJob(told);
    const { driver, cleared } = unpaid(memoryJobDriver({ clock }));
    const claimed = await claimOne(driver);
    await executeJob({ driver, claimed, handle, ctx: context(), clock });
    expect(told.map((each) => [each.outcome, each.redriven])).toEqual([['completed', undefined]]);
    expect(cleared).toEqual([[claimed.id, claimed.claim]]);
    // The clear was refused, so the debt stands and the leader re-drives it past the grace.
    clock.advance(GRACE_MS);
    expect(await redriveLostSettles({ driver, context })).toBe(1);
    expect(told[1]).toMatchObject({ outcome: 'completed', redriven: true, reason: 'lost' });
  });

  test('a returned value stays in memory when the job has no replay projection', async () => {
    const clock = fakeClock();
    const told: JobSettled<OrgInput, string | undefined>[] = [];
    const handle = hookedJob(told, false, 'sent');
    const { driver, cleared } = unpaid(memoryJobDriver({ clock }));
    const ack = spyOn(driver, 'ack');
    const claimed = await claimOne(driver);
    await executeJob({ driver, claimed, handle, ctx: context(), clock });
    expect(told).toMatchObject([{ outcome: 'completed', result: 'sent' }]);
    expect(cleared).toEqual([[claimed.id, claimed.claim]]);
    expect(ack.mock.calls[0]?.[1]?.settleResult).toBeUndefined();
    clock.advance(GRACE_MS);
    expect(await redriveLostSettles({ driver, context })).toBe(1);
    expect(told[1]).toMatchObject({ outcome: 'completed', redriven: true, result: undefined });
  });

  test('the live hook receives the result and the replay receives only the stored projection', async () => {
    const clock = fakeClock();
    const at = new Date(Date.UTC(2026, 10, 12, 9, 30));
    const returned = { at, internal: 'local diagnostic' };
    const live: unknown[] = [];
    const redriven: unknown[] = [];
    const handle = job<OrgInput, typeof returned, { at: string }>({
      name: 'notifyOrg',
      tenant: 'none',
      input: passthrough,
      idempotencyKey: ({ orgId }) => `notify:${orgId}`,
      retry: { attempts: 1 },
      run: () => Promise.resolve(returned),
      settleReplay: {
        schema: t.object({ at: t.string }),
        project: (result) => ({ at: result.at.toISOString() }),
      },
      onSettled: (settled) => {
        if (settled.outcome !== 'completed') return Promise.resolve();
        if (settled.redriven === true) redriven.push(settled.result);
        else live.push(settled.result, 'redriven' in settled, 'reason' in settled);
        return Promise.resolve();
      },
    });
    const { driver } = unpaid(memoryJobDriver({ clock }));
    const ack = spyOn(driver, 'ack');
    const claimed = await claimOne(driver);
    await executeJob({ driver, claimed, handle, ctx: context(), clock });
    expect(live).toEqual([returned, false, false]);
    expect(ack.mock.calls[0]?.[1]?.settleResult).toBe(JSON.stringify({ at: at.toISOString() }));
    clock.advance(GRACE_MS);
    expect(await redriveLostSettles({ driver, context })).toBe(1);
    expect(redriven).toEqual([{ at: at.toISOString() }]);
  });

  test('stores the schema input and transforms it for the replay hook', async () => {
    const clock = fakeClock();
    const replayed: unknown[] = [];
    const handle = job<OrgInput, string, 'queued'>({
      name: 'notifyOrg',
      tenant: 'none',
      input: passthrough,
      idempotencyKey: ({ orgId }) => `notify:${orgId}`,
      retry: { attempts: 1 },
      run: () => Promise.resolve('draft'),
      settleReplay: {
        schema: {
          '~standard': {
            version: 1,
            vendor: 'ultimate-test',
            validate: (value) =>
              value === 'draft' ? { value: 'queued' } : { issues: [{ message: 'expected draft' }] },
          },
        },
        project: (value) => value,
      },
      onSettled: async (settlement) => {
        if (settlement.outcome === 'completed' && settlement.redriven) {
          replayed.push(settlement.result);
        }
      },
    });
    const { driver } = unpaid(memoryJobDriver({ clock }));
    const ack = spyOn(driver, 'ack');
    await executeJob({ driver, claimed: await claimOne(driver), handle, ctx: context(), clock });
    expect(ack.mock.calls[0]?.[1]?.settleResult).toBe(JSON.stringify('draft'));
    clock.advance(GRACE_MS);
    expect(await redriveLostSettles({ driver, context })).toBe(1);
    expect(replayed).toEqual(['queued']);
  });

  test('a returned null survives the re-drive as null, not as undefined', async () => {
    const clock = fakeClock();
    const told: JobSettled<OrgInput, unknown, JsonValue>[] = [];
    job<OrgInput, null, JsonValue>({
      name: 'notifyOrg',
      tenant: 'none',
      input: passthrough,
      idempotencyKey: ({ orgId }) => `notify:${orgId}`,
      retry: { attempts: 1 },
      run: () => Promise.resolve(null),
      settleReplay: { schema: t.json(), project: (result) => result },
      onSettled: (settled) => {
        told.push(settled);
        return Promise.resolve();
      },
    });
    const driver = memoryJobDriver({ clock });
    const claimed = await claimOne(driver);
    await driver.ack(claimed.id, {
      workerId: 'w1',
      claim: claimed.claim,
      owesSettle: true,
      settleResult: 'null',
    });
    clock.advance(GRACE_MS);
    expect(await redriveLostSettles({ driver, context })).toBe(1);
    expect(told[0]).toMatchObject({ redriven: true, result: null });
  });

  test.each([new Date(Number.NaN), { total: Number.NaN }])(
    'a lossy projection is absent on replay: %p',
    async (value) => {
      const clock = fakeClock();
      const told: unknown[] = [];
      const handle = job<OrgInput, unknown, JsonValue>({
        name: 'notifyOrg',
        tenant: 'none',
        input: passthrough,
        idempotencyKey: ({ orgId }) => `notify:${orgId}`,
        retry: { attempts: 1 },
        run: () => Promise.resolve(value),
        settleReplay: { schema: t.json(), project: (result) => result as JsonValue },
        async onSettled(settled) {
          if (settled.outcome === 'completed') told.push(settled.result);
        },
      });
      const { driver } = unpaid(memoryJobDriver({ clock }));
      const claimed = await claimOne(driver);
      await executeJob({ driver, claimed, handle, ctx: context(), clock });
      clock.advance(GRACE_MS);
      expect(await redriveLostSettles({ driver, context })).toBe(1);
      expect(told).toEqual([value, undefined]);
    },
  );

  test('a projection from an older schema does not reach the hook as the new type', async () => {
    const clock = fakeClock();
    const told: unknown[] = [];
    job({
      name: 'notifyOrg',
      tenant: 'none',
      input: passthrough,
      idempotencyKey: ({ orgId }) => `notify:${orgId}`,
      retry: { attempts: 1 },
      run: () => Promise.resolve('two'),
      settleReplay: {
        schema: t.object({ rows: t.string }),
        project: (rows) => ({ rows }),
      },
      async onSettled(settled) {
        if (settled.outcome === 'completed' && settled.redriven === true) {
          told.push(settled.result?.rows.trim());
        }
      },
    });
    const driver = memoryJobDriver({ clock });
    const claimed = await claimOne(driver);
    await driver.ack(claimed.id, {
      workerId: 'w1',
      claim: claimed.claim,
      owesSettle: true,
      settleResult: '{"rows":2}',
    });
    clock.advance(GRACE_MS);
    expect(await redriveLostSettles({ driver, context })).toBe(1);
    expect(told).toEqual([undefined]);
  });

  test('a completed debt with obsolete input skips its hook and is cleared', async () => {
    const clock = fakeClock();
    const hook = mock(() => Promise.resolve());
    job({
      name: 'notifyOrg',
      tenant: 'none',
      input: t.object({ orgId: t.string, requiredNow: t.string }),
      idempotencyKey: ({ orgId }) => `notify:${orgId}`,
      retry: { attempts: 1 },
      async run() {},
      onSettled: hook,
    });
    const driver = memoryJobDriver({ clock });
    const claimed = await claimOne(driver);
    await driver.ack(claimed.id, { workerId: 'w1', claim: claimed.claim, owesSettle: true });
    clock.advance(GRACE_MS);
    expect(await redriveLostSettles({ driver, context })).toBe(1);
    expect(hook).not.toHaveBeenCalled();
    clock.advance(GRACE_MS);
    expect(await redriveLostSettles({ driver, context })).toBe(0);
  });

  test('a dead letter is owed too, and re-driven with its recorded failure', async () => {
    spyOn(logger, 'warn').mockImplementation(() => undefined);
    spyOn(logger, 'error').mockImplementation(() => undefined);
    const clock = fakeClock();
    const told: JobSettled<OrgInput, string | undefined>[] = [];
    const handle = hookedJob(told, true);
    const { driver } = unpaid(memoryJobDriver({ clock }));
    const claimed = await claimOne(driver);
    await executeJob({ driver, claimed, handle, ctx: context(), clock });
    clock.advance(GRACE_MS);
    expect(await redriveLostSettles({ driver, context })).toBe(1);
    expect(told.map((each) => [each.outcome, each.redriven])).toEqual([
      ['dead-lettered', undefined],
      ['dead-lettered', true],
    ]);
    expect(told[1]).toMatchObject({ reason: 'lost', error: expect.stringContaining('provider') });
  });

  test('a hook whose every try failed is told once more by the leader, and then given up', async () => {
    for (const comesBack of [true, false]) {
      resetJobs();
      const clock = fakeClock();
      const driver = memoryJobDriver({ clock });
      let calls = 0;
      let down = true;
      const handle = job<OrgInput>({
        name: 'refundOrg',
        tenant: 'none',
        input: passthrough,
        idempotencyKey: ({ orgId }) => `refund:${orgId}`,
        retry: { attempts: 1 },
        run: () => Promise.reject(new TypeError('provider down')),
        onSettled: () => {
          calls += 1;
          return down ? Promise.reject(new TypeError('database down')) : Promise.resolve();
        },
      });
      const reports: string[] = [];
      const uninstall = installErrorReporter({
        report: ({ error, severity }) => {
          if (isUltimateError(error)) reports.push(`${severity} ${error.code}`);
        },
      });
      const redrive = () => redriveLostSettles({ driver, context, jobs: [handle], clock });
      try {
        const input = { orgId: 'org-1' };
        await driver.enqueue({
          ...{ name: handle.name, queue: 'default', input, idempotencyKey: 'k', maxAttempts: 1 },
        });
        const [claimed] = await driver.claim({
          ...{ queues: ['default'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w1' },
        });
        if (claimed === undefined) return expect.unreachable('the row was claimable');
        await executeJob({ driver, claimed, handle, ctx: context(), clock });
        expect(calls).toBe(ON_SETTLED_ATTEMPTS);
        expect(await redrive()).toBe(0);

        down = !comesBack;
        clock.advance(GRACE_MS + 1);
        expect(await redrive()).toBe(1);
        expect(calls).toBe(ON_SETTLED_ATTEMPTS + (comesBack ? 1 : ON_SETTLED_ATTEMPTS));
        expect(reports).toEqual([
          'warning X_JOB_ON_SETTLED_FAILED',
          ...(comesBack ? [] : ['error X_JOB_ON_SETTLED_FAILED']),
        ]);
        // Paid either way: a hook that keeps throwing is not told for ever.
        clock.advance(GRACE_MS + 1);
        expect(await redrive()).toBe(0);
      } finally {
        uninstall();
      }
    }
  });

  // Cut off at its ceiling and not over: a hook that ignores its signal goes on, does its work, and was
  // told of the ending a second time — beside itself, when it took long enough.
  test('a hook that outlasted its ceiling is not told again, whatever its tries before did', async () => {
    const said = spyOn(logger, 'error').mockImplementation(() => undefined);
    for (const threwFirst of [false, true]) {
      resetJobs();
      const clock = fakeClock();
      const driver = memoryJobDriver({ clock });
      const working = Promise.withResolvers<void>();
      let calls = 0;
      const handle = job<OrgInput>({
        name: 'refundOrg',
        tenant: 'none',
        input: passthrough,
        idempotencyKey: ({ orgId }) => `refund:${orgId}`,
        retry: { attempts: 1 },
        onSettledTimeout: 20,
        run: () => Promise.resolve(),
        onSettled: () => {
          calls += 1;
          if (threwFirst && calls === 1) return Promise.reject(new TypeError('database down'));
          return working.promise;
        },
      });
      const input = { orgId: 'org-1' };
      await driver.enqueue({
        ...{ name: handle.name, queue: 'default', input, idempotencyKey: 'k', maxAttempts: 1 },
      });
      const [claimed] = await driver.claim({
        ...{ queues: ['default'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w1' },
      });
      if (claimed === undefined) return expect.unreachable('the row was claimable');
      await executeJob({ driver, claimed, handle, ctx: context(), clock });
      const once = threwFirst ? 2 : 1;
      expect(calls).toBe(once);
      clock.advance(GRACE_MS + 1);
      expect(await redriveLostSettles({ driver, context, jobs: [handle], clock })).toBe(0);
      expect(calls).toBe(once);
      working.resolve();
    }
    // Nobody tells it again, and the line says so.
    expect(said.mock.calls.map(([, fields]) => fields?.['again'])).toEqual([false, false]);
  });

  test('no hooked job, no statement: the debt is never asked', async () => {
    job<OrgInput>({
      name: 'plain',
      tenant: 'none',
      input: passthrough,
      idempotencyKey: ({ orgId }) => orgId,
      retry: { attempts: 1 },
      run: () => Promise.resolve(),
    });
    const inner = memoryJobDriver();
    let asked = 0;
    const debt: SettleDebt = {
      clear: () => Promise.resolve(false),
      takeLost: () => {
        asked += 1;
        return Promise.resolve([]);
      },
    };
    expect(await redriveLostSettles({ driver: { ...inner, settleDebt: debt }, context })).toBe(0);
    expect(asked).toBe(0);
  });
});

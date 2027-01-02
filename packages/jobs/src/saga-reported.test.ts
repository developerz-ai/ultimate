// What the error tracker hears of a run that failed for good and had steps to undo: its failure once,
// however many attempts the undo takes and whoever makes them.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, frozenClock } from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import { t } from '@ultimat3/schema';
import type { ClaimedJob, JobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { JobDrainedError, LeaseLostError } from './errors';
import { UNWINDING_STEP } from './errors-saga';
import { executeJob } from './execute';
import { useFakeTime } from './fake-time-fixture';
import type { AnyJobHandle, JobRunArgs } from './job';
import { job, resetJobs } from './job';
import { enqueuedAttempts, UNWIND_MARGIN } from './retry';
import { loopTurn } from './watched-wait';

const LEASE_MS = 30_000;
/** What a step's own call out raises: input to the runner. */
const SMTP_DOWN = new RangeError('smtp down');
const BANK_DOWN = new RangeError('bank down');
const RESET = new TypeError('connection reset');
/** A record is written three times, with a pause in between, before its attempt gives up. */
const TRIES = 3;

const time = useFakeTime();

let reports: string[] = [];
let uninstall = (): void => undefined;
beforeEach(() => {
  reports = [];
  uninstall = installErrorReporter({ report: ({ error }) => void reports.push(String(error)) });
});
afterEach(() => {
  uninstall();
  resetJobs();
});

/** A charge, a mail that fails for good, and a refund that does what `refund` does, a call each. */
async function order(
  refund: (call: number) => unknown,
  { once = false, beside }: { once?: boolean; beside?: () => Promise<unknown> } = {},
) {
  const clock = frozenClock('2026-12-29T00:00:00.000Z');
  const driver = memoryJobDriver({ clock });
  let calls = 0;
  const handle = job<object>({
    ...{ name: 'order', tenant: 'none', input: t.object({}), idempotencyKey: () => 'k' },
    compensates: true,
    retry: { attempts: 1, backoff: 'fixed', delay: 0, jitter: 'none' },
    run: async ({ step }: JobRunArgs<object>) => {
      const compensate = () => {
        calls += 1;
        return refund(calls);
      };
      await step.run('charge', () => 'paid', { compensate, once });
      if (beside !== undefined) {
        const atWork = Promise.withResolvers<void>();
        const parcel = () => {
          atWork.resolve();
          return beside();
        };
        // A replay answers without calling it.
        void step.run('parcel', parcel).then(() => atWork.resolve(), atWork.resolve);
        await atWork.promise;
      }
      throw SMTP_DOWN;
    },
  }) as unknown as AnyJobHandle;
  const { runId } = await driver.enqueue({
    ...{ name: 'order', queue: 'default', input: {}, idempotencyKey: 'k' },
    maxAttempts: enqueuedAttempts(handle.retry, true),
  });
  const claim = async (workerId: string): Promise<ClaimedJob | undefined> => {
    clock.advance(LEASE_MS + 1);
    const how = { queues: ['default'], limit: 1, visibilityTimeoutMs: LEASE_MS, workerId };
    return (await driver.claim(how))[0];
  };
  const run = (claimed: ClaimedJob, over: Partial<JobDriver> = {}, signal?: AbortSignal) =>
    executeJob({
      ...{ driver: { ...driver, ...over }, claimed, handle, clock },
      ctx: ctxOf({ role: 'worker', buildId: 'test', ...(signal === undefined ? {} : { signal }) }),
    });
  return { driver, runId, claim, run };
}

const due = async (
  claim: (workerId: string) => Promise<ClaimedJob | undefined>,
  workerId: string,
): Promise<ClaimedJob> => (await claim(workerId)) ?? expect.unreachable('the row was due');

describe('what is reported of a run that failed and is undone', () => {
  test('undone at once: its failure', async () => {
    const { claim, run } = await order(() => undefined);
    expect((await run(await due(claim, 'a'))).outcome).toBe('dead-lettered');
    expect(reports).toEqual([String(SMTP_DOWN)]);
  });

  test('undone at the second try: its failure, once', async () => {
    const { claim, run } = await order((call) => {
      if (call === 1) throw BANK_DOWN;
    });
    expect((await run(await due(claim, 'a'))).outcome).toBe('retried');
    expect((await run(await due(claim, 'b'))).outcome).toBe('dead-lettered');
    expect(reports).toEqual([String(SMTP_DOWN)]);
  });

  test('a worker killed in the middle of the undo: its failure, once', async () => {
    const inRefund = Promise.withResolvers<void>();
    const { claim, run } = await order((call) => {
      if (call > 1) return;
      inRefund.resolve();
      // It never comes back, and neither does anything behind it.
      return new Promise(() => undefined);
    });
    void run(await due(claim, 'a'));
    await inRefund.promise;
    expect((await run(await due(claim, 'b'))).outcome).toBe('dead-lettered');
    expect(reports).toEqual([String(SMTP_DOWN)]);
  });

  test('a deploy in the middle of the undo: its failure, once', async () => {
    const worker = new AbortController();
    const { claim, run } = await order((call) => {
      if (call > 1) return;
      worker.abort(new JobDrainedError({ workerId: 'a', signal: 'SIGTERM' }));
      throw BANK_DOWN;
    });
    expect((await run(await due(claim, 'a'), {}, worker.signal)).outcome).toBe('interrupted');
    expect((await run(await due(claim, 'b'))).outcome).toBe('dead-lettered');
    expect(reports).toEqual([String(SMTP_DOWN)]);
  });

  // The process may be gone before that step is over: a drain gives what is left a second or two.
  test('a deploy while the undo waits for a step beside the failed one: its failure, once', async () => {
    const worker = new AbortController();
    const marked = Promise.withResolvers<void>();
    const parcel = Promise.withResolvers<void>();
    const refund = (call: number) => {
      if (call === 1) throw BANK_DOWN;
    };
    const { driver, claim, run } = await order(refund, { beside: () => parcel.promise });
    const put: JobDriver['steps']['put'] = async (record, by) => {
      await driver.steps.put(record, by);
      if (record.name === UNWINDING_STEP) marked.resolve();
    };
    const steps = { ...driver.steps, put };
    const first = run(await due(claim, 'a'), { steps }, worker.signal);
    await marked.promise;
    await loopTurn();
    worker.abort(new JobDrainedError({ workerId: 'a', signal: 'SIGTERM' }));
    expect(reports).toEqual([String(SMTP_DOWN)]);
    parcel.resolve();
    expect((await first).outcome).toBe('interrupted');
    expect((await run(await due(claim, 'b'))).outcome).toBe('dead-lettered');
    expect(reports).toEqual([String(SMTP_DOWN)]);
  });

  test('an undo that fails to the end is reported once, though the last try outlived its lease', async () => {
    const last = 1 + UNWIND_MARGIN;
    const { driver, claim, run } = await order(async (call) => {
      // The claim that finds it lapsed buries the row, and runs nothing.
      if (call === last) expect(await claim('late')).toBeUndefined();
      throw BANK_DOWN;
    });
    for (let tries = 1; tries <= last; tries += 1) await run(await due(claim, 'w'));
    expect((await driver.introspect?.list())?.map((row) => row.state)).toEqual(['dead']);
    expect(reports).toHaveLength(2);
    expect(reports[0]).toBe(String(SMTP_DOWN));
    expect(reports[1]).toContain('X_JOB_COMPENSATION_FAILED');
  });

  test('a charge nobody can say was made is reported by the worker that has the run, once', async () => {
    const { driver, runId, claim, run } = await order(() => undefined, { once: true });
    // The worker before was killed inside the charge.
    await driver.steps.put({ runId, name: 'charge', status: 'started', startedAt: 1, attempts: 1 });
    const taken: ClaimedJob[] = [];
    // Its lease lapses as it settles.
    await run(await due(claim, 'a'), {
      nack: async (id, options) => {
        taken.push(await due(claim, 'b'));
        return driver.nack(id, options);
      },
    });
    expect(reports).toEqual([]);
    await run(taken[0] ?? expect.unreachable('the run was taken over'));
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain('X_JOB_COMPENSATION_FAILED');
  });

  /** The steps of a store that does `meets` with the mark of the undo, a try each, and takes it after that. */
  const marking = (driver: JobDriver, meets: readonly ('lost' | 'refused' | 'taken over')[]) => {
    let nth = 0;
    const put: JobDriver['steps']['put'] = async (record, by) => {
      const meet = record.name === UNWINDING_STEP ? meets[nth++] : undefined;
      if (meet === 'taken over') throw new LeaseLostError({ job: 'order', jobId: 'j' });
      if (meet !== 'refused') await driver.steps.put(record, by);
      if (meet !== undefined) throw RESET;
    };
    return { steps: { ...driver.steps, put } };
  };
  const settles = <T>(work: Promise<T>): Promise<T> => time.settles(work, 30_000, 50);

  test('the mark of the undo is stored and its answer lost: undone at once, its failure told', async () => {
    const { driver, claim, run } = await order(() => undefined);
    const first = run(await due(claim, 'a'), marking(driver, ['lost']));
    expect((await settles(first)).outcome).toBe('dead-lettered');
    expect(reports).toEqual([String(SMTP_DOWN)]);
  });

  for (const [what, meets] of [
    ['stored, and no answer ever comes', Array(TRIES).fill('lost')],
    ['not stored, and the store stays down', Array(TRIES).fill('refused')],
    ['stored, and the run taken over before it is asked again', ['lost', 'taken over']],
  ] as const) {
    test(`the mark of the undo is ${what}: its failure, once`, async () => {
      const { driver, claim, run } = await order(() => undefined);
      await settles(run(await due(claim, 'a'), marking(driver, meets)));
      // This attempt holds it, and no later one: they find a run that is being undone.
      expect(reports).toEqual([String(SMTP_DOWN)]);
      expect((await settles(run(await due(claim, 'b')))).outcome).toBe('dead-lettered');
      expect(reports).toEqual([String(SMTP_DOWN)]);
    });
  }

  test('an undo given up, its settle stored and the answer lost: that it failed, once', async () => {
    const { driver, claim, run } = await order(() => {
      throw BANK_DOWN;
    });
    const last = 1 + UNWIND_MARGIN;
    for (let tries = 1; tries < last; tries += 1) await run(await due(claim, 'w'));
    const nack: JobDriver['nack'] = async (id, options) => {
      await driver.nack(id, options);
      throw RESET;
    };
    const given = await run(await due(claim, 'w'), { nack }).catch((thrown: unknown) => thrown);
    expect(given).toBe(RESET);
    expect((await driver.introspect?.list())?.map((row) => row.state)).toEqual(['dead']);
    expect(reports).toHaveLength(2);
    expect(reports[1]).toContain('X_JOB_COMPENSATION_FAILED');
  });

  test('a run another worker has by then is for that one to tell of', async () => {
    const { driver, claim, run } = await order(() => undefined);
    await settles(run(await due(claim, 'a'), marking(driver, ['taken over'])));
    expect(reports).toEqual([]);
  });
});

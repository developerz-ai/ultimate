// A step whose body SUCCEEDED and whose record nobody confirmed. The write landed and its answer was
// lost, or it never landed: either way the side effect happened, and the output is in hand. Written
// off as `failed` over the record that had landed, the retry charged the card a second time.

import { afterEach, describe, expect, test } from 'bun:test';
import { ctxOf, frozenClock } from '@ultimat3/core';
import { installClock } from '@ultimat3/core/adapter';
import { t } from '@ultimat3/schema';
import type { JobDriver } from './driver';
import { claimOf, installJobDriver, resetJobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { executeJob } from './execute';
import { useFakeTime } from './fake-time-fixture';
import type { AnyJobHandle } from './job';
import { job, resetJobs } from './job';
import type { JobBatchResult } from './job-batch';
import { jobBatch } from './job-batch';
import { enqueuedAttempts } from './retry';
import type { StepStore } from './steps-store';

const time = useFakeTime();
afterEach(() => resetJobs());

/** What becomes of the nth write of a step's `completed` record. */
type Fate = 'lands' | 'lands, answer lost' | 'refused';
const RESET = new TypeError('connection reset');
const CARRIER_DOWN = new RangeError('carrier down');

async function charging(
  fates: readonly Fate[],
  options: { attempts?: number; down?: true; downForMs?: number } = {},
) {
  const clock = frozenClock('2026-12-23T00:00:00.000Z');
  const real = memoryJobDriver({ clock });
  const effects: string[] = [];
  const writes: string[] = [];
  let nth = 0;
  const backAt = clock.now().getTime() + (options.downForMs ?? 0);
  const refusing = (): boolean => clock.now().getTime() < backAt;
  const steps: StepStore = {
    ...real.steps,
    put: async (record, by) => {
      writes.push(`${record.name} ${record.status}`);
      if (record.name !== 'charge' || record.status !== 'completed') {
        return real.steps.put(record, by);
      }
      const fate = refusing() ? 'refused' : (fates[nth++] ?? 'lands');
      if (fate !== 'refused') await real.steps.put(record, by);
      if (fate !== 'lands') throw RESET;
    },
    get: (runId, name) => (refusing() ? Promise.reject(RESET) : real.steps.get(runId, name)),
  };
  const driver: JobDriver = { ...real, steps };
  const handle = job<object>({
    name: 'checkout',
    tenant: 'none',
    input: t.object({}),
    idempotencyKey: () => 'k',
    compensates: true,
    retry: { attempts: options.attempts ?? 2, backoff: 'fixed', delay: 0, jitter: 'none' },
    run: async ({ step }) => {
      const id = await step.run('charge', () => effects.push('charge') && 'ch-1', {
        compensate: (charge) => {
          effects.push(`refund ${charge}`);
        },
      });
      effects.push(`charged ${id}`);
      if (options.down) throw CARRIER_DOWN;
    },
  }) as unknown as AnyJobHandle;
  const { id } = await driver.enqueue({
    name: handle.name,
    queue: 'default',
    input: {},
    idempotencyKey: 'k',
    maxAttempts: enqueuedAttempts(handle.retry, true),
  });
  const attempt = async () => {
    clock.advance(60_000);
    const [claimed] = await driver.claim({
      queues: ['default'],
      limit: 1,
      visibilityTimeoutMs: 30_000,
      workerId: 'w',
    });
    if (claimed === undefined) return expect.unreachable('the row was due');
    const ctx = ctxOf({ role: 'worker', buildId: 'test' });
    return (await time.settles(executeJob({ driver, claimed, handle, ctx }), 30_000, 50)).outcome;
  };
  /** The same attempt with every timer standing still: `true` when it ended all the same. */
  const endsWithoutTimers = async (): Promise<boolean> => {
    const [claimed] = await driver.claim({
      queues: ['default'],
      limit: 1,
      visibilityTimeoutMs: 30_000,
      workerId: 'w',
    });
    if (claimed === undefined) return expect.unreachable('the row was due');
    let ended = false;
    const ctx = ctxOf({ role: 'worker', buildId: 'test' });
    void executeJob({ driver, claimed, handle, ctx }).finally(() => {
      ended = true;
    });
    await time.flush(200);
    return ended;
  };
  const row = () => driver.introspect?.job(id);
  return { clock, effects, writes, attempt, endsWithoutTimers, row, real, steps };
}

describe('a completed step whose write got no answer', () => {
  test('it had landed: the run goes on, and the step is never run again', async () => {
    const run = await charging(['lands, answer lost']);
    expect(await run.attempt()).toBe('completed');
    expect(run.effects).toEqual(['charge', 'charged ch-1']);
    // Written again under the claim, which is how the store is asked; never `failed` over what was there.
    expect(run.writes).toEqual(['charge completed', 'charge completed']);
  });

  test('it had not landed: the same record is written again, not the step run again', async () => {
    const run = await charging(['refused', 'refused']);
    expect(await run.attempt()).toBe('completed');
    expect(run.effects).toEqual(['charge', 'charged ch-1']);
    expect(run.writes).toEqual(['charge completed', 'charge completed', 'charge completed']);
  });

  test('the store stays down: the attempt fails, and `failed` is never written over a success', async () => {
    const run = await charging(Array.from({ length: 9 }, (): Fate => 'refused'));
    expect(await run.attempt()).toBe('retried');
    expect(run.writes).not.toContain('charge failed');
  });

  test('on the last try, a charge nobody could record is refunded all the same', async () => {
    const run = await charging(
      Array.from({ length: 9 }, (): Fate => 'refused'),
      { attempts: 1 },
    );
    expect(await run.attempt()).toBe('dead-lettered');
    expect(run.effects).toEqual(['charge', 'refund ch-1']);
  });

  // The pause between two tries is the `clock` port's wait, which `simulateJobs` and a crash proof
  // install and move. On a timer of its own the attempt was a run nothing could move, and an app's
  // simulation failed on it (`X_INVARIANT`).
  test('a store that is back in 250 ms still gets the record, and no timer is waited on', async () => {
    const run = await charging([], { downForMs: 250 });
    const release = installClock(run.clock);
    try {
      expect(await run.endsWithoutTimers()).toBe(true);
    } finally {
      release();
    }
    expect(run.effects).toEqual(['charge', 'charged ch-1']);
    expect(run.writes.filter((write) => write === 'charge completed')).toHaveLength(3);
  });

  test('a claim that was lost is not an unknown outcome: refused once, and not asked again', async () => {
    const run = await charging([]);
    const { real } = run;
    const put = real.steps.put.bind(real.steps);
    let asked = 0;
    run.steps.put = (record, by) => {
      asked += 1;
      return put(record, by === undefined ? by : { ...by, claim: by.claim + 1 });
    };
    expect(await run.attempt()).toBe('retried');
    expect(asked).toBe(1);
  });
});

// `job-batch-fixture.ts` has the answer that never came. Here it is late: the step has been given up at its
// ceiling, with the jobs and the record of them in the store.
describe('a batch whose send is answered later than its step may take', () => {
  test('what it sent, over and deleted by the retry, is not sent again', async () => {
    const clock = frozenClock('2026-12-23T00:00:00.000Z');
    const driver = memoryJobDriver({ clock });
    let late = true;
    const slow: JobDriver = {
      ...driver,
      enqueueMany: async (...sent) => {
        const answers = await driver.enqueueMany(...sent);
        return late ? new Promise(() => undefined) : answers;
      },
    };
    const letter = job({
      ...{ name: 'letter', queue: 'letters', tenant: 'none', input: t.object({}) },
      idempotencyKey: () => 'a',
      retry: { attempts: 1 },
      run: () => Promise.resolve(),
    });
    let sent: JobBatchResult | undefined;
    const month = job({
      ...{ name: 'month', tenant: 'none', input: t.object({}), stepTimeout: '1m' },
      idempotencyKey: () => 'k',
      retry: { attempts: 2, backoff: 'fixed', delay: 0, jitter: 'none' },
      run: async () => {
        sent = await jobBatch('letters', letter, [{}]);
      },
    });
    installJobDriver(slow);
    const claim = async (queue: string) => {
      const how = { queues: [queue], limit: 1, visibilityTimeoutMs: 600_000, workerId: 'w' };
      return (await driver.claim(how))[0] ?? expect.unreachable(`a job of "${queue}" was due`);
    };
    const attempt = async () => {
      const ctx = ctxOf({ role: 'worker', buildId: 'test' });
      const run = { driver: slow, claimed: await claim('default'), handle: month, ctx, clock };
      return (await time.settles(executeJob(run), 120_000, 1_000)).outcome;
    };
    try {
      await month.enqueue({});
      expect(await attempt()).toBe('retried');
      const first = await claim('letters');
      await driver.ack(first.id, claimOf(first));
      await driver.introspect?.remove(first.id);
      late = false;
      clock.advance(1_000);
      expect(await attempt()).toBe('completed');
      expect(sent).toMatchObject({ total: 1, gone: 1 });
      expect(await driver.introspect?.list({ name: 'letter' })).toEqual([]);
    } finally {
      resetJobDriver();
    }
  });
});

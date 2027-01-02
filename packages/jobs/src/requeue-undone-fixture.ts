// `x jobs retry` of a run whose steps were UNDONE, on memory (`requeue-undone.test.ts`) and on Postgres
// (`requeue-undone.job.test.ts`). The promise under each row: a run that goes forward again never
// takes a step that was undone for one that stands.

import { afterEach, expect, test } from 'bun:test';
import type { FrozenClock } from '@ultimat3/core';
import { ctxOf } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { JobDriver, JobState } from './driver';
import { claimOf } from './driver';
import { executeJob } from './execute';
import type { AnyJobHandle, JobRunArgs } from './job';
import { job, resetJobs } from './job';
import { enqueuedAttempts } from './retry';

export interface RequeueUndoneHarness {
  readonly clock: FrozenClock;
  /** A store with no rows a scenario could mistake for its own. */
  driver(): Promise<JobDriver>;
  /** Time passing as the store sees it. */
  elapse(ms: number): Promise<void>;
}

const LEASE_MS = 30_000;
const DAY_MS = 86_400_000;

/** What goes wrong in the world outside the job: input to the worker, never a test's verdict. */
class CarrierDown extends Error {
  override readonly name = 'CarrierDown';
}

interface Shop {
  readonly driver: JobDriver;
  readonly effects: string[];
  readonly id: string;
  /** Claim whatever is due and run it, until nothing is. */
  drain(): Promise<void>;
  state(): Promise<JobState | undefined>;
  enqueue(): Promise<{ readonly id: string; readonly deduped: boolean }>;
}

export function requeueUndone(driverName: string, harness: RequeueUndoneHarness): void {
  afterEach(() => resetJobs());

  /**
   * `cancelled` stops the run once all three steps are done; without it `ship` fails for good. `takes`:
   * how long a step does, none where the clock of a test is stopped and a fast one on any.
   */
  const shop = async (
    cancelled: boolean,
    declares = () => true,
    { takes = 1 }: { readonly takes?: number } = {},
  ): Promise<Shop> => {
    const { clock } = harness;
    const driver = await harness.driver();
    const effects: string[] = [];
    let stop = cancelled;
    let down = !cancelled;
    let id = '';
    const tick = (what: string) => () => {
      if (takes > 0) clock.advance(takes);
      effects.push(what);
      return what;
    };
    const declare = (compensates: boolean) =>
      job({
        name: 'checkout',
        tenant: 'none',
        input: t.object({}),
        idempotencyKey: () => 'k',
        compensates,
        retry: { attempts: 1, backoff: 'fixed', delay: 0, jitter: 'none' },
        run: async ({ step }: JobRunArgs<object>) => {
          const undo = (what: string) =>
            compensates ? { compensate: () => void effects.push(what) } : {};
          await step.run('quote', tick('quote'));
          // Side by side, so the two start in one millisecond.
          await Promise.all([
            step.run('charge', tick('charge'), undo('refund')),
            step.run('reserve', tick('reserve'), undo('release')),
          ]);
          await step.run('label', tick('label'));
          if (stop) {
            stop = false;
            await driver.introspect?.cancel?.(id);
            return;
          }
          await step.run('ship', () => {
            if (takes > 0) clock.advance(takes);
            if (!down) return void effects.push('ship');
            down = false;
            throw new CarrierDown('carrier down');
          });
        },
      }) as unknown as AnyJobHandle;
    let handle = declare(true);
    const enqueue = () =>
      driver.enqueue({
        name: 'checkout',
        queue: 'default',
        input: {},
        idempotencyKey: 'k',
        maxAttempts: enqueuedAttempts(handle.retry, true),
      });
    ({ id } = await enqueue());
    const drain = async (): Promise<void> => {
      for (let tries = 0; tries < 8; tries += 1) {
        const [claimed] = await driver.claim({
          ...{ queues: ['default'], limit: 1, visibilityTimeoutMs: LEASE_MS, workerId: 'w' },
        });
        if (claimed === undefined) {
          if ((await driver.introspect?.job(id))?.state !== 'ready') return;
        } else {
          const ctx = ctxOf({ role: 'worker', buildId: 'test' });
          await executeJob({ driver, claimed, handle, ctx, clock });
          if (!declares()) {
            resetJobs();
            handle = declare(false);
          }
        }
        // The worker a cancel took the run from may be at work until its lease ends.
        await harness.elapse(LEASE_MS + 1);
      }
      expect.unreachable('the queue never ran dry');
    };
    await drain();
    const state = async () => (await driver.introspect?.job(id))?.state;
    return { driver, effects, id, drain, state, enqueue };
  };

  const FIRST = ['quote', 'charge', 'reserve', 'label'];
  const UNDONE = [...FIRST, 'release', 'refund'];
  const AGAIN = ['charge', 'reserve', 'label', 'ship'];

  test(`${driverName}: a cancelled run is retried from the first step its cancel undid`, async () => {
    const { driver, effects, id, drain, state } = await shop(true);
    expect(await state()).toBe('cancelled');
    expect(effects).toEqual(UNDONE);
    await driver.introspect?.requeue(id);
    await drain();
    expect(await state()).toBe('done');
    // `quote` had nothing to undo and came before the charge: it replays.
    expect(effects).toEqual([...UNDONE, ...AGAIN]);
  });

  test(`${driverName}: brought back, it stands for its key again`, async () => {
    const { driver, id, enqueue } = await shop(true);
    await driver.introspect?.requeue(id);
    expect(await enqueue()).toMatchObject({ id, deduped: true });
  });

  test(`${driverName}: a bulk retry of cancelled runs does the same`, async () => {
    const { driver, effects, drain, state } = await shop(true);
    expect(await driver.introspect?.requeueMany({ state: 'cancelled' })).toMatchObject({
      affected: 1,
    });
    await drain();
    expect(await state()).toBe('done');
    expect(effects).toEqual([...UNDONE, ...AGAIN]);
  });

  test(`${driverName}: a dead run retried from a later step repeats what its undo took back`, async () => {
    const { driver, effects, id, drain, state } = await shop(false);
    expect(await state()).toBe('dead');
    expect(effects).toEqual(UNDONE);
    await driver.introspect?.requeue(id, { fromStep: 'ship' });
    await drain();
    expect(await state()).toBe('done');
    expect(effects).toEqual([...UNDONE, ...AGAIN]);
  });

  // `label` was made from the charge's receipt: kept beside a new charge, it named the refunded one.
  test(`${driverName}: nor is a step kept that began in the millisecond of the one it came after`, async () => {
    const { driver, effects, id, drain, state } = await shop(false, () => true, { takes: 0 });
    expect(effects).toEqual(UNDONE);
    await driver.introspect?.requeue(id, { fromStep: 'ship' });
    await drain();
    expect(await state()).toBe('done');
    // `quote` came before the charge, in that millisecond too: it replays.
    expect(effects).toEqual([...UNDONE, ...AGAIN]);
  });

  test(`${driverName}: nor does it matter that the step began with the mark, or later by another worker's clock`, async () => {
    for (const markedAt of [20, 10]) {
      const driver = await harness.driver();
      const { id, runId } = await driver.enqueue({
        ...{ name: 'checkout', queue: 'default', input: {}, idempotencyKey: 'k', maxAttempts: 1 },
      });
      const [held] = await driver.claim({
        ...{ queues: ['default'], limit: 1, visibilityTimeoutMs: LEASE_MS, workerId: 'w' },
      });
      const by = claimOf(held ?? expect.unreachable('the row was claimable'));
      const steps = { charge: 1, ship: 20, unwinding: markedAt, 'compensate:charge': 30 };
      for (const [name, startedAt] of Object.entries(steps)) {
        const output = name === 'unwinding' ? { error: 'carrier down' } : null;
        await driver.steps.put({
          ...({ runId, name, status: 'completed', output } as const),
          ...{ startedAt, completedAt: startedAt, attempts: 1 },
        });
      }
      await driver.nack(id, { ...by, delayMs: 0, deadLetter: true });
      await driver.introspect?.requeue(id, { fromStep: 'ship' });
      // Its receipt gone and the mark kept, the charge was refunded a second time.
      expect(await driver.steps.list(runId)).toEqual([]);
    }
  });

  test(`${driverName}: a dead run retried plainly goes on undoing, and never forward`, async () => {
    const { driver, effects, id, drain, state } = await shop(false);
    // From the undo itself, it refunded the charge a second time.
    await expect(
      driver.introspect?.requeue(id, { fromStep: 'compensate:charge' }),
    ).rejects.toMatchObject({
      code: 'X_JOB_NOT_REQUEUEABLE',
      fix: expect.stringContaining('--from-step unwinding'),
    });
    await driver.introspect?.requeue(id);
    await drain();
    expect(await state()).toBe('dead');
    expect(effects).toEqual(UNDONE);
  });

  test(`${driverName}: a step no release could undo still stands, and is not repeated`, async () => {
    // The release that dropped `compensates` lands between the cancel and the undo.
    const { driver, effects, id, drain, state } = await shop(true, () => false);
    expect(await state()).toBe('cancelled');
    expect(effects).toEqual(FIRST);
    await harness.elapse(DAY_MS);
    await driver.introspect?.requeue(id);
    await drain();
    expect(await state()).toBe('done');
    expect(effects).toEqual([...FIRST, 'ship']);
  });
}

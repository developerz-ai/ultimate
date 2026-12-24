// A charge nobody can answer for, in a run that is then undone: the vendor call was cut short, or threw
// after it had charged. Run on memory (`saga-endings.test.ts`), Postgres (`.job.test.ts`) and Redis
// (`.live.test.ts`). The run stops for a person with the charge still owed; it never ends as undone.

import { afterEach, expect, test } from 'bun:test';
import { ctxOf } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { JobDriver } from './driver';
import { installJobDriver, resetJobDriver } from './driver';
import { executeJob } from './execute';
import type { AnyJobHandle } from './job';
import { job, resetJobs } from './job';
import { cancelJobFor } from './job-status';
import { enqueuedAttempts } from './retry';
import type { EndingsHarness } from './saga-endings-fixture';

const ORG = '0190a0a0-0000-7000-8000-0000000000a2';
const LEASE_MS = 30_000;
const HOUR = 3_600_000;

/** The vendor's side of it, never a test's verdict. */
class AnswerLost extends Error {
  constructor() {
    super('connection reset after the charge');
    this.name = 'AnswerLost';
  }
}

interface Doubt {
  readonly name: string;
  readonly attempts: number;
  /** What happens once the vendor has the money: the worker dies, or the call throws. */
  readonly paid: 'dies' | 'throws';
  /** A cancel between the first try and the next: another way into the same undo. */
  readonly cancelled?: true;
  readonly recorded: 'started' | 'failed';
}

const DOUBTS: readonly Doubt[] = [
  { name: 'a crash mid-charge', attempts: 3, paid: 'dies', recorded: 'started' },
  { name: 'a crash mid-charge, on its last try', attempts: 1, paid: 'dies', recorded: 'started' },
  {
    name: 'a crash mid-charge, then a cancel',
    attempts: 3,
    paid: 'dies',
    cancelled: true,
    recorded: 'started',
  },
  { name: 'a throw after the charge', attempts: 3, paid: 'throws', recorded: 'failed' },
  {
    name: 'a throw after the charge, on its last try',
    attempts: 1,
    paid: 'throws',
    recorded: 'failed',
  },
  {
    name: 'a throw after the charge, then a cancel',
    attempts: 3,
    paid: 'throws',
    cancelled: true,
    recorded: 'failed',
  },
];

export function sagaDoubts(label: string, harness: EndingsHarness): void {
  const { time } = harness;
  afterEach(() => {
    resetJobs();
    resetJobDriver();
  });

  async function drive(doubt: Doubt) {
    const driver: JobDriver = await harness.driver();
    installJobDriver(driver);
    const effects: string[] = [];
    let parked = false;
    let dying = false;
    const handle = job({
      name: 'checkout',
      tenant: ({ org }: { readonly org: string }) => org,
      input: t.object({ org: t.string }),
      idempotencyKey: () => 'o-1',
      compensates: true,
      retry: { attempts: doubt.attempts, backoff: 'fixed', delay: 1_000, jitter: 'none' },
      run: async ({ step }) => {
        await step.run('reserve', () => effects.push('reserve'), {
          compensate: () => void effects.push('release'),
        });
        await step.run(
          'charge',
          () => {
            effects.push('charge');
            parked = true;
            if (doubt.paid === 'throws') throw new AnswerLost();
            dying = true;
            return new Promise<never>(() => undefined);
          },
          { once: true, compensate: (id) => void effects.push(`refund ${String(id)}`) },
        );
        await step.run('ship', () => effects.push('ship'));
      },
    }) as unknown as AnyJobHandle;
    const { id: jobId, runId } = await driver.enqueue({
      name: handle.name,
      queue: 'default',
      input: { org: ORG },
      idempotencyKey: 'o-1',
      tenantId: ORG,
      maxAttempts: enqueuedAttempts(handle.retry, true),
    });

    /** One attempt per claim until none is due; the codes and the errors they ended with. */
    const codes: (string | undefined)[] = [];
    const errors: (string | undefined)[] = [];
    const work = async (afterFirst?: () => Promise<unknown>): Promise<void> => {
      for (let tries = 1; tries <= 12; tries += 1) {
        const [claimed] = await driver.claim({
          queues: ['default'],
          limit: 1,
          visibilityTimeoutMs: LEASE_MS,
          workerId: 'w',
        });
        if (claimed === undefined) return;
        parked = false;
        dying = false;
        let ended = false;
        const running = executeJob({
          driver,
          claimed,
          handle,
          ctx: ctxOf({ role: 'worker', buildId: 'test' }),
        }).finally(() => {
          ended = true;
        });
        running.catch(() => undefined);
        // The store answers on its own time: no timer moves until the run is over or parked.
        while (!ended && !dying) await (parked ? time.advance(100, 100) : time.flush(1));
        if (!dying) {
          const { code, error } = await running;
          codes.push(code);
          errors.push(error);
        }
        if (tries === 1) await afterFirst?.();
        await harness.elapse(driver, HOUR);
      }
    };
    await work(async () => {
      if (doubt.cancelled) await cancelJobFor(driver, { jobId, tenantId: ORG });
    });
    const state = async () => (await driver.tenantJobs?.status({ jobId, tenantId: ORG }))?.state;
    return { driver, effects, codes, errors, jobId, runId, state, work };
  }

  for (const doubt of DOUBTS) {
    test(`${label}: ${doubt.name}: stops with the charge owed, and is undone once a person says it ran`, async () => {
      const { driver, effects, codes, errors, jobId, runId, state, work } = await drive(doubt);
      expect(await state()).toBe('dead');
      expect(codes.at(-1)).toBe('X_JOB_COMPENSATION_FAILED');
      expect(effects).toEqual(['reserve', 'charge']);
      expect((await driver.steps.get(runId, 'charge'))?.status).toBe(doubt.recorded);
      // Said as a doubt, whose fix is `x jobs resolve-step`: a plain retry would only find it again.
      expect(errors.at(-1)).toContain('X_STEP_OUTCOME_UNKNOWN');

      // Redis keeps no operator's surface to say it on.
      if (driver.introspect?.resolveStep === undefined) return;
      await driver.introspect.resolveStep(jobId, 'charge', { ran: true, output: 'ch-1' });
      await driver.introspect.requeue(jobId);
      await work();
      expect(effects).toEqual(['reserve', 'charge', 'refund ch-1', 'release']);
      expect(await state()).toBe(doubt.cancelled ? 'cancelled' : 'dead');
    });
  }
}

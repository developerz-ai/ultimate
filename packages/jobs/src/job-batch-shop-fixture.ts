// The shop a batch is sent in: the month that sends its letters, the worker that runs either, and the world
// around them, which a scenario makes go wrong at the point it names. `job-batch-fixture.ts` has the scenarios.

import type { FrozenClock } from '@ultimat3/core';
import { ctxOf } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { JobDriver } from './driver';
import { installJobDriver } from './driver';
import { executeJob } from './execute';
import type { JobExecution } from './execute-result';
import type { AnyJobHandle, JobRunArgs } from './job';
import { getJob, job } from './job';
import type { JobBatchOptions, JobBatchResult } from './job-batch';
import { jobBatch } from './job-batch';

export interface BatchHarness {
  readonly clock: FrozenClock;
  /** A store with no rows a scenario could mistake for its own. */
  driver(): Promise<JobDriver>;
  /** Time passing as the store and the process see it. */
  elapse(ms: number): Promise<void>;
  /** The row of an ended job, gone as retention takes it. */
  purge(driver: JobDriver, id: string): Promise<void>;
}

export const ORG = '0190a0a0-0000-7000-8000-0000000000a1';
export const LEASE_MS = 30_000;

/** What goes wrong in the world outside the job: input to the worker, never a test's verdict. */
export class MailDown extends Error {
  override readonly name = 'MailDown';
}

export type Part = { readonly part: string };
export const HOW = { limit: 1, visibilityTimeoutMs: LEASE_MS, workerId: 'w' } as const;

export function batchShop(harness: BatchHarness) {
  return async (
    given: readonly string[] | (() => readonly string[]),
    options: JobBatchOptions = {},
  ) => {
    const { clock } = harness;
    const store = await harness.driver();
    const world: {
      /** Called once the batch is sent, before that is on the record. */
      onSent?: () => Promise<unknown>;
      /** Called with each statement's worth of jobs, before they are sent. */
      onChunk?: () => Promise<unknown>;
      /** Called once such a statement is committed, before the sender hears of it. */
      onCommitted?: () => Promise<unknown>;
      /** The store says nothing of a step it is asked for. */
      unread?: true;
      /** The connection is reset under the next such statement, which the store has still to commit. */
      reset?: true;
    } = {};
    /** It is committed behind the next thing the store is asked, and before the row can go back. */
    let onTheWire: (() => Promise<unknown>) | undefined;
    const lands = async (): Promise<void> => {
      const commit = onTheWire;
      onTheWire = undefined;
      await commit?.();
    };
    const driver: JobDriver = {
      ...store,
      enqueueMany: async (...sent) => {
        await world.onChunk?.();
        if (world.reset === true) {
          delete world.reset;
          onTheWire = () => store.enqueueMany(...sent);
          throw new MailDown('the connection was reset');
        }
        const answers = await store.enqueueMany(...sent);
        await world.onCommitted?.();
        return answers;
      },
      nack: async (...settled) => {
        await lands();
        return store.nack(...settled);
      },
      steps: {
        ...store.steps,
        get: async (...asked) => {
          if (world.unread === true) throw new MailDown('the store failed over');
          const found = await store.steps.get(...asked);
          await lands();
          return found;
        },
        put: async (record, by) => {
          const { onSent } = world;
          const { name, status } = record;
          if (status === 'completed' && name === 'letters:enqueue' && onSent !== undefined) {
            delete world.onSent;
            await onSent();
          }
          await store.steps.put(record, by);
        },
      },
    };
    installJobDriver(driver);
    const sent: string[] = [];
    const after: JobBatchResult[] = [];
    const fails = new Set<string>();
    const send = job({
      ...{ name: 'send', queue: 'send', tenant: () => ORG, input: t.object({ part: t.string }) },
      idempotencyKey: ({ part }) => part,
      retry: { attempts: 1 },
      compensates: true,
      run: async ({ input, step }: JobRunArgs<Part>) => {
        const undo = { compensate: () => void sent.push(`undo ${input.part}`) };
        await step.run('mail', () => void sent.push(input.part), undo);
        if (fails.has(input.part)) {
          // Its undo starts later than its step did, as it does in the world.
          await harness.elapse(1);
          throw new MailDown(`${input.part}: smtp down`);
        }
        if (input.part === 'long') await step.sleep('1h');
      },
    });
    const parts = (list: readonly string[]) => list.map((part) => ({ part }));
    const month = job({
      ...{ name: 'month', queue: 'month', tenant: () => ORG, input: t.object({}) },
      idempotencyKey: () => 'k',
      retry: { attempts: 2, backoff: 'fixed', delay: 0, jitter: 'none' },
      run: async ({ step }: JobRunArgs<object>) => {
        const inputs = typeof given === 'function' ? () => parts(given()) : parts(given);
        const result = await jobBatch('letters', send, inputs, options);
        await step.run('after', () => void after.push(result));
      },
    });

    /** One due row of the queue, claimed and run; `undefined` when none is due. */
    const work = async (queue: 'month' | 'send'): Promise<JobExecution['outcome'] | undefined> => {
      const [claimed] = await driver.claim({ ...HOW, queues: [queue] });
      if (claimed === undefined) return undefined;
      const handle = getJob(claimed.name) as AnyJobHandle;
      const ctx = ctxOf({ role: 'worker', buildId: 'test' });
      return (await executeJob({ driver, claimed, handle, ctx, clock })).outcome;
    };
    const drain = async (queue: 'month' | 'send'): Promise<readonly string[]> => {
      const seen: string[] = [];
      for (;;) {
        const outcome = await work(queue);
        if (outcome === undefined) return seen;
        seen.push(outcome);
      }
    };
    const { id: monthId, runId } = await month.enqueue({});
    /** `x jobs retry <month> --from-step <step>`; `false` on a driver with no operator surface. */
    const retryFrom = async (fromStep: string): Promise<boolean> => {
      if (driver.introspect === undefined) return false;
      await driver.introspect.requeue(monthId, { fromStep });
      return true;
    };
    /** The batch's answer, as the run has it on record. */
    const answer = async () => (await driver.steps.get(runId, 'letters'))?.output;
    return { driver, world, sent, after, fails, send, work, drain, retryFrom, answer };
  };
}

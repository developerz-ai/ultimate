// A batch from its sending to the line behind it, one table over memory (`job-batch.test.ts`), Postgres
// (`.job.test.ts`) and Redis (`.live.test.ts`). The promise under each row: every job of it is sent
// once, the wait ends when the last of them has ended however it ended, and what follows is reached once.

import { afterEach, expect, test } from 'bun:test';
import type { FrozenClock } from '@ultimat3/core';
import { ctxOf } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { JobDriver } from './driver';
import { installJobDriver, resetJobDriver } from './driver';
import { executeJob } from './execute';
import type { JobExecution } from './execute-result';
import type { AnyJobHandle, JobRunArgs } from './job';
import { getJob, job, resetJobs } from './job';
import type { JobBatchOptions, JobBatchResult } from './job-batch';
import { jobBatch } from './job-batch';
import { ENQUEUE_CHUNK } from './job-enqueue-many';
import { cancelJobFor } from './job-status';

export interface BatchHarness {
  readonly clock: FrozenClock;
  /** A store with no rows a scenario could mistake for its own. */
  driver(): Promise<JobDriver>;
  /** Time passing as the store and the process see it. */
  elapse(ms: number): Promise<void>;
}

const ORG = '0190a0a0-0000-7000-8000-0000000000a1';
const LEASE_MS = 30_000;
const DAY_MS = 86_400_000;

/** What goes wrong in the world outside the job: input to the worker, never a test's verdict. */
class MailDown extends Error {
  override readonly name = 'MailDown';
}

type Part = { readonly part: string };
const HOW = { limit: 1, visibilityTimeoutMs: LEASE_MS, workerId: 'w' } as const;

export function batches(driverName: string, harness: BatchHarness): void {
  afterEach(() => {
    resetJobs();
    resetJobDriver();
  });

  const shop = async (
    given: readonly string[] | (() => readonly string[]),
    options: JobBatchOptions = {},
  ) => {
    const { clock } = harness;
    const store = await harness.driver();
    const world: {
      /** Called once the batch is sent, before that is on the record. */
      onSent?: () => Promise<unknown>;
      /** Called once the first look at the failures is on the record. */
      onFirstLook?: () => Promise<unknown>;
      /** Called with each statement's worth of jobs, before they are sent. */
      onChunk?: () => Promise<unknown>;
      /** Called once such a statement is committed, before the sender hears of it. */
      onCommitted?: () => Promise<unknown>;
    } = {};
    const driver: JobDriver = {
      ...store,
      enqueueMany: async (requests) => {
        await world.onChunk?.();
        const answers = await store.enqueueMany(requests);
        await world.onCommitted?.();
        return answers;
      },
      steps: {
        ...store.steps,
        put: async (record, by) => {
          const { onSent } = world;
          const completed = record.status === 'completed';
          if (completed && record.name === 'letters:enqueue' && onSent !== undefined) {
            delete world.onSent;
            await onSent();
          }
          await store.steps.put(record, by);
          const { onFirstLook } = world;
          if (completed && record.name === 'letters:first-failure' && onFirstLook !== undefined) {
            delete world.onFirstLook;
            await onFirstLook();
          }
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

  const counted = { failed: 0, cancelled: 0, unfinished: 0, gone: 0, failures: [] };

  test(`${driverName}: the run parks until the last job has ended, and goes on once`, async () => {
    const { sent, after, work, drain } = await shop(['a', 'b', 'b']);
    expect(await work('month')).toBe('suspended');
    expect(await work('send')).toBe('completed');
    await harness.elapse(5_000);
    expect(await work('month')).toBe('suspended');
    expect(after).toEqual([]);
    expect(await drain('send')).toEqual(['completed']);
    await harness.elapse(5_000);
    expect(await drain('month')).toEqual(['completed']);
    expect(sent.toSorted()).toEqual(['a', 'b']);
    // Two inputs of one key are one job.
    expect(after).toEqual([{ ...counted, total: 2, completed: 2 }]);
  });

  test(`${driverName}: jobs that ended before the first look are not waited for`, async () => {
    const { world, after, work, drain } = await shop(['a', 'b']);
    world.onSent = () => drain('send');
    expect(await work('month')).toBe('completed');
    expect(after).toEqual([{ ...counted, total: 2, completed: 2 }]);
  });

  test(`${driverName}: an empty batch is over at once`, async () => {
    const { after, work } = await shop(() => []);
    expect(await work('month')).toBe('completed');
    expect(after).toEqual([{ ...counted, total: 0, completed: 0 }]);
  });

  test(`${driverName}: a crash before the sending is on record sends nothing twice, and forgets nothing`, async () => {
    let lists = 0;
    const told: JobBatchResult[] = [];
    // What is still open: a job that ends takes its own part off the list, as an invoice sent does.
    const { world, sent, after, fails, work, drain } = await shop(
      () => {
        lists += 1;
        return lists === 1 ? ['a', 'bad', 'c'] : ['new'];
      },
      { onFailure: (soFar) => void told.push(soFar) },
    );
    fails.add('bad');
    const died = Promise.withResolvers<void>();
    world.onSent = () => {
      died.resolve();
      return new Promise(() => undefined);
    };
    void work('month');
    await died.promise;
    // Finished: their keys answer for them no more.
    expect(await drain('send')).toHaveLength(3);
    await harness.elapse(LEASE_MS + 1);
    expect(await drain('month')).toEqual(['completed']);
    expect(lists).toBe(1);
    expect(await drain('send')).toEqual([]);
    expect(sent.filter((line) => !line.startsWith('undo')).toSorted()).toEqual(['a', 'bad', 'c']);
    expect(after).toMatchObject([{ total: 3, completed: 2, failed: 1 }]);
    expect(told).toHaveLength(1);
  });

  test(`${driverName}: a batch half sent when the store fails is the same batch on the retry`, async () => {
    const parts = Array.from({ length: ENQUEUE_CHUNK + 1 }, (_, at) => `part-${at}`);
    let lists = 0;
    const { driver, world, after, fails, work } = await shop(
      () => {
        lists += 1;
        return lists === 1 ? parts : parts.slice(500);
      },
      { timeout: '10m' },
    );
    for (const part of parts) fails.add(part);
    let chunks = 0;
    world.onChunk = async () => {
      chunks += 1;
      if (chunks === 2) throw new MailDown('the store failed over');
    };
    expect(await work('month')).toBe('retried');
    // Two of the thousand that went out end for good before the retry, and the row of one is deleted.
    await work('send');
    const [over] = (await driver.introspect?.list({ state: 'dead' })) ?? [];
    if (over !== undefined) await driver.introspect?.remove(over.id);
    await work('send');
    await harness.elapse(1);
    expect(await work('month')).toBe('suspended');
    await harness.elapse(600_001);
    expect(await work('month')).toBe('completed');
    expect(lists).toBe(1);
    const ended = over === undefined ? { failed: 2 } : { failed: 1, gone: 1 };
    expect(after).toMatchObject([{ total: parts.length, ...ended, unfinished: ENQUEUE_CHUNK - 1 }]);
  });

  /** A batch over two statements whose second fails: `held` is another caller's job, and over by the retry. */
  const heldByAnother = async (when: 'before' | 'at-the-send') => {
    const parts = ['held', ...Array.from({ length: ENQUEUE_CHUNK }, (_, at) => `part-${at}`)];
    const { driver, world, sent, after, send, work } = await shop(parts, { timeout: '10m' });
    // Due first, so that it is the one the next worker takes.
    const queue = () => send.enqueue({ part: 'held' }, { runAt: 1 });
    if (when === 'before') await queue();
    let chunks = 0;
    world.onChunk = async () => {
      chunks += 1;
      if (chunks === 1 && when === 'at-the-send') await queue();
      if (chunks === 2) throw new MailDown('the store failed over');
    };
    expect(await work('month')).toBe('retried');
    expect(await work('send')).toBe('completed');
    expect(sent).toEqual(['held']);
    await harness.elapse(1);
    expect(await work('month')).toBe('suspended');
    expect(await driver.holds?.('send', 'held', ORG)).toBe(false);
    await harness.elapse(600_001);
    expect(await work('month')).toBe('completed');
    expect(after).toMatchObject([
      { total: parts.length, completed: 1, unfinished: ENQUEUE_CHUNK, gone: 0 },
    ]);
  };

  test(`${driverName}: a job another caller had queued is not sent again when the send is retried`, () =>
    heldByAnother('before'));

  test(`${driverName}: nor is one another caller queued while the batch was being sent`, () =>
    heldByAnother('at-the-send'));

  test(`${driverName}: nor when the worker dies with the jobs queued and no answer read`, async () => {
    const { world, sent, after, send, work, drain } = await shop(['held', 'own']);
    await send.enqueue({ part: 'held' });
    const died = Promise.withResolvers<void>();
    world.onCommitted = () => {
      delete world.onCommitted;
      died.resolve();
      return new Promise(() => undefined);
    };
    void work('month');
    await died.promise;
    expect(await drain('send')).toHaveLength(2);
    await harness.elapse(LEASE_MS + 1);
    expect(await drain('month')).toEqual(['completed']);
    expect(await drain('send')).toEqual([]);
    expect(sent.toSorted()).toEqual(['held', 'own']);
    expect(after).toEqual([{ ...counted, total: 2, completed: 2 }]);
  });

  // A key is held while its job lives and no longer, so whoever sends second, with the first one over,
  // sends a job of his own. A crash after the send is no different from a send that came that late, and
  // the wiki says so of both ("What can still run twice").
  for (const how of [
    'the send comes late',
    'the worker dies before it reads the answer',
  ] as const) {
    test(`${driverName}: another caller's job, queued after the look and over before the send counts, is not the batch's: ${how}`, async () => {
      const { world, sent, after, send, work, drain } = await shop(['held']);
      const died = Promise.withResolvers<void>();
      const crash = how !== 'the send comes late';
      world.onChunk = async () => {
        delete world.onChunk;
        await send.enqueue({ part: 'held' });
        if (!crash) await drain('send');
      };
      if (crash) {
        world.onCommitted = () => {
          delete world.onCommitted;
          died.resolve();
          return new Promise(() => undefined);
        };
      }
      const first = work('month');
      await (crash ? died.promise : first);
      expect(await drain('send')).toEqual(['completed']);
      await harness.elapse(LEASE_MS + 1);
      await drain('month');
      await drain('send');
      await harness.elapse(LEASE_MS);
      await drain('month');
      expect(sent).toEqual(['held', 'held']);
      expect(after).toEqual([{ ...counted, total: 1, completed: 1 }]);
    });
  }

  test(`${driverName}: a failure between the two looks is told by the last`, async () => {
    const told: JobBatchResult[] = [];
    const { world, after, fails, work, drain } = await shop(['bad'], {
      ...{ timeout: '10m', onFailure: (soFar: JobBatchResult) => void told.push(soFar) },
    });
    fails.add('bad');
    expect(await work('month')).toBe('suspended');
    // Out of time with nothing failed; then the job fails, before the last look is taken.
    world.onFirstLook = () => drain('send');
    await harness.elapse(600_001);
    expect(await work('month')).toBe('completed');
    expect(after).toMatchObject([{ total: 1, failed: 1, unfinished: 0 }]);
    expect(told).toEqual(after);
  });

  test(`${driverName}: retried from its sending step, the batch is listed and sent again`, async () => {
    let lists = 0;
    const { sent, after, fails, work, drain, retryFrom } = await shop(() => {
      lists += 1;
      return ['bad', 'ok'];
    });
    fails.add('bad');
    await work('month');
    await drain('send');
    await harness.elapse(5_000);
    expect(await drain('month')).toEqual(['completed']);
    expect(after).toMatchObject([{ total: 2, completed: 1, failed: 1 }]);
    fails.clear();
    if (!(await retryFrom('letters:enqueue'))) return;
    await drain('month');
    expect(await drain('send')).toEqual(['completed', 'completed']);
    await harness.elapse(5_000);
    await drain('month');
    expect(lists).toBe(2);
    expect(sent.filter((part) => part === 'ok')).toHaveLength(2);
    expect(after[1]).toEqual({ ...counted, total: 2, completed: 2 });
  });

  test(`${driverName}: retried from its first look, though both looks were taken at one instant`, async () => {
    const told: JobBatchResult[] = [];
    const { driver, world, after, fails, drain, retryFrom, answer } = await shop(['bad', 'ok'], {
      onFailure: (soFar) => void told.push(soFar),
    });
    fails.add('bad');
    // Over before the first look, so the wait behind it begins and ends in the same millisecond.
    world.onSent = () => drain('send');
    expect(await drain('month')).toEqual(['completed']);
    const failed = after[0]?.failures[0]?.id ?? expect.unreachable('one had failed');
    fails.clear();
    if (driver.introspect === undefined) return;
    await driver.introspect.requeue(failed, { fromStep: 'mail' });
    await drain('send');
    await harness.elapse(1);
    await retryFrom('letters:first-failure');
    await drain('month');
    expect(await answer()).toEqual({ ...counted, total: 2, completed: 2 });
    expect(told).toHaveLength(1);
  });

  test(`${driverName}: retried from its wait, the batch asks after the jobs it sent and sends none`, async () => {
    const { driver, sent, after, fails, work, drain, retryFrom } = await shop(['bad', 'ok']);
    fails.add('bad');
    await work('month');
    await drain('send');
    await harness.elapse(5_000);
    await drain('month');
    const failed = after[0]?.failures[0]?.id ?? expect.unreachable('one had failed');
    fails.clear();
    if (driver.introspect === undefined) return;
    await driver.introspect.requeue(failed, { fromStep: 'mail' });
    await drain('send');
    await retryFrom('letters');
    await drain('month');
    expect(sent.filter((part) => part === 'ok')).toHaveLength(1);
    expect(after[1]).toEqual({ ...counted, total: 2, completed: 2 });
  });

  test(`${driverName}: a failure is told once while the rest go on, and named at the end`, async () => {
    const told: JobBatchResult[] = [];
    const { sent, after, fails, work, drain } = await shop(['bad', 'too', 'long', 'ok'], {
      onFailure: (soFar) => void told.push(soFar),
    });
    fails.add('bad');
    expect(await work('month')).toBe('suspended');
    await drain('send');
    await harness.elapse(5_000);
    expect(await work('month')).toBe('suspended');
    expect(told).toMatchObject([{ total: 4, failed: 1, completed: 2, unfinished: 1 }]);
    expect(told[0]?.failures).toMatchObject([{ key: 'bad', state: 'dead' }]);
    expect(told[0]?.failures[0]?.error).toContain('bad: smtp down');
    expect(sent).toContain('undo bad');

    await harness.elapse(DAY_MS);
    await drain('month');
    expect(after).toEqual([]);
    await drain('send');
    await harness.elapse(DAY_MS);
    expect(await drain('month')).toEqual(['completed']);
    expect(told).toHaveLength(1);
    expect(after).toMatchObject([{ total: 4, failed: 1, completed: 3, unfinished: 0 }]);
  });

  test(`${driverName}: a cancelled job has ended, and one another caller queued is awaited too`, async () => {
    const { driver, after, send, work, drain } = await shop(['a', 'long']);
    // Live under the same key before the batch: deduped onto it.
    const held = await send.enqueue({ part: 'long' });
    await drain('send');
    expect(await work('month')).toBe('suspended');
    await drain('send');
    await cancelJobFor(driver, { jobId: held.id, tenantId: ORG });
    await drain('send');
    await harness.elapse(5_000);
    expect(await drain('month')).toEqual(['completed']);
    expect(after).toMatchObject([
      { total: 2, completed: 1, cancelled: 1, failures: [{ id: held.id, state: 'cancelled' }] },
    ]);
  });

  test(`${driverName}: a job that waits for a cancelled run to be undone is not missed`, async () => {
    const { driver, sent, after, send, work, drain } = await shop(['long']);
    const held = await send.enqueue({ part: 'long' });
    await drain('send');
    await cancelJobFor(driver, { jobId: held.id, tenantId: ORG });
    // No row yet for the job of the batch: the run before it has its undo to do.
    expect(await work('month')).toBe('suspended');
    expect(after).toEqual([]);
    await drain('send');
    expect(sent).toEqual(['long', 'undo long', 'long']);
    await harness.elapse(2 * 3_600_000);
    await drain('send');
    await harness.elapse(3_600_000);
    expect(await drain('month')).toEqual(['completed']);
    expect(after).toEqual([{ ...counted, total: 1, completed: 1 }]);
  });

  test(`${driverName}: it is waited for as long as that takes, and no longer once it was dropped`, async () => {
    for (const dropped of [false, true]) {
      const { driver, sent, after, send, work, drain } = await shop(['long']);
      // Only an operator deletes a row, and Redis has none.
      if (dropped && driver.introspect === undefined) return;
      const held = await send.enqueue({ part: 'long' });
      await drain('send');
      await cancelJobFor(driver, { jobId: held.id, tenantId: ORG });
      expect(await work('month')).toBe('suspended');
      // Nobody works that queue for two days.
      await harness.elapse(2 * DAY_MS);
      expect(await work('month')).toBe('suspended');
      if (dropped) await driver.introspect?.remove(held.id);
      await drain('send');
      expect(sent).toEqual(dropped ? ['long'] : ['long', 'undo long', 'long']);
      await harness.elapse(2 * 3_600_000);
      await drain('send');
      await harness.elapse(3_600_000);
      expect(await drain('month')).toEqual(['completed']);
      const end = dropped ? { completed: 0, gone: 1 } : { completed: 1 };
      expect(after).toEqual([{ ...counted, total: 1, ...end }]);
      resetJobs();
      resetJobDriver();
    }
  });

  test(`${driverName}: past its timeout the batch answers with the rest unfinished`, async () => {
    const { after, work, drain } = await shop(['a', 'long'], { timeout: '10m' });
    expect(await work('month')).toBe('suspended');
    await drain('send');
    await harness.elapse(600_001);
    expect(await drain('month')).toEqual(['completed']);
    expect(after).toEqual([{ ...counted, total: 2, completed: 1, unfinished: 1 }]);
  });
}

// The worker a batch is killed under. Run as a program it claims the one job there is, dies by SIGKILL at
// the point it was told, and leaves what a dead worker leaves: a lease. `job-batch-kill.live.test.ts`
// starts it, and is the next worker.

import { ctxOf } from '@ultimat3/core';
import { postgresClient } from '@ultimat3/db';
import { t } from '@ultimat3/schema';
import type { JobDriver } from './driver';
import { installJobDriver } from './driver';
import { postgresJobDriver } from './driver-pg';
import { redisJobDriver } from './driver-redis';
import { executeJob } from './execute';
import type { AnyJobHandle, JobHandle, JobRunArgs } from './job';
import { job } from './job';
import { jobBatch } from './job-batch';

const LEASE_MS = 1_500;

/** In the order a run comes to them. */
export const KILL_POINTS = [
  'the list asked, and not on record',
  'the list on record, and nothing sent',
  'the first thousand sent, and no answer read',
  'the second statement about to go',
  'all sent, and the step not ended',
  'the wait on record, and the row not parked',
  'parked',
  'woken, and the answer not on record',
  'the answer on record, and nothing done with it',
  'an undo begun, and not on record',
] as const;
export type KillPoint = (typeof KILL_POINTS)[number];

/** One point's jobs, under names and queues of their own: every point runs at once, in one store. */
export interface KillRun {
  readonly driver: JobDriver;
  readonly point: KillPoint;
  readonly index: number;
  /** One line for each thing done in the world, there once this resolves: the next thing may be the kill. */
  readonly did: (what: string) => Promise<void>;
  /** Where the worker that is to die does. */
  readonly at: (point: KillPoint) => Promise<void>;
}

/** What goes wrong in the world outside the job. */
class BooksClosed extends Error {
  override readonly name = 'BooksClosed';
}

export const partsOf = (point: KillPoint): readonly string[] => {
  const many =
    point === 'the first thousand sent, and no answer read' ||
    point === 'the second statement about to go';
  return Array.from({ length: many ? 1_001 : 3 }, (_, at) => `part-${at}`);
};

export const undoes = (point: KillPoint): boolean => point === 'an undo begun, and not on record';

/** The driver, its sends and its step records passing by the points. */
export function watched(store: JobDriver, at: KillRun['at']): JobDriver {
  let statements = 0;
  return {
    ...store,
    enqueueMany: async (...sent) => {
      statements += 1;
      await at(
        statements === 1
          ? 'the list on record, and nothing sent'
          : 'the second statement about to go',
      );
      const answers = await store.enqueueMany(...sent);
      if (statements === 1) await at('the first thousand sent, and no answer read');
      return answers;
    },
    steps: {
      ...store.steps,
      put: async (record, by) => {
        const { name, status } = record;
        const ends = status === 'completed';
        if (ends && name === 'letters:enqueue') await at('all sent, and the step not ended');
        if (ends && name === 'letters') await at('woken, and the answer not on record');
        await store.steps.put(record, by);
        if (status === 'waiting') await at('the wait on record, and the row not parked');
        if (ends && name === 'letters') await at('the answer on record, and nothing done with it');
      },
    },
  };
}

export function killJobs({ point, index, did, at }: Omit<KillRun, 'driver'>) {
  const send = job({
    ...{ name: `send-${index}`, queue: `send-${index}`, tenant: 'none' },
    input: t.object({ part: t.string }),
    idempotencyKey: ({ part }) => part,
    retry: { attempts: 1 },
    // Claimed and acked by the next worker itself, a page at a time.
    run: () => Promise.resolve(),
  });
  const compensates = undoes(point);
  const month = job({
    ...{ name: `month-${index}`, queue: `month-${index}`, tenant: 'none', input: t.object({}) },
    ...{ idempotencyKey: () => 'k', compensates },
    retry: { attempts: compensates ? 1 : 5, backoff: 'fixed', delay: 0, jitter: 'none' },
    run: async ({ step }: JobRunArgs<object>) => {
      const release = async () => {
        await at('an undo begun, and not on record');
        await did('release');
      };
      await step.run('open', () => did('open'), compensates ? { compensate: release } : {});
      const sent = await jobBatch('letters', send, async () => {
        await did('list');
        const parts = partsOf(point).map((part) => ({ part }));
        await at('the list asked, and not on record');
        return parts;
      });
      await step.run('close', () => did(`close ${JSON.stringify(sent)}`));
      if (compensates) throw new BooksClosed('the month was closed before its letters');
    },
  });
  return { send, month };
}

/** One due row of the job, claimed and run; `undefined` when none is due. */
export async function workOnce(driver: JobDriver, handle: JobHandle<object>, workerId: string) {
  const [claimed] = await driver.claim({
    ...{ queues: [handle.queue], limit: 1, visibilityTimeoutMs: LEASE_MS, workerId },
  });
  if (claimed === undefined) return undefined;
  const ctx = ctxOf({ role: 'worker', buildId: 'test' });
  return executeJob({ driver, claimed, handle: handle as AnyJobHandle, ctx });
}

/** What the program is told on its standard input, as JSON: a command line is anybody's to read, and a URL has a password. */
export interface KillArgs {
  readonly store: 'pg' | 'redis';
  readonly url: string;
  /** Redis's namespace; on Postgres the database in `url` is the run's own. */
  readonly prefix: string;
  readonly point: KillPoint;
}

/** `forgetful`: the same store, where a job that is done leaves no row, as after its retention. */
export function storeOf({ store, url, prefix }: Pick<KillArgs, 'store' | 'url' | 'prefix'>) {
  if (store === 'redis') {
    const client = new Bun.RedisClient(url);
    return {
      driver: redisJobDriver({ prefix, client }),
      forgetful: redisJobDriver({ prefix, client, doneTtlMs: 1 }),
      close: () => Promise.resolve(client.close()),
    };
  }
  const client = postgresClient({ url, role: 'worker', profile: { max: 4 } });
  const executor = {
    query: <R>(text: string, values: readonly unknown[]) => client.query<R>({ text, values }),
  };
  const driver = postgresJobDriver({ executor });
  const forgetful: JobDriver = {
    ...driver,
    ack: async (id, by) => {
      const landed = await driver.ack(id, by);
      await driver.introspect?.remove(id);
      return landed;
    },
  };
  return { driver, forgetful, close: () => client.close() };
}

if (import.meta.main) {
  const args = (await Bun.stdin.json()) as KillArgs;
  const { point } = args;
  const at = async (here: KillPoint): Promise<void> => {
    if (here !== point) return;
    // No handler, no `finally`, no reply to the store: what the kernel does to a pod out of memory.
    process.kill(process.pid, 'SIGKILL');
    await new Promise(() => undefined);
  };
  const driver = watched(storeOf(args).driver, at);
  installJobDriver(driver);
  const { month } = killJobs({
    ...{ point, index: KILL_POINTS.indexOf(point), at },
    did: async (what) => void (await Bun.write(Bun.stdout, `${what}\n`)),
  });
  // Until the point is come to: the jobs of the batch are the other worker's, and the run wakes for them.
  for (;;) {
    await workOnce(driver, month, 'the one that dies');
    await at('parked');
    await Bun.sleep(50);
  }
}

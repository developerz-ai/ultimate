// `X_JOB_UNREGISTERED` at the enqueue (#1844): a job no `defineApi()` named is stored under a counter
// of this process, and a worker in another one parks the row for good. Every door that stores a row
// says so once per job — and a queue only this process reads says nothing, because it runs the job.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, installLogSink, type PgExecutor } from '@ultimat3/core';
import type { Tx } from '@ultimat3/entity';
import { t } from '@ultimat3/schema';
import { installJobDriver, resetJobDriver } from './adapter';
import type { JobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { postgresJobDriver } from './driver-pg';
import { redisJobDriver } from './driver-redis';
import { type JobHandle, job, registerJob, resetJobs, restoreJobs } from './job';
import { memoryOutboxStore, outboxJobsFacade, resetJobsFacade, setJobsFacade } from './outbox';
import { registerJobs } from './register';
import { dispatchOccurrence } from './scheduler-dispatch';
import { memorySchedulerState } from './scheduler-state';
import { resetTasks, task } from './task';
import { jobWorker } from './worker';

interface Line {
  readonly msg?: string;
  readonly level?: string;
  readonly job?: string;
  readonly cause?: string;
  readonly fix?: string;
}

interface Nudge {
  readonly id: string;
}

let lines: Line[] = [];
let releaseSink = (): void => undefined;

beforeEach(() => {
  lines = [];
  releaseSink = installLogSink((line) => {
    lines.push(JSON.parse(line) as Line);
  });
});

afterEach(() => {
  releaseSink();
  resetJobsFacade();
  resetJobDriver();
  resetTasks();
  resetJobs();
});

const warned = (): readonly Line[] => lines.filter((line) => line.msg === 'X_JOB_UNREGISTERED');

const ran: string[] = [];
const nudge = (name?: string): JobHandle<Nudge> =>
  job<Nudge>({
    ...(name === undefined ? {} : { name }),
    tenant: 'none',
    input: t.object({ id: t.string }),
    idempotencyKey: ({ id }) => id,
    retry: { attempts: 1 },
    run: ({ input }) => {
      ran.push(input.id);
      return Promise.resolve();
    },
  });

const pass = (driver: JobDriver) =>
  jobWorker({ driver, drainOnShutdown: false, context: () => ctxOf({ role: 'worker' }) }).tick();

/** The memory driver standing in for a queue other processes read: it does not say `stored: false`. */
const storedDriver = (): JobDriver => ({ ...memoryJobDriver(), stored: true });

const TX = {} as unknown as Tx;
const outbox = (driver: JobDriver, tx?: Tx): void =>
  setJobsFacade(outboxJobsFacade({ store: memoryOutboxStore(), driver }, () => tx));

const HOUR_MS = 3_600_000;

/** Every way a row is stored, each run against a driver it installs itself. */
const DOORS: Readonly<
  Record<string, (handle: JobHandle<Nudge>, driver: JobDriver) => Promise<unknown>>
> = {
  'a direct enqueue': (handle, driver) => {
    installJobDriver(driver);
    return handle.enqueue({ id: 'a' });
  },
  'a delayed enqueue': (handle, driver) => {
    installJobDriver(driver);
    return handle.enqueue({ id: 'a' }, { runAt: Date.now() + HOUR_MS });
  },
  'an enqueue as an actor': (handle, driver) => {
    installJobDriver(driver);
    return handle.as({ id: 'alice' }, { id: 'a' });
  },
  'a batch': (handle, driver) => {
    installJobDriver(driver);
    return handle.enqueueMany([{ id: 'a' }, { id: 'b' }]);
  },
  'an enqueue staged in a transaction': (handle, driver) => {
    outbox(driver, TX);
    return handle.enqueue({ id: 'a' });
  },
  'a batch staged in a transaction': (handle, driver) => {
    outbox(driver, TX);
    return handle.enqueueMany([{ id: 'a' }, { id: 'b' }]);
  },
  "a task's manual run": (handle, driver) => {
    installJobDriver(driver);
    return task({
      name: 'nightly',
      cron: '0 3 * * *',
      tz: 'UTC',
      enqueue: () => [[handle, { id: 'a' }]],
    }).enqueue();
  },
  "a task's scheduled fire": (handle, driver) =>
    dispatchOccurrence(
      { driver, state: memorySchedulerState(), firing: () => undefined },
      task({
        name: 'nightly',
        cron: '0 3 * * *',
        tz: 'UTC',
        enqueue: () => [
          [handle, { id: 'a' }],
          [handle, { id: 'b' }],
        ],
      }),
      Date.UTC(2026, 6, 26, 3),
      false,
    ),
};

describe('a job no defineApi() named, on a stored queue', () => {
  for (const [door, enqueue] of Object.entries(DOORS)) {
    test(`${door} warns, once`, async () => {
      const handle = nudge();
      await enqueue(handle, storedDriver());
      expect(warned()).toHaveLength(1);
      expect(warned()[0]).toMatchObject({ level: 'warn', job: handle.name });
    });

    test(`${door} of a registered job, or one that names itself, says nothing`, async () => {
      const exported = nudge();
      registerJobs({ nudgeReader: exported });
      await enqueue(exported, storedDriver());
      resetTasks();
      await enqueue(nudge('nudge.pinned'), storedDriver());
      expect(warned()).toEqual([]);
    });
  }

  test('the line names the file that declares the job, and the import that names it', async () => {
    installJobDriver(storedDriver());
    await nudge().enqueue({ id: 'a' });
    const [line] = warned();
    expect(line?.cause).toMatch(/declared at \S*job-unregistered\.test\.ts:\d+/);
    expect(line?.fix).toContain("import '../apps/web/api/index';");
    expect(line?.fix).toContain('job-unregistered.test.ts');
  });

  test('once per job, not once per row: a second job is a second line', async () => {
    installJobDriver(storedDriver());
    const [first, second] = [nudge(), nudge()];
    for (const id of ['a', 'b', 'c']) await first.enqueue({ id });
    await first.enqueueMany([{ id: 'd' }, { id: 'e' }]);
    await second.enqueue({ id: 'a' });
    expect(warned().map((line) => line.job)).toEqual([first.name, second.name]);
  });

  test('a job registered after its declaration, before its enqueue, is a registered one', async () => {
    installJobDriver(storedDriver());
    const handle = nudge();
    registerJob('nudgeReader', handle);
    await handle.enqueue({ id: 'a' });
    expect(warned()).toEqual([]);
  });

  // What the line warns of, end to end: the queue outlives the process that declared the job.
  test('a worker that never declared the job parks its row, and runs nothing', async () => {
    const driver = storedDriver();
    installJobDriver(driver);
    ran.length = 0;
    await nudge().enqueue({ id: 'a' });
    restoreJobs([]);
    const [execution] = await pass(driver);
    expect(execution?.outcome).toBe('suspended');
    expect(ran).toEqual([]);
  });

  test('a refused enqueue stored no row, so it says nothing', async () => {
    installJobDriver(storedDriver());
    const keyless = job<Nudge>({
      tenant: 'none',
      input: t.object({ id: t.string }),
      idempotencyKey: () => '',
      retry: { attempts: 1 },
      run: () => Promise.resolve(),
    });
    await expect(keyless.enqueue({ id: 'a' })).rejects.toThrow();
    await expect(keyless.enqueueMany([{ id: 'a' }])).rejects.toThrow();
    expect(warned()).toEqual([]);
    expect(await nudge().enqueueMany([])).toEqual([]);
    expect(warned()).toEqual([]);
  });
});

describe('a job no defineApi() named, on a queue only this process reads', () => {
  for (const [door, enqueue] of Object.entries(DOORS)) {
    test(`${door} says nothing`, async () => {
      await enqueue(nudge(), memoryJobDriver());
      expect(warned()).toEqual([]);
    });
  }

  // Why silence is right there: the registry that knows the positional name is the worker's own.
  test('the job runs, under the positional name', async () => {
    const driver = memoryJobDriver();
    installJobDriver(driver);
    ran.length = 0;
    await nudge().enqueue({ id: 'a' });
    const [execution] = await pass(driver);
    expect(execution?.outcome).toBe('completed');
    expect(ran).toEqual(['a']);
  });

  // `@ultimat3/testing`'s crash simulator hands each worker a view spread from the memory driver.
  test('a view spread from the memory driver is that queue, under any name', async () => {
    installJobDriver({ ...memoryJobDriver(), name: 'sim:w1' });
    await nudge().enqueue({ id: 'a' });
    expect(warned()).toEqual([]);
  });

  test('neither shipped stored driver says it is this process’s own', () => {
    const executor: PgExecutor = { query: () => Promise.resolve([]) };
    expect(memoryJobDriver().stored).toBe(false);
    expect(postgresJobDriver({ executor }).stored).not.toBe(false);
    expect(redisJobDriver({ prefix: 'unregistered' }).stored).not.toBe(false);
  });
});

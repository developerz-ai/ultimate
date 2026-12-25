// One occurrence, dispatched twice: the queue took its jobs and the watermark write behind them was
// lost, with its process or to a database that refused it.
//
// A store the watermark does not share
// (`fireThroughDriver`: memory in `scheduler-refire.test.ts`, Postgres beside another state store in
// `.job.test.ts`, Redis in `.live.test.ts`) must know the jobs it was already given, finished or not, or
// the occurrence runs again; and a worker must still get them in the order the task lists them.

import { afterEach, expect, test } from 'bun:test';
import type { Clock } from '@ultimat3/core';
import { frozenClock } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { JobDriver } from './driver';
import { claimOf, installJobDriver, resetJobDriver } from './driver';
import { job, resetJobs } from './job';
import { jobScheduler } from './scheduler';
import type { SchedulerState } from './scheduler-state';
import { fireThroughDriver, memorySchedulerState } from './scheduler-state';
import type { TaskDefinition, TaskEnqueueEntry, TaskHandle } from './task';
import { resetTasks, task } from './task';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** This occurrence and the next are due on every clock a store may read: a server's own, and the one
 * the test preload froze, a day later. */
const DUE = Date.parse('2025-12-31T00:00:00.000Z');

/** The database a promoted standby still refuses writes for: input to the scheduler. */
class ReadOnly extends Error {
  override readonly name = 'ReadOnly';
}

export function refireScenarios(
  label: string,
  open: (clock: Clock) => JobDriver | Promise<JobDriver>,
  /** Whether a claim over two queues orders their rows as one. Postgres takes each queue's front. */
  queuesAreOne = true,
): void {
  afterEach(() => {
    resetJobs();
    resetTasks();
    resetJobDriver();
  });

  const digest = (name = 'digest', queue = 'default') =>
    job<{ org: string }>({
      name,
      queue,
      tenant: 'none',
      input: t.object({ org: t.string }),
      idempotencyKey: ({ org }) => org,
      retry: { attempts: 1 },
      run: () => Promise.resolve(),
    });

  async function world() {
    const clock = frozenClock(DUE - MINUTE);
    const driver = await open(clock);
    installJobDriver(driver);
    const inner = memorySchedulerState();
    /** `'watermark'` refuses the mark behind a fire; a number, the enqueue of that index. */
    const lost: { write: 'watermark' | number | undefined } = { write: undefined };
    const state: SchedulerState = {
      ...inner,
      markFired: (name, at) =>
        lost.write === 'watermark'
          ? Promise.reject(new ReadOnly('read-only transaction'))
          : inner.markFired(name, at),
    };
    // `inner.fire` closes over the inner mark, so the fire is the shared one over THIS state.
    const fired = async (handle: TaskHandle) => {
      let sent = 0;
      const scheduler = jobScheduler({
        driver: {
          ...driver,
          enqueue: (request) => {
            if (sent === lost.write) return Promise.reject(new ReadOnly('connection reset'));
            sent += 1;
            return driver.enqueue(request);
          },
        },
        state: { ...state, fire: (to, fire) => fireThroughDriver(state, to, fire) },
        clock,
        tasks: [handle],
        drainOnShutdown: false,
      });
      const round = await scheduler.tick();
      await scheduler.stop();
      return round.length;
    };
    /** Every row a worker can claim now, run to its end; the orgs, in the order they ran. */
    const work = async (): Promise<string[]> => {
      const rows = await driver.claim({
        queues: ['default'],
        limit: 50,
        visibilityTimeoutMs: 30_000,
        workerId: 'w',
      });
      for (const row of rows) expect(await driver.ack(row.id, claimOf(row))).toBe(true);
      return rows.map((row) => (row.input as { org: string }).org).sort();
    };
    const nightly = (
      enqueue: TaskDefinition['enqueue'],
      rest: Partial<TaskDefinition> = {},
    ): TaskHandle => {
      resetTasks();
      return task({ name: 'nightly', cron: '0 0 * * *', tz: 'UTC', enqueue, ...rest });
    };
    return { driver, clock, lost, fired, work, nightly };
  }
  const orgs =
    (handle: ReturnType<typeof digest>, ...names: string[]) =>
    (): readonly TaskEnqueueEntry[] =>
      names.map((org) => [handle, { org }] as const);

  test(`${label}: a watermark refused for a while: the occurrence runs once, however often it is tried`, async () => {
    const { clock, lost, fired, work, nightly } = await world();
    const handle = nightly(orgs(digest(), 'a'));
    await fired(handle);
    clock.advance(MINUTE);
    lost.write = 'watermark';
    const ran: string[] = [];
    for (let second = 0; second < 5; second += 1) {
      expect(await fired(handle)).toBe(0);
      ran.push(...(await work()));
      clock.advance(1_000);
    }
    lost.write = undefined;
    // The write lands at last, and is the only thing the round has left to do.
    expect(await fired(handle)).toBe(1);
    expect(await fired(handle)).toBe(0);
    expect([...ran, ...(await work())]).toEqual(['a']);
    // Tomorrow is another occurrence.
    clock.advance(DAY);
    expect(await fired(handle)).toBe(1);
    expect(await work()).toEqual(['a']);
  });

  test(`${label}: cut between two of its jobs: the first is not run again, the second is not lost`, async () => {
    const { clock, lost, fired, work, nightly } = await world();
    const handle = nightly(orgs(digest(), 'a', 'b'));
    await fired(handle);
    clock.advance(MINUTE);
    lost.write = 1;
    expect(await fired(handle)).toBe(0);
    expect(await work()).toEqual(['a']);
    lost.write = undefined;
    expect(await fired(handle)).toBe(1);
    expect(await work()).toEqual(['b']);
  });

  test(`${label}: the next build lists other jobs: what is new runs, what ran does not`, async () => {
    const { clock, lost, fired, work, nightly } = await world();
    const handle = digest();
    const before = nightly(orgs(handle, 'b', 'c'));
    await fired(before);
    clock.advance(MINUTE);
    lost.write = 'watermark';
    await fired(before);
    expect(await work()).toEqual(['b', 'c']);
    lost.write = undefined;
    const after = nightly(orgs(handle, 'a', 'b', 'd'));
    expect(await fired(after)).toBe(1);
    expect(await work()).toEqual(['a', 'd']);
  });

  test(`${label}: one worker runs the jobs of a fire in the order the task lists them, cut or whole`, async () => {
    const { driver, clock, lost, fired, nightly } = await world();
    const listed = ['h', 'c', 'e', 'a', 'g', 'b', 'f', 'd'];
    const plain = digest();
    const other = digest('digest-too', 'other');
    const handle = nightly(() =>
      listed.map((org, place) => [place % 2 === 0 ? plain : other, { org }] as const),
    );
    await fired(handle);
    clock.advance(MINUTE);
    lost.write = 5;
    expect(await fired(handle)).toBe(0);
    lost.write = undefined;
    expect(await fired(handle)).toBe(1);
    const ran: string[] = [];
    for (;;) {
      const [row] = await driver.claim({
        queues: ['default', 'other'],
        limit: 1,
        visibilityTimeoutMs: 30_000,
        workerId: 'w',
      });
      if (row === undefined) break;
      // What an app reads is the occurrence, whatever its place.
      expect(row.runAt).toBe(DUE);
      ran.push((row.input as { org: string }).org);
      await driver.ack(row.id, claimOf(row));
    }
    const front = (queue: number) => (_: string, place: number) => place % 2 === queue;
    for (const queue of [0, 1]) {
      const own = listed.filter(front(queue));
      expect(ran.filter((org) => own.includes(org))).toEqual(own);
    }
    if (queuesAreOne) expect(ran).toEqual(listed);
  });

  test(`${label}: x tasks run in the same minute is a run of its own, and stands for nothing`, async () => {
    const { clock, fired, work, nightly } = await world();
    const handle = nightly(orgs(digest(), 'a'));
    await fired(handle);
    clock.advance(MINUTE);
    await handle.enqueue();
    expect(await fired(handle)).toBe(1);
    // An operator's run is stamped by the process's own clock.
    clock.advance(DAY);
    expect(await work()).toEqual(['a', 'a']);
    await handle.enqueue();
    expect(await work()).toEqual(['a']);
  });

  test(`${label}: two tasks that fire one job at one instant are two runs`, async () => {
    const { clock, fired, work, nightly } = await world();
    const handle = digest();
    const one = nightly(orgs(handle, 'a'));
    const two = nightly(orgs(handle, 'a'), { name: 'nightly-too' });
    for (const each of [one, two]) await fired(each);
    clock.advance(MINUTE);
    for (const each of [one, two]) expect(await fired(each)).toBe(1);
    expect(await work()).toEqual(['a', 'a']);
  });

  test(`${label}: a job an older release queued, with no id of ours, is still not joined by a second`, async () => {
    const { driver, clock, fired, work, nightly } = await world();
    const handle = nightly(orgs(digest(), 'a'));
    await fired(handle);
    clock.advance(MINUTE);
    await driver.enqueue({
      name: 'digest',
      queue: 'default',
      input: { org: 'a' },
      idempotencyKey: `nightly:${DUE}:a`,
      maxAttempts: 1,
      runAt: DUE,
    });
    expect(await fired(handle)).toBe(1);
    expect(await work()).toEqual(['a']);
  });
}

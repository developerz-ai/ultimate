// Two entries of one occurrence under one idempotency key: the queue keeps one run per key, so the
// second is never queued. Said once, where the two ask for different work; never where they do not.

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { installLogSink } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { memoryJobDriver } from './driver-memory';
import { job, resetJobs } from './job';
import { dispatchOccurrence } from './scheduler-dispatch';
import { memorySchedulerState } from './scheduler-state';
import type { TaskEnqueueEntry, TaskHandle } from './task';
import { resetTasks, task } from './task';

const ORGS = ['0190a0a0-0000-7000-8000-0000000000a1', '0190a0a0-0000-7000-8000-0000000000a2'];

let lines: Record<string, unknown>[] = [];
let release = (): void => undefined;
beforeEach(() => {
  lines = [];
  release = installLogSink((line) => {
    lines.push(JSON.parse(line) as Record<string, unknown>);
  });
});
afterEach(() => {
  release();
  resetTasks();
  resetJobs();
});

const said = () => lines.filter((line) => line['msg'] === 'jobs.scheduler.key-shared');

const pay = (name = 'pay') =>
  job<{ org: string; minor: number }>({
    name,
    tenant: ({ org }) => org,
    input: t.object({ org: t.string, minor: t.number }),
    idempotencyKey: () => 'payout',
    retry: { attempts: 1 },
    run: () => Promise.resolve(),
  });

const nightly = (entries: () => readonly TaskEnqueueEntry[], name = 'nightly'): TaskHandle =>
  task({ name, cron: '0 3 * * *', tz: 'UTC', enqueue: entries });

/** `days` occurrences of `handle`, each fired into one queue; how many rows each made. */
async function fired(handle: TaskHandle, days = 1): Promise<number[]> {
  const target = { driver: memoryJobDriver(), state: memorySchedulerState(), firing: () => {} };
  const made: number[] = [];
  for (let day = 1; day <= days; day += 1) {
    const fire = await dispatchOccurrence(target, handle, Date.UTC(2025, 11, day, 3), false);
    made.push((fire?.jobs ?? []).filter(({ result }) => !result.deduped).length);
  }
  return made;
}

test('two payments under one key: one is queued, and the other is named once, by its field and no value', async () => {
  const [org = ''] = ORGS;
  const handle = pay();
  const entries = () => [100, 250, 400].map((minor) => [handle, { org, minor }] as const);
  expect(await fired(nightly(entries), 2)).toEqual([1, 1]);
  expect(said()).toEqual([
    expect.objectContaining({ level: 'warn', task: 'nightly', job: 'pay', entry: 1 }),
  ]);
  const [line] = said();
  expect(line?.['cause']).toContain('differ in input.minor:');
  expect(line?.['fix']).toMatch(/^idempotencyKey: \(input\) => `\$\{input\.minor\}`/);
  expect(JSON.stringify(line)).not.toMatch(/250|payout|0190a0a0/);
});

test('another task that does it is another line', async () => {
  const [org = ''] = ORGS;
  const handle = pay();
  const entries = () => [100, 250].map((minor) => [handle, { org, minor }] as const);
  for (const name of ['nightly', 'hourly']) await fired(nightly(entries, name));
  expect(said().map((line) => line['task'])).toEqual(['nightly', 'hourly']);
});

test.each<[string, () => readonly TaskEnqueueEntry[], number]>([
  [
    'the same payment listed twice',
    () => {
      const handle = pay();
      const [org = ''] = ORGS;
      return [
        [handle, { org, minor: 100 }],
        [handle, { minor: 100, org, note: undefined }],
      ];
    },
    1,
  ],
  [
    'a field no run would ever read',
    () => {
      const handle = pay();
      const [org = ''] = ORGS;
      return [1, 2].map((member) => [handle, { org, minor: 100, member }] as const);
    },
    1,
  ],
  [
    'one key in two orgs',
    () => {
      const handle = pay();
      return ORGS.map((org, at) => [handle, { org, minor: at }] as const);
    },
    2,
  ],
  [
    'one key of two jobs',
    () => {
      const [org = ''] = ORGS;
      return ['pay', 'refund'].map((name, at) => [pay(name), { org, minor: at }] as const);
    },
    2,
  ],
])('%s is nothing to say', async (_, entries, rows) => {
  // Built once: a job's name is declared once.
  const listed = entries();
  expect(await fired(nightly(() => listed))).toEqual([rows]);
  expect(said()).toEqual([]);
});

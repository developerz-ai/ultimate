// The worker looks for runs an older release's worker left waiting (`JobDriver.startStranded`): on its
// first pass, then on its own intervals, only for jobs that can have one, and never at a pass's cost.

import { afterEach, expect, test } from 'bun:test';
import { ctxOf, frozenClock } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { JobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { job, resetJobs } from './job';
import { jobWorker } from './worker';

afterEach(() => resetJobs());

const declare = (name: string, compensates: boolean) =>
  job({
    name,
    tenant: 'none',
    input: t.object({}),
    idempotencyKey: () => 'k',
    ...(compensates ? { compensates } : {}),
    retry: { attempts: 1 },
    run: async () => undefined,
  });

const working = (startStranded: NonNullable<JobDriver['startStranded']>) => {
  const clock = frozenClock('2026-12-23T00:00:00.000Z');
  const driver: JobDriver = { ...memoryJobDriver({ clock }), startStranded };
  const worker = jobWorker({
    driver,
    clock,
    context: () => ctxOf({ role: 'worker' }),
    drainOnShutdown: false,
  });
  return { clock, driver, worker };
};

test('asked for the compensating jobs on the first pass, again in a minute, then every five', async () => {
  declare('checkout', true);
  declare('mail', false);
  const asked: (readonly string[])[] = [];
  const left = [2, 0, 0];
  const { clock, worker } = working((names) => {
    asked.push(names);
    return Promise.resolve(left.shift() ?? 0);
  });
  await worker.tick();
  await worker.tick();
  expect(asked).toEqual([['checkout']]);
  // It found some: whoever ended those runs may be ending more.
  clock.advance(60_000);
  await worker.tick();
  expect(asked).toHaveLength(2);
  clock.advance(60_000);
  await worker.tick();
  expect(asked).toHaveLength(2);
  clock.advance(240_000);
  await worker.tick();
  expect(asked).toHaveLength(3);
});

test('no job that compensates: the store is never asked', async () => {
  declare('mail', false);
  let asked = 0;
  const { worker } = working(() => {
    asked += 1;
    return Promise.resolve(0);
  });
  await worker.tick();
  expect(asked).toBe(0);
});

test('a store that fails the question still has its jobs run, and is asked again', async () => {
  const handle = declare('checkout', true);
  let asked = 0;
  const { worker, clock, driver } = working(() => {
    asked += 1;
    return Promise.reject(new TypeError('connection reset'));
  });
  await driver.enqueue({
    name: handle.name,
    queue: 'default',
    input: {},
    idempotencyKey: 'k',
    maxAttempts: 1,
  });
  expect((await worker.tick()).map((run) => run.outcome)).toEqual(['completed']);
  clock.advance(60_000);
  await worker.tick();
  expect(asked).toBe(2);
});

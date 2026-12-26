// What reaches an attempt that waits for a step its body left running: an operator's cancel, a
// SIGTERM, an event its other branch waits for. The wait itself is `steps-in-flight-fixture.ts`, on
// every driver; a cancel, a drain and a wake are the worker's and the bus's, so memory is enough.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Clock } from '@ultimat3/core';
import {
  configureLifecycle,
  ctxOf,
  drain,
  drainExitCode,
  isUltimateError,
  logger,
  resetLifecycle,
} from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { memoryJobDriver } from './driver-memory';
import { memoryEventBus } from './events';
import { useFakeTime } from './fake-time-fixture';
import type { JobDefinition, JobRunArgs } from './job';
import { job, resetJobs } from './job';
import type { EventLookup } from './steps';
import { gate } from './steps-in-flight-rig-fixture';
import { jobWorker } from './worker';
import type { Worker } from './worker-types';

const started: Worker[] = [];
// Left running, a worker's loop reads as one that has gone silent to every later file of the process.
// Before `useFakeTime`, whose own hook gives the real timers back.
afterEach(async () => {
  for (const worker of started.splice(0)) await time.settles(worker.stop(), 5_000, 100);
});
const time = useFakeTime();
const EPOCH = Date.UTC(2026, 11, 25);
/** The fake timers' own time: the lease, the sleeps and the beats all move together. */
const clock: Clock = {
  now: () => new Date(EPOCH + performance.now()),
  monotonic: () => performance.now(),
};

const reset = (): void => {
  resetLifecycle();
  resetJobs();
};
beforeEach(reset);
afterEach(reset);

const codeOf = (reason: unknown): string => (isUltimateError(reason) ? reason.code : 'none');

/** One job on a served queue, its body running. */
async function serving(
  run: (args: JobRunArgs<object>) => Promise<unknown>,
  events?: EventLookup,
  declared: Partial<JobDefinition<object, unknown>> = {},
) {
  const driver = memoryJobDriver({ clock });
  job<object>({
    name: 'flow',
    tenant: 'none',
    input: t.object({}),
    idempotencyKey: () => 'k',
    retry: { attempts: 3, backoff: 'fixed', delay: 1_000, jitter: 'none' },
    ...declared,
    run,
  });
  const { id, runId } = await driver.enqueue({
    name: 'flow',
    queue: 'default',
    input: {},
    idempotencyKey: 'k',
    maxAttempts: 3,
  });
  const serve = (workerId: string): Worker => {
    const worker = jobWorker({
      driver: { ...driver, close: () => Promise.resolve() },
      context: () => ctxOf({ role: 'worker', buildId: 'test' }),
      workerId,
      clock,
      pollIntervalMs: 100,
      visibilityTimeoutMs: 30_000,
      heartbeatIntervalMs: 10_000,
      ...(events === undefined ? {} : { events }),
    });
    started.push(worker);
    worker.start();
    return worker;
  };
  const first = serve('w1');
  return {
    held: async () => (await first.stats()).inFlight,
    driver,
    id,
    next: (workerId = 'w2') => void serve(workerId),
    stop: () => first.stop('retired'),
    row: async () => (await driver.introspect?.job(id)) ?? expect.unreachable('memory keeps rows'),
    step: async (name: string) => (await driver.steps.get(runId, name))?.status,
    parked: () =>
      time.until(async () => (await driver.steps.get(runId, 'pause'))?.status === 'sleeping'),
  };
}

test('a cancel ends the wait at the next beat: the step is told, and nothing runs again', async () => {
  let told = 'never';
  let effects = 0;
  const at = await serving(({ step }) =>
    Promise.all([
      step.run('charge', (signal) => {
        effects += 1;
        return new Promise(() => {
          signal.addEventListener('abort', () => {
            told = codeOf(signal.reason);
          });
        });
      }),
      step.sleep('pause', '1h'),
    ]),
  );
  await at.parked();
  await at.driver.introspect?.cancel?.(at.id);
  expect(await at.held()).toBe(1);
  await time.advance(10_100, 100);
  // Not the 30 s of the bound: nothing it did could be recorded any more.
  expect([told, await at.held()]).toEqual(['X_JOB_LEASE_LOST', 0]);
  await time.advance(2 * 3_600_000, 60_000);
  expect([effects, (await at.row()).state, await at.step('charge')]).toEqual([
    1,
    'cancelled',
    undefined,
  ]);
});

describe('a SIGTERM while a step is waited for', () => {
  test('one that ends inside the budget is recorded, and the run parks as it was', async () => {
    configureLifecycle({ deadlineMs: 20_000 });
    const vendor = gate();
    let effects = 0;
    const at = await serving(({ step }) =>
      Promise.all([
        step.run('charge', async () => {
          effects += 1;
          await vendor.opened;
        }),
        step.sleep('pause', '1h'),
      ]),
    );
    await at.parked();
    const drained = drain('SIGTERM');
    await time.advance(5_000, 100);
    expect((await at.row()).state).toBe('running');
    vendor.open();
    await time.settles(drained, 5_000, 100);
    expect([await at.step('charge'), (await at.row()).state, drainExitCode()]).toEqual([
      'completed',
      'suspended',
      0,
    ]);
    resetLifecycle();
    at.next();
    await time.until(async () => (await at.row()).state === 'done', 2 * 3_600_000, 10_000);
    expect(effects).toBe(1);
  });

  test('one that ends once the cut-off told the body to stop is recorded still', async () => {
    configureLifecycle({ deadlineMs: 20_000 });
    let effects = 0;
    const at = await serving(({ step, ctx }) =>
      Promise.all([
        step.run('charge', async (signal) => {
          effects += 1;
          await new Promise((heard) => signal.addEventListener('abort', heard));
          await time.sleep(200);
        }),
        // Work of the body's own that stops at the cut-off: the body is over with the charge running.
        new Promise((_, stop) => {
          ctx.signal.addEventListener('abort', () => stop(ctx.signal.reason));
        }).then(() => undefined),
      ]),
    );
    await time.until(() => effects === 1);
    await time.settles(drain('SIGTERM'), 25_000, 100);
    const row = await at.row();
    expect([await at.step('charge'), row.state, row.attempt]).toEqual(['completed', 'ready', 0]);
    expect(row.lastError).toContain('X_DRAINING');
  });

  test('one that ignores the cut-off holds nothing: the row goes back uncounted', async () => {
    configureLifecycle({ deadlineMs: 20_000 });
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const at = await serving(({ step }) =>
      Promise.all([step.run('charge', () => time.sleep(600_000)), step.sleep('pause', '1h')]),
    );
    await at.parked();
    await time.settles(drain('SIGTERM'), 25_000, 100);
    const row = await at.row();
    warn.mockRestore();
    expect([row.state, row.attempt, await at.step('charge')]).toEqual(['ready', 0, undefined]);
  });
});

describe('a deploy on a run whose body does not stop by itself', () => {
  test('a job of one attempt tries its login once, however many deploys follow', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const settled: string[] = [];
    let logins = 0;
    const at = await serving(
      ({ step }) =>
        Promise.all([
          step.run('login', () => {
            logins += 1;
            return Promise.reject(new TypeError('wrong password'));
          }),
          step.run('report', () => new Promise(() => undefined)),
        ]),
      undefined,
      {
        retry: { attempts: 1 },
        timeout: '10m',
        onSettled: async ({ outcome }) => {
          settled.push(outcome);
        },
      },
    );
    await time.until(async () => (await at.step('login')) === 'failed');
    for (const deploy of ['w2', 'w3', 'w4']) {
      configureLifecycle({ deadlineMs: 20_000 });
      await time.settles(drain('SIGTERM'), 25_000, 100);
      resetLifecycle();
      at.next(deploy);
      await time.advance(1_000, 100);
    }
    const row = await at.row();
    warn.mockRestore();
    expect([logins, settled, row.state, row.attempt]).toEqual([1, ['dead-lettered'], 'dead', 1]);
    expect(row.lastError).toContain('wrong password');
  });

  // A process announces one deadline for its drain. Were the hand-back moved forward after the cut-off, by a
  // second signal or a budget cut short, the failure would go back uncounted.
  test('a failure is counted though the process is told to stop again after the cut-off', async () => {
    configureLifecycle({ deadlineMs: 20_000 });
    let told = false;
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const at = await serving(({ step }) =>
      Promise.all([
        step.run('ship', () => Promise.reject(new TypeError('carrier down'))),
        step.run('report', (signal) => {
          signal.addEventListener('abort', () => {
            told = true;
          });
          return new Promise(() => undefined);
        }),
      ]),
    );
    await time.until(async () => (await at.step('ship')) === 'failed');
    const stopping: Promise<unknown>[] = [drain('SIGTERM')];
    await time.until(() => told, 25_000, 50);
    configureLifecycle({ deadlineMs: 300 });
    stopping.push(drain('SIGTERM'), at.stop());
    await time.settles(Promise.all(stopping), 5_000, 10);
    const row = await at.row();
    warn.mockRestore();
    expect([row.state, row.attempt]).toEqual(['ready', 1]);
    expect(row.lastError).toContain('carrier down');
  });

  // The cut-off says how long the run has left: cut at once, the charge would be made again.
  test('a failure waits for the step it told to stop, and both are on the record', async () => {
    configureLifecycle({ deadlineMs: 20_000 });
    let charges = 0;
    const at = await serving(({ step, attempt }) =>
      Promise.all([
        step.run('charge', async (signal) => {
          charges += 1;
          await new Promise((heard) => signal.addEventListener('abort', heard));
          await time.sleep(200);
        }),
        step.run('ship', () =>
          attempt === 1 ? Promise.reject(new TypeError('carrier down')) : 'shipped',
        ),
      ]),
    );
    await time.until(async () => (await at.step('ship')) === 'failed');
    await time.settles(drain('SIGTERM'), 25_000, 100);
    expect([await at.step('charge'), (await at.row()).attempt]).toEqual(['completed', 1]);
    resetLifecycle();
    at.next();
    await time.until(async () => (await at.row()).state === 'done', 10_000, 100);
    expect(charges).toBe(1);
  });

  test('a step it comes to after the cut-off runs once, on the next worker', async () => {
    configureLifecycle({ deadlineMs: 20_000 });
    const handedBack = gate();
    const effects: string[] = [];
    let bodies = 0;
    const at = await serving(async ({ step }) => {
      bodies += 1;
      const body = bodies;
      await step.run('first', () => effects.push(`first by ${body}`));
      if (body === 1) await handedBack.opened;
      await step.run('charge', () => effects.push(`charge by ${body}`));
    });
    await time.until(() => effects.length === 1);
    const drained = drain('SIGTERM');
    await time.until(async () => (await at.row()).state === 'ready', 25_000, 100);
    handedBack.open();
    await time.settles(drained, 5_000, 100);
    resetLifecycle();
    at.next();
    await time.until(async () => (await at.row()).state === 'done', 5_000, 100);
    expect(effects).toEqual(['first by 1', 'charge by 2']);
  });
});

/** `turns` before the charge starts: beside the wait, or only once the body is already over. */
const wokenLate = async (turns: number) => {
  const vendor = gate();
  const charging = gate();
  const bus = memoryEventBus({ clock });
  // The Postgres bus's shape: a publish wakes the runs it finds parked, and this one is running.
  const waking: EventLookup = { now: bus.now, find: bus.find, wakes: true };
  const approvals: unknown[] = [];
  const at = await serving(async ({ step }) => {
    const [approval] = await Promise.all([
      step.waitForEvent('approval', 'approved', { schema: t.object({ by: t.string }) }),
      time.flush(turns).then(() =>
        step.run('charge', () => {
          charging.open();
          return vendor.opened;
        }),
      ),
    ]);
    approvals.push(approval);
  }, waking);
  await time.until(async () => (await at.step('approval')) === 'waiting');
  await charging.opened;
  await time.advance(1_000, 100);
  expect((await at.row()).state).toBe('running');
  await bus.publish('approved', { by: 'ann' });
  vendor.open();
  await time.until(async () => (await at.row()).state === 'done', 5_000, 100);
  expect(approvals).toEqual([{ by: 'ann' }]);
};

test('an event published while the attempt waits resumes the run at once, not at the backstop', () =>
  wokenLate(0));

test('the same when the step waited for began as the body was ending', () => wokenLate(1));

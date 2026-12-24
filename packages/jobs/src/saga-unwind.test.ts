// The rules under the endings table (`saga-endings-fixture.ts`) that need a closer look: what an
// unwind does with a step it cannot undo, what it waits for, what it never starts, and how a cancel
// reads — to the caller, to the worker under it, and to a busy key.

import { afterEach, describe, expect, type Mock, spyOn, test } from 'bun:test';
import { ctxOf, frozenClock, type logger } from '@ultimat3/core';
import { installClock } from '@ultimat3/core/adapter';
import { t } from '@ultimat3/schema';
import type { JobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { executeJob } from './execute';
import { useFakeTime } from './fake-time-fixture';
import type { AnyJobHandle, JobDefinition, JobRunArgs } from './job';
import { job, resetJobs } from './job';
import { jobLeaseKey } from './leases';
import { enqueuedAttempts } from './retry';
import { UNWIND_SETTLE_MS } from './steps-unwind';
import { jobWorker } from './worker';

const time = useFakeTime();
let spies: Mock<typeof logger.error>[] = [];
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  spies = [];
  resetJobs();
});

type Body = (args: JobRunArgs<object>, effects: string[]) => Promise<unknown>;

async function saga(run: Body, declared: Partial<JobDefinition<object, unknown>> = {}) {
  const clock = frozenClock('2026-12-23T00:00:00.000Z');
  const driver: JobDriver = memoryJobDriver({ clock });
  const effects: string[] = [];
  const handle = job<object>({
    name: 'checkout',
    tenant: 'none',
    input: t.object({}),
    idempotencyKey: () => 'k',
    compensates: true,
    retry: { attempts: 1, backoff: 'fixed', delay: 1_000, jitter: 'none' },
    ...declared,
    run: (args) => run(args, effects),
  }) as unknown as AnyJobHandle;
  const { id } = await driver.enqueue({
    name: handle.name,
    queue: 'default',
    input: {},
    idempotencyKey: 'k',
    maxAttempts: enqueuedAttempts(handle.retry, true),
  });
  const row = async () =>
    (await driver.introspect?.job(id)) ?? expect.unreachable('memory keeps the row');
  const claim = async () =>
    (
      await driver.claim({
        queues: ['default'],
        limit: 1,
        visibilityTimeoutMs: 30_000,
        workerId: 'w',
      })
    )[0];
  /** One attempt, time moving until it ends. */
  const attempt = async () => {
    clock.advance(60_000);
    const claimed = (await claim()) ?? expect.unreachable('the row was due');
    const ctx = ctxOf({ role: 'worker', buildId: 'test' });
    return time.settles(executeJob({ driver, claimed, handle, ctx }), 30_000, 100);
  };
  return { driver, clock, effects, handle, id, row, claim, attempt };
}

/** A step whose effect and whose undo are both recorded in `effects`. */
const step = (
  { step: api }: JobRunArgs<object>,
  effects: string[],
  name: string,
  work: () => unknown = () => undefined,
) =>
  api.run(
    name,
    async () => {
      await work();
      effects.push(name);
      return name;
    },
    {
      compensate: () => {
        effects.push(`undo ${name}`);
      },
    },
  );

/** What a step's own call out raises: input to the runner. */
const DOWN = new RangeError('down');
const down = (): never => {
  throw DOWN;
};

describe('what an unwind cannot undo', () => {
  test('a completed step the body never gets back to is named, and nothing under it is undone', async () => {
    let broken = false;
    const run = await saga(
      async (args, effects) => {
        await step(args, effects, 'charge');
        if (broken) down();
        await step(args, effects, 'reserve');
        broken = true;
        down();
      },
      { retry: { attempts: 2, backoff: 'fixed', delay: 0, jitter: 'none' } },
    );
    const outcomes = [];
    for (let tries = 0; tries < 4; tries += 1) outcomes.push((await run.attempt()).outcome);
    expect(outcomes).toEqual(['retried', 'retried', 'retried', 'dead-lettered']);
    const dead = await run.row();
    expect(dead.lastError).toContain('X_JOB_COMPENSATION_FAILED');
    expect(dead.lastError).toContain('back at step "reserve"');
    // Never the refund before the release: last in, first out, or not at all.
    expect(run.effects).toEqual(['charge', 'reserve']);

    broken = false;
    await run.driver.introspect?.requeue(run.id);
    expect((await run.attempt()).outcome).toBe('dead-lettered');
    expect(run.effects).toEqual(['charge', 'reserve', 'undo reserve', 'undo charge']);
  });

  test('a payload that no longer parses is not a finished unwind', async () => {
    let shape = t.object({});
    const run = await saga(
      async (args, effects) => {
        await step(args, effects, 'charge');
        down();
      },
      { retry: { attempts: 2, backoff: 'fixed', delay: 0, jitter: 'none' } },
    );
    await run.attempt();
    shape = t.object({ added: t.string }) as never;
    const parse = spyOn(run.handle, 'parse').mockImplementation((value) => shape.parse(value));
    for (let tries = 0; tries < 3; tries += 1) await run.attempt();
    expect((await run.row()).lastError).toContain('X_JOB_COMPENSATION_FAILED');
    parse.mockRestore();
    await run.driver.introspect?.requeue(run.id);
    await run.attempt();
    expect(run.effects).toEqual(['charge', 'undo charge']);
  });
});

describe('what the body left behind', () => {
  test('a Promise.all sibling still in flight is waited for, recorded, and undone', async () => {
    const run = await saga(async (args, effects) => {
      await Promise.all([
        step(args, effects, 'charge', () => time.sleep(UNWIND_SETTLE_MS - 1_000)),
        args.step.run('ship', down),
      ]);
    });
    expect((await run.attempt()).outcome).toBe('dead-lettered');
    expect(run.effects).toEqual(['charge', 'undo charge']);
  });

  test('a branch not yet back at a step an earlier try completed is waited for too', async () => {
    const run = await saga(
      async (args, effects) => {
        await Promise.all([
          time.sleep(1_000).then(() => step(args, effects, 'charge')),
          args.step.run('ship', async () => {
            // The first try charges before it fails; the last one fails first.
            if (args.attempt === 1) await time.sleep(2_000);
            down();
          }),
        ]);
      },
      { retry: { attempts: 2, backoff: 'fixed', delay: 0, jitter: 'none' } },
    );
    expect((await run.attempt()).outcome).toBe('retried');
    expect((await run.attempt()).outcome).toBe('dead-lettered');
    expect(run.effects).toEqual(['charge', 'undo charge']);
    expect((await run.row()).lastError).toContain('down');
  });

  test('the body is told to stop when its undos begin', async () => {
    const run = await saga(async (args, effects) => {
      args.ctx.signal.addEventListener('abort', () => effects.push('body stopped'));
      await step(args, effects, 'charge');
      down();
    });
    await run.attempt();
    expect(run.effects).toEqual(['charge', 'body stopped', 'undo charge']);
  });

  test('a step that lands once the undos run is refused, never recorded as done and left standing', async () => {
    const run = await saga(async (args, effects) => {
      await args.step.run('charge', () => effects.push('charge'), {
        compensate: async () => {
          await time.sleep(2_000);
          effects.push('undo charge');
        },
      });
      await Promise.all([
        step(args, effects, 'late', () => time.sleep(UNWIND_SETTLE_MS + 1_000)),
        args.step.run('ship', down),
      ]);
    });
    expect((await run.attempt()).outcome).toBe('dead-lettered');
    expect(run.effects).toEqual(['charge', 'late', 'undo charge']);
    const { runId } = await run.row();
    expect(await run.driver.steps.get(runId, 'late')).toBeUndefined();
  });

  test('one that never ends is not waited for past the bound, and the rest is undone', async () => {
    const run = await saga(async (args, effects) => {
      await step(args, effects, 'charge');
      await Promise.all([
        step(args, effects, 'hung', () => new Promise(() => undefined)),
        args.step.run('ship', down),
      ]);
    });
    expect((await run.attempt()).outcome).toBe('dead-lettered');
    expect(run.effects).toEqual(['charge', 'undo charge']);
  });

  // Under a clock of its own a simulation arms no timer and moves none: the bound is the clock's.
  test('under an installed clock the bound passes on it, with no timer to wait out', async () => {
    const run = await saga(
      async (args, effects) => {
        if (args.attempt > 1) down();
        await step(args, effects, 'charge');
        down();
      },
      { retry: { attempts: 2, backoff: 'fixed', delay: 0, jitter: 'none' } },
    );
    await run.attempt();
    const ambient = frozenClock(0);
    const release = installClock(ambient);
    try {
      run.clock.advance(60_000);
      const claimed = (await run.claim()) ?? expect.unreachable('the row was due');
      const { driver, handle } = run;
      const ctx = ctxOf({ role: 'worker', buildId: 'test' });
      // No fake time moves here: a timer of the unwind's own would never fire.
      const { error } = await executeJob({ driver, claimed, handle, ctx });
      expect(error).toContain('back at step "charge"');
      expect(ambient.now().getTime()).toBe(UNWIND_SETTLE_MS);
    } finally {
      release();
    }
  });

  test('under an installed clock a sibling still in flight is waited for all the same', async () => {
    const turns = async () => {
      for (let at = 0; at < 50; at += 1) await new Promise((next) => setImmediate(next));
    };
    const run = await saga(async (args, effects) => {
      await Promise.all([step(args, effects, 'charge', turns), args.step.run('ship', down)]);
    });
    const release = installClock(frozenClock(0));
    try {
      expect((await run.attempt()).outcome).toBe('dead-lettered');
      expect(run.effects).toEqual(['charge', 'undo charge']);
    } finally {
      release();
    }
  });

  test('a once step the run turned round on before it began is not run, and is not an unknown', async () => {
    let paid = 0;
    const run = await saga(async (args, effects) => {
      await step(args, effects, 'charge');
      await Promise.all([
        args.step.run('ship', down),
        args.step.run('payout', () => (paid += 1), { once: true, compensate: () => undefined }),
      ]);
    });
    // The write of `started` is on the wire while the sibling fails and the unwind begins.
    const { put } = run.driver.steps;
    run.driver.steps.put = async (record, by) => {
      await put(record, by);
      if (record.status === 'started') await time.sleep(50);
    };
    expect((await run.attempt()).outcome).toBe('dead-lettered');
    expect([paid, run.effects]).toEqual([0, ['charge', 'undo charge']]);
    expect((await run.row()).lastError).not.toContain('X_JOB_COMPENSATION_FAILED');
  });

  test('a body past its deadline starts no step more, on a retry as on an unwind', async () => {
    const late: string[] = [];
    const run = await saga(
      async (args, effects) => {
        await step(args, effects, 'charge');
        // Never reads its signal, and comes back long after the job gave up on it.
        await time.sleep(2_000);
        await step(args, late, 'reserve');
      },
      { timeout: 1_000, retry: { attempts: 2, backoff: 'fixed', delay: 0, jitter: 'none' } },
    );
    expect((await run.attempt()).outcome).toBe('retried');
    await time.advance(5_000, 100);
    expect(late).toEqual([]);
    expect((await run.attempt()).outcome).toBe('dead-lettered');
    await time.advance(5_000, 100);
    expect([run.effects, late]).toEqual([['charge', 'undo charge'], []]);
  });
});

describe('a retry its key refuses', () => {
  test("whenBusy: 'fail' waits its turn and is undone, where a fresh run is failed", async () => {
    const run = await saga(
      async (args, effects) => {
        await step(args, effects, 'charge');
        down();
      },
      {
        concurrency: { key: () => 'account-1', limit: 1, whenBusy: 'fail' },
        retry: { attempts: 3, backoff: 'fixed', delay: 0, jitter: 'none' },
      },
    );
    const worker = jobWorker({
      driver: run.driver,
      clock: run.clock,
      context: () => ctxOf({ role: 'worker', buildId: 'test' }),
      pollIntervalMs: 0,
      drainOnShutdown: false,
    });
    const tick = () => time.settles(worker.tick());
    await tick();
    expect(run.effects).toEqual(['charge']);
    const key = jobLeaseKey('checkout', 'account-1');
    const peer = await run.driver.leases?.acquire(key, 1, 3_600_000, 'peer');
    for (let tries = 0; tries < 5; tries += 1) {
      run.clock.advance(1);
      await tick();
    }
    expect([(await run.row()).state, run.effects]).toEqual(['ready', ['charge']]);
    if (peer !== undefined) await run.driver.leases?.release(peer);
    run.clock.advance(1);
    await tick();
    expect((await run.row()).state).toBe('dead');
    expect((await run.row()).lastError).toContain('X_JOB_KEY_BUSY');
    expect(run.effects).toEqual(['charge', 'undo charge']);
  });
});

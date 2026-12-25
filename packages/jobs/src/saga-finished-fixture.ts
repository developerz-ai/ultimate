// What a compensated run ends as when the process or the release under it changed: killed after its
// last step and before its ack, it had finished, and is never undone; and a step is undone by what the
// build that completed it declared. One table over memory (`saga-finished.test.ts`), Postgres
// (`.job.test.ts`) and Redis (`.live.test.ts`).

import { afterEach, expect, test } from 'bun:test';
import { ctxOf } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { JobDriver } from './driver';
import { installJobDriver, resetJobDriver } from './driver';
import { eventBus } from './events';
import { executeJob } from './execute';
import type { AnyJobHandle, JobDefinition, JobRunArgs } from './job';
import { job, resetJobs } from './job';
import { cancelJobFor } from './job-status';
import type { LeaseStore } from './leases';
import { memoryLeaseStore } from './leases';
import type { JobLimiter } from './limiter';
import { limiter, resetLimiters } from './limiter';
import { withLimiter } from './limiter-spend';
import { enqueuedAttempts } from './retry';
import type { EndingsHarness } from './saga-endings-fixture';

const ORG = '0190a0a0-0000-7000-8000-0000000000a1';
const LEASE_MS = 30_000;
/** An event of the jobs bus: what `waitForEvent` waits for, never a realtime channel. */
const APPROVED = 'approved';

type Order = { readonly org: string };
type Body = (args: JobRunArgs<Order>, world: World) => Promise<unknown>;

/** What a step's own call out raises: input to the runner. */
class CarrierDown extends Error {
  override readonly name = 'CarrierDown';
}

interface World {
  readonly effects: string[];
  /** The step `name`, its effect and its undo recorded. */
  step(args: JobRunArgs<Order>, name: string): Promise<unknown>;
  down(): never;
  /** The process ends here: whatever is awaited never answers, and the lease lapses. */
  die(): Promise<never>;
}

export function sagaFinished(label: string, harness: EndingsHarness): void {
  const { time } = harness;
  afterEach(() => {
    resetLimiters();
    resetJobs();
    resetJobDriver();
  });

  async function open(attempts: number) {
    const driver = await harness.driver();
    /** A limiter's place is given back over the network: the body has returned well before its job. */
    const store = driver.leases ?? memoryLeaseStore();
    const leases: LeaseStore = {
      ...store,
      release: async (lease) => {
        if (lost.release) await new Promise<never>(() => undefined);
        for (let turn = 0; turn < 5; turn += 1) await new Promise((next) => setImmediate(next));
        return store.release(lease);
      },
    };
    installJobDriver({ ...driver, leases });
    let dead = false;
    /** The body of this attempt is over, however it ended. */
    let bodyOver = false;
    /** The next this many acks are sent by a process that is killed as it sends them. */
    const lost = { acks: 0, release: false };
    const die = (): Promise<never> => {
      dead = true;
      return new Promise<never>(() => undefined);
    };
    const effects: string[] = [];
    const world: World = {
      effects,
      step: ({ step }, name) =>
        step.run(
          name,
          () => {
            effects.push(name);
            return name;
          },
          { compensate: () => void effects.push(`undo ${name}`) },
        ),
      down: () => {
        throw new CarrierDown('carrier down');
      },
      die,
    };
    const over: JobDriver = {
      ...driver,
      ack: (id, by) => {
        if (lost.acks === 0) return driver.ack(id, by);
        lost.acks -= 1;
        return die();
      },
    };
    let jobId = '';
    /** The build that is deployed: `declared` is what this one says of the job. */
    const deploy = (run: Body, declared: Partial<JobDefinition<Order>> = {}): AnyJobHandle => {
      resetJobs();
      return job<Order>({
        name: 'checkout',
        tenant: ({ org }) => org,
        input: t.object({ org: t.string }),
        idempotencyKey: () => 'o-1',
        compensates: true,
        ...declared,
        retry: { attempts, backoff: 'fixed', delay: 1_000, jitter: 'none' },
        onSettled: async (settled) => {
          const said = settled.outcome === 'completed' ? ` ${String(settled.result)}` : '';
          effects.push(`told ${settled.outcome}${said}`);
        },
        run: async (args) => {
          try {
            return await run(args, world);
          } finally {
            bodyOver = true;
          }
        },
      }) as unknown as AnyJobHandle;
    };
    const enqueue = async (handle: AnyJobHandle): Promise<void> => {
      jobId = (
        await driver.enqueue({
          name: handle.name,
          queue: 'default',
          input: { org: ORG },
          idempotencyKey: 'o-1',
          tenantId: ORG,
          maxAttempts: enqueuedAttempts(handle.retry, true),
        })
      ).id;
    };
    const claim = async () =>
      (
        await driver.claim({
          queues: ['default'],
          limit: 1,
          visibilityTimeoutMs: LEASE_MS,
          workerId: 'w',
        })
      )[0];
    /**
     * One attempt, to its end or to the instant its process dies in it; then the lease lapses. `passing`:
     * fake time goes by, this much a turn, once the body is over and never before: a real server
     * answers in its own time, and a clock that ran meanwhile spent the deadline of a body at work.
     */
    const attempt = async (handle: AnyJobHandle, passing = 0): Promise<string> => {
      const claimed = (await claim()) ?? expect.unreachable('a row was claimable');
      dead = false;
      bodyOver = false;
      let outcome: string | undefined;
      const ctx = ctxOf({ role: 'worker', buildId: 'test' });
      executeJob({ driver: over, claimed, handle, ctx }).then(
        (execution) => {
          outcome = execution.outcome;
        },
        (error: unknown) => {
          outcome = String(error);
        },
      );
      while (outcome === undefined && !dead) {
        await (bodyOver && passing > 0 ? time.advance(passing, passing) : time.flush(1));
      }
      await harness.elapse(driver, LEASE_MS + 60_000);
      return outcome ?? 'killed';
    };
    const state = async () =>
      (await driver.tenantJobs?.status({ jobId, tenantId: ORG }))?.state ?? 'gone';
    const cancel = async () => (await cancelJobFor(driver, { jobId, tenantId: ORG }))?.state;
    /** Nothing is left to claim, whatever time passes. */
    const ended = async () => expect(await claim()).toBeUndefined();
    return { effects, lost, deploy, enqueue, attempt, state, cancel, ended };
  }

  const order: Body = async (args, { step }) => {
    await step(args, 'charge');
    await step(args, 'ship');
    return 'shipped';
  };

  for (const kills of [1, 2]) {
    test(`${label}: killed ${kills === 1 ? 'once' : 'twice'} before the ack of a last try that finished: completed, not undone`, async () => {
      const run = await open(1);
      const handle = run.deploy(order);
      await run.enqueue(handle);
      run.lost.acks = kills;
      const answered: string[] = [];
      for (let tries = 0; tries <= kills; tries += 1) answered.push(await run.attempt(handle));
      expect(answered).toEqual([...Array<string>(kills).fill('killed'), 'completed']);
      expect(run.effects).toEqual(['charge', 'ship', 'told completed shipped']);
      expect(await run.state()).toBe('done');
      await run.ended();
    });
  }

  test(`${label}: killed as it undid itself, a run whose replay then returns is still undone`, async () => {
    const run = await open(1);
    let carrier = 'down';
    const handle = run.deploy(async (args, { step, down, die, effects }) => {
      await step(args, 'charge');
      await args.step.run('ship', () => 'label', {
        compensate: async () => {
          if (effects.includes('killed')) return;
          effects.push('killed');
          await die();
        },
      });
      return carrier === 'down' ? down() : 'shipped';
    });
    await run.enqueue(handle);
    expect(await run.attempt(handle)).toBe('killed');
    carrier = 'up';
    expect(await run.attempt(handle)).toBe('dead-lettered');
    expect(run.effects).toEqual(['charge', 'killed', 'undo charge', 'told dead-lettered']);
    expect(await run.state()).toBe('dead');
  });

  test(`${label}: a last try killed short of a step is undone, though the body swallows the refusal`, async () => {
    const run = await open(1);
    const handle = run.deploy(async (args, { step, die }) => {
      await step(args, 'charge');
      await args.step.run('ship', die).catch(() => undefined);
      return 'shipped, it thinks';
    });
    await run.enqueue(handle);
    expect(await run.attempt(handle)).toBe('killed');
    expect(await run.attempt(handle)).toBe('dead-lettered');
    expect(run.effects).toEqual(['charge', 'undo charge', 'told dead-lettered']);
  });

  const bestEffort: readonly (readonly [string, Body])[] = [
    [
      'a step that failed, and was swallowed,',
      async ({ step }, { down, effects }) => {
        await step
          .run('receipt', () => {
            effects.push('receipt refused');
            down();
          })
          .catch(() => undefined);
      },
    ],
    [
      'a last step nobody awaited',
      async ({ step }, { effects }) => {
        void step.run('metric', () => void effects.push('metric')).catch(() => undefined);
      },
    ],
    [
      'a step still running beside the last one',
      async ({ step }, { effects }) => {
        const running = step.run('metric', () => {
          effects.push('metric');
          return new Promise(() => undefined);
        });
        running.catch(() => undefined);
        await step.run('archive', () => 'archived');
      },
    ],
    [
      'a step still running beside a later one that failed, and was swallowed,',
      async ({ step }, { down, effects }) => {
        const running = step.run('metric', () => {
          effects.push('metric');
          return new Promise(() => undefined);
        });
        running.catch(() => undefined);
        await step.run('receipt', down).catch(() => undefined);
      },
    ],
    [
      'a required wait that timed out, and was caught,',
      async ({ step }, { down }) => {
        const wait = { schema: t.object({ ok: t.boolean }), timeout: 0, required: true } as const;
        if ((await step.waitForEvent('answer', APPROVED, wait).catch(() => 'none')) !== 'none')
          down();
      },
    ],
    [
      'a wait whose event was refused, and was caught,',
      async ({ step }, { down }) => {
        await eventBus().publish(APPROVED, { ok: 'not a boolean' });
        const wait = { schema: t.object({ ok: t.boolean }), timeout: '1h' } as const;
        if ((await step.waitForEvent('answer', APPROVED, wait).catch(() => 'none')) !== 'none')
          down();
      },
    ],
  ];
  for (const [what, tail, limited] of bestEffort.flatMap(
    ([what, tail]) =>
      [
        [what, tail, false],
        [`${what} behind a limiter`, tail, true],
      ] as const,
  )) {
    test(`${label}: ${what} is an outcome: the last try that finished past it is completed`, async () => {
      const run = await open(1);
      const handle = run.deploy(
        async (args, world) => {
          await order(args, world);
          await tail(args, world);
          return 'shipped';
        },
        limited ? { limiter: limiter('carrier', { concurrency: 1 }) } : {},
      );
      await run.enqueue(handle);
      run.lost.acks = 1;
      expect(await run.attempt(handle)).toBe('killed');
      const before = [...run.effects];
      expect(before).toContain('ship');
      expect(await run.attempt(handle)).toBe('completed');
      expect(run.effects).toEqual([...before, 'told completed shipped']);
      expect(await run.state()).toBe('done');
    });
  }

  test(`${label}: steps the body runs beside itself and finished are not undone for being replayed last`, async () => {
    const run = await open(1);
    const handle = run.deploy(async (args, { step, effects }) => {
      const beside = (async () => {
        await step(args, 'reserve');
        for (let turn = 0; turn < 5; turn += 1) await new Promise((next) => setImmediate(next));
        await step(args, 'label');
      })();
      beside.catch(() => undefined);
      await args.step.run('ship', async () => {
        await beside;
        effects.push('ship');
      });
      return 'shipped';
    });
    await run.enqueue(handle);
    run.lost.acks = 1;
    expect(await run.attempt(handle)).toBe('killed');
    expect(await run.attempt(handle)).toBe('completed');
    expect(run.effects).toEqual(['reserve', 'label', 'ship', 'told completed shipped']);
  });

  test(`${label}: a step that failed and was not swallowed ends the run: undone, by whichever try`, async () => {
    const run = await open(2);
    let dies = false;
    const handle = run.deploy(async (args, { step, down, die }) => {
      await step(args, 'charge');
      await args.step.run('ship', () => (dies ? die() : down()));
    });
    await run.enqueue(handle);
    expect(await run.attempt(handle)).toBe('retried');
    dies = true;
    expect(await run.attempt(handle)).toBe('killed');
    expect(await run.attempt(handle)).toBe('dead-lettered');
    expect(run.effects).toEqual(['charge', 'undo charge', 'told dead-lettered']);
  });

  test(`${label}: a body that ran another job's inside it goes on when that one returns: short of a step, it is undone`, async () => {
    const run = await open(1);
    const label = job<Order>({
      name: 'label',
      tenant: ({ org }) => org,
      input: t.object({ org: t.string }),
      idempotencyKey: () => 'l-1',
      retry: { attempts: 1 },
      run: ({ step }) => step.run('label', () => 'label'),
    });
    const handle = run.deploy(async (args, { step, die }) => {
      await step(args, 'charge');
      await label.run(args);
      await args.step.run('ship', die).catch(() => undefined);
      return 'shipped, it thinks';
    });
    await run.enqueue(handle);
    expect(await run.attempt(handle)).toBe('killed');
    expect(await run.attempt(handle)).toBe('dead-lettered');
    expect(run.effects).toEqual(['charge', 'undo charge', 'told dead-lettered']);
  });

  /** `vendor`'s one place is taken until what this answers is called. */
  const taken = (vendor: JobLimiter): (() => Promise<void>) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const holding = withLimiter(vendor, () => promise);
    return () => {
      resolve();
      return holding;
    };
  };

  for (const [what, ships, outcome, after] of [
    ['had finished is completed', true, 'completed', ['told completed shipped']],
    ['is short of a step is undone', false, 'dead-lettered', ['undo charge', 'told dead-lettered']],
  ] as const) {
    test(`${label}: turned away by a busy budget however often, a run past its last try that ${what} once there is room`, async () => {
      const run = await open(1);
      const vendor = limiter('vendor', { concurrency: 1 });
      const handle = run.deploy(async (args, { step, die }) => {
        await withLimiter(vendor, () => step(args, 'charge'));
        await (ships ? step(args, 'ship') : args.step.run('ship', die));
        return 'shipped';
      });
      await run.enqueue(handle);
      run.lost.acks = 1;
      expect(await run.attempt(handle)).toBe('killed');
      const before = [...run.effects];
      const free = taken(vendor);
      for (let tries = 0; tries < 4; tries += 1) expect(await run.attempt(handle)).toBe('retried');
      await free();
      expect(await run.attempt(handle)).toBe(outcome);
      expect(run.effects).toEqual([...before, ...after]);
    });
  }

  for (const reached of [true, false]) {
    test(`${label}: a cancelled run ${reached ? 'with nothing out of reach is undone at once, however busy the budget' : 'whose charge a busy budget keeps out of reach is undone once there is room'}`, async () => {
      const run = await open(3);
      const vendor = limiter('vendor', { concurrency: 1 });
      const handle = run.deploy(async (args, { step }) => {
        await (reached ? step(args, 'charge') : withLimiter(vendor, () => step(args, 'charge')));
        if (args.attempt === 1 && !reached) await args.step.sleep('cooling-off', '1s');
        await withLimiter(vendor, () => step(args, 'ship'));
      });
      await run.enqueue(handle);
      let free = reached ? taken(vendor) : undefined;
      expect(await run.attempt(handle)).toBe(reached ? 'retried' : 'suspended');
      expect(await run.cancel()).toBe('ready');
      free ??= taken(vendor);
      for (let tries = 0; !reached && tries < 4; tries += 1)
        expect(await run.attempt(handle)).toBe('retried');
      if (!reached) await free();
      expect(await run.attempt(handle)).toBe('interrupted');
      expect(run.effects).toEqual(['charge', 'undo charge']);
      expect(await run.state()).toBe('cancelled');
      if (reached) await free();
    });
  }

  test(`${label}: a body that returned ends its run at the deadline, though its limiter never lets go`, async () => {
    const run = await open(1);
    run.lost.release = true;
    const handle = run.deploy(order, {
      limiter: limiter('carrier', { concurrency: 1 }),
      timeout: '10s',
    });
    await run.enqueue(handle);
    expect(await run.attempt(handle, 100)).toBe('completed');
    expect(run.effects).toEqual(['charge', 'ship', 'told completed shipped']);
    expect(await run.state()).toBe('done');
  });

  test(`${label}: a replay that returns before a step it had completed has finished nothing`, async () => {
    const run = await open(1);
    const handle = run.deploy(async (args, { step, die }) => {
      if (args.attempt > 1) return 'gave up';
      await step(args, 'charge');
      return die();
    });
    await run.enqueue(handle);
    expect(await run.attempt(handle)).toBe('killed');
    expect(await run.attempt(handle, 100)).toBe('retried');
    expect(run.effects).toEqual(['charge']);
    expect(await run.state()).toBe('ready');
  });

  test(`${label}: a release gives a step its compensate between two tries: a cancel then undoes it`, async () => {
    const run = await open(3);
    const before = run.deploy(({ step }, { down }) => step.run('charge', down), {
      compensates: false,
    });
    await run.enqueue(before);
    expect(await run.attempt(before)).toBe('retried');
    const after = run.deploy(async (args, { step }) => {
      await step(args, 'charge');
      await args.step.sleep('cooling-off', '3d');
    });
    expect(await run.attempt(after)).toBe('suspended');
    expect(await run.cancel()).toBe('ready');
    expect(await run.attempt(after)).toBe('interrupted');
    expect(run.effects).toEqual(['charge', 'undo charge']);
    expect(await run.state()).toBe('cancelled');
    await run.ended();
  });
}

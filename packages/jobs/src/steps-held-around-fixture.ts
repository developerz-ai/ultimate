// What is held around several steps, a limiter's place or a lock, while one of them has failed and the
// others still run. One set of scenarios on every store, beside `steps-left-behind-fixture.ts`. The
// promise under each: nobody else is let in beside a call still on the wire, nor kept out after it.

import { expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { JobAbortedError } from './errors';
import type { JobRunArgs } from './job';
import { limiter } from './limiter';
import { withLimiter } from './limiter-spend';
import { withLock } from './lock';
import type { EndingsHarness } from './saga-endings-fixture';
import {
  CarrierDown,
  gate,
  HOUR,
  inFlightRig,
  LEASE_MS,
  MINUTE,
} from './steps-in-flight-rig-fixture';

/** What a refused call answers, as its code. */
const codeOf = (call: Promise<unknown>): Promise<string> =>
  call.then(
    () => 'let in',
    (error: { readonly code?: string }) => error.code ?? 'no code',
  );

export function stepsHeldAround(label: string, harness: EndingsHarness): void {
  const { time } = harness;
  const { until, flow } = inFlightRig(harness);

  /**
   * The stranger asks until it is let in, with time moving: the release is sent as the step ends and
   * not waited for, and a slot freed under a question is asked for again after a pause.
   */
  const letIn = (run: Awaited<ReturnType<typeof flow>>, ask: () => Promise<unknown>) =>
    until(async () => (await run.settlesWithin(codeOf(ask()), 5_000, 5)) === 'let in');

  /** Who holds something for the steps inside it, and what a stranger is told while it is held. */
  const vendor = () => limiter('vendor', { concurrency: 1 });
  const HOLDERS = [
    {
      name: "the job's own limiter",
      around: (_args: JobRunArgs<object>, work: () => Promise<unknown>) => work(),
      declared: () => ({ limiter: vendor() }),
      stranger: () => withLimiter(vendor(), () => 'in'),
      busy: 'X_RATE_LIMITED',
    },
    {
      name: 'withLimiter around the steps',
      around: (_args: JobRunArgs<object>, work: () => Promise<unknown>) =>
        withLimiter(vendor(), work),
      declared: () => ({}),
      stranger: () => withLimiter(vendor(), () => 'in'),
      busy: 'X_RATE_LIMITED',
    },
    {
      name: 'withLock around the steps',
      around: (_args: JobRunArgs<object>, work: () => Promise<unknown>) =>
        withLock('ledger', work, { ttl: '30s' }),
      declared: () => ({}),
      stranger: () => withLock('ledger', () => 'in', { ttl: '30s', wait: 0 }),
      busy: 'X_LOCK_NOT_ACQUIRED',
    },
  ] as const;

  for (const { name, around, declared, stranger, busy } of HOLDERS) {
    test(`${label}: ${name} is not given back under a step the failed body left running`, async () => {
      const wire = gate();
      const run = await flow(
        (args) =>
          around(args, () =>
            Promise.all([
              args.step.run('call', () => wire.opened),
              args.step.run('bad', () => {
                throw new CarrierDown();
              }),
            ]),
          ),
        declared(),
      );
      const first = await run.attempt();
      await until(async () => (await run.step('bad')) === 'failed:1');
      await run.over(first);
      const during = await codeOf(stranger());
      wire.open();
      expect((await first.done).outcome).toBe('retried');
      expect(during).toBe(busy);
      await letIn(run, stranger);
    });

    test(`${label}: ${name} is given back at the bound, whatever the step does`, async () => {
      const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
      const run = await flow(
        (args) =>
          around(args, () =>
            Promise.all([
              args.step.run('call', () => new Promise(() => undefined)),
              args.step.run('bad', () => {
                throw new CarrierDown();
              }),
            ]),
          ),
        declared(),
      );
      const first = await run.attempt();
      await until(async () => (await run.step('bad')) === 'failed:1');
      await run.over(first);
      await run.pass(LEASE_MS, 1_000);
      await run.endsWithin(first, 5_000);
      warn.mockRestore();
      await letIn(run, stranger);
    });

    test(`${label}: ${name} is given back once the job is done, whatever the step does`, async () => {
      const run = await flow(async (args) => {
        await around(args, () =>
          Promise.all([
            args.step.run('call', () => new Promise(() => undefined)),
            args.step.run('bad', () => {
              throw new CarrierDown();
            }),
          ]),
        ).catch(() => 'the body goes on');
      }, declared());
      expect((await (await run.attempt()).done).outcome).toBe('completed');
      await letIn(run, stranger);
    });
  }

  // The body caught the failure and goes on, and so does the branch, after a wait of its own. Its first
  // step had ended when the other failed, so it went back at once, or was still running.
  for (const { name, around, stranger } of HOLDERS.slice(1)) {
    for (const running of [false, true]) {
      test(`${label}: ${name}, once given back, covers no further step of the branch beside the failed one, ${running ? 'still running then' : 'idle then'}`, async () => {
        const between = gate();
        const last = gate();
        const wire = gate();
        const fail = gate();
        const caught = gate();
        const run = await flow(async (args, effects) => {
          const { step } = args;
          const branch = async (): Promise<void> => {
            await step.run('reserve', () => {
              effects.push('reserve');
              return running ? wire.opened : undefined;
            });
            await between.opened;
            await step.run('charge', () => effects.push('charge'));
          };
          const bad = () =>
            step.run('bad', async () => {
              await fail.opened;
              throw new CarrierDown();
            });
          await around(args, () => Promise.all([branch(), bad()])).catch(caught.open);
          await step.run('last', () => last.opened);
        });
        const first = await run.attempt();
        const reserved = async () => (await run.step('reserve')) === 'completed:1';
        if (!running) await until(reserved);
        fail.open();
        await caught.opened;
        wire.open();
        await until(reserved);
        await letIn(run, stranger);
        between.open();
        await run.idle(first.watched);
        last.open();
        expect((await first.done).outcome).toBe('completed');
        expect([run.effects, await run.step('charge')]).toEqual([['reserve'], undefined]);
      });
    }
  }

  // The function answered, so it went back, and the branch that lost its race goes on in there. What it had
  // on the wire ends and is recorded. The steps behind the call are nobody's but the body's.
  for (const { name, around, stranger } of HOLDERS.slice(1)) {
    test(`${label}: ${name}, once it has answered, covers no further step of the branch that lost`, async () => {
      const wire = gate();
      const between = gate();
      const last = gate();
      const refused: string[] = [];
      const run = await flow(async (args, effects) => {
        const { step } = args;
        const loser = async (): Promise<void> => {
          await step.run('reserve', () => wire.opened);
          await between.opened;
          refused.push(
            await codeOf(step.run('charge', () => effects.push('charge'))),
            await codeOf(step.sleep('nap', '1h')),
            await codeOf(step.waitForEvent('answer', 'answered', { schema: t.object({}) })),
          );
        };
        await around(args, () => Promise.race([step.run('quote', () => 0), loser()])).then(() =>
          step.run('after', () => effects.push('after')),
        );
        await around(args, () => step.run('again', () => effects.push('again')));
        await step.run('last', () => last.opened);
      });
      const first = await run.attempt();
      await until(async () => (await run.step('again')) === 'completed:1');
      wire.open();
      await until(async () => (await run.step('reserve')) === 'completed:1');
      await letIn(run, stranger);
      between.open();
      await until(() => refused.length > 0);
      last.open();
      expect((await first.done).outcome).toBe('completed');
      // Nor does it park the run: a sleep of a branch nobody waits for would wake it for nothing.
      expect([refused, run.effects]).toEqual([Array(3).fill('X_ABORTED'), ['after', 'again']]);
      for (const step of ['charge', 'nap', 'answer']) expect(await run.step(step)).toBeUndefined();
    });
  }

  // The function still runs, and what it was called under went to somebody else: the slot of a call the
  // job gave up on, a lock whose lease was not renewed.
  for (const { name, around, stranger } of HOLDERS.slice(1)) {
    const lock = name.startsWith('withLock');
    const how = lock ? 'lost' : 'given up on with the step around it';
    test(`${label}: ${name}, ${how}, covers no further step of the call still running`, async () => {
      const inside = gate();
      const between = gate();
      const last = gate();
      const refused: string[] = [];
      const run = await flow(
        async (args, effects) => {
          const { step } = args;
          const call = () =>
            around(args, async () => {
              inside.open();
              await between.opened;
              refused.push(await codeOf(step.run('charge', () => effects.push('charge'))));
              await step.run('mail', () => effects.push('mail'));
            });
          // The caller hears what became of what it held, not of a step it knows nothing about.
          refused.push(await codeOf(lock ? call() : step.run('outer', call)));
          await last.opened;
        },
        { stepTimeout: '20s' },
      );
      const { leases } = run.driver;
      if (leases === undefined) return expect.unreachable('the rig lends every driver some');
      const first = await run.attempt();
      await inside.opened;
      const { renew } = leases;
      if (lock)
        leases.renew = async (lease) => {
          await leases.release(lease);
          return false;
        };
      await run.pass(20_100, 100);
      leases.renew = renew;
      await letIn(run, stranger);
      between.open();
      await until(() => refused.length > 1);
      last.open();
      expect((await first.done).outcome).toBe('completed');
      expect(run.effects).toEqual([]);
      expect(refused.sort()).toEqual(['X_ABORTED', lock ? 'X_LOCK_LOST' : 'X_JOB_TIMEOUT']);
    });
  }

  // Kept for a step that hangs, in a step that has its own end: past it the job waits for neither.
  for (const { name, around, stranger } of HOLDERS.slice(1)) {
    test(`${label}: ${name}, kept for a hung one, goes back with the step around them`, async () => {
      const failed = gate();
      const last = gate();
      const run = await flow(
        async (args) => {
          const { step } = args;
          const call = () =>
            around(args, () =>
              Promise.all([
                step.run('hung', () => new Promise(() => undefined)),
                step.run('bad', () => {
                  throw new CarrierDown();
                }),
              ]),
            ).catch(() => {
              failed.open();
              return new Promise(() => undefined);
            });
          // Halfway through its own time, so that the steps inside it have theirs left when it ends.
          await step.run('outer', () => time.sleep(10_000).then(call)).catch(() => 0);
          await last.opened;
        },
        { stepTimeout: '20s' },
      );
      const first = await run.attempt();
      await run.pass(10_100, 100);
      await failed.opened;
      expect(await codeOf(stranger())).not.toBe('let in');
      await run.pass(10_100, 100);
      // With no time gone by: at 30 s the hung step's own end would let it go.
      await until(async () => (await codeOf(stranger())) === 'let in');
      last.open();
      expect((await first.done).outcome).toBe('completed');
    });
  }

  // Copied as it is printed: with a bare `allSettled` the sleep was a result like any other, and the job
  // was done without it.
  test(`${label}: what a refused step says to write instead waits for each branch and keeps the sleep`, async () => {
    const { fix } = new JobAbortedError({ job: 'flow', step: 'charge', uncovered: true });
    const [advice] = fix.split('   //');
    type Branch = () => Promise<unknown>;
    const both: (branchA: Branch, branchB: Branch) => Promise<unknown> = new Function(
      'branchA',
      'branchB',
      `return (async () => { ${advice} })()`,
    ) as never;
    const run = await flow(async ({ step }, effects) => {
      const branch = async (): Promise<string> => {
        await step.run('reserve', () => time.flush(5));
        return step.run('charge', () => {
          effects.push('charge');
          return 'charged';
        });
      };
      const nap = () => step.sleep('settle', '1h');
      effects.push(String(await withLock('ledger', () => both(nap, branch), { ttl: '30s' })));
    });
    expect((await (await run.attempt()).done).outcome).toBe('suspended');
    expect(run.effects).toEqual(['charge']);
    await run.elapse(HOUR + MINUTE);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['charge', ',charged']);
  });

  // Held around the body, not in it: the run is over, and what it did not await still runs, as without one.
  test(`${label}: a step the body of a job with a limiter left behind still begins`, async () => {
    const between = gate();
    const run = await flow(
      async ({ step }, effects) => {
        void between.opened
          .then(() => step.run('late', () => effects.push('late')))
          .catch(() => 'nobody is left to record it');
        await step.run('first', () => 0);
      },
      { limiter: vendor() },
    );
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    between.open();
    await until(() => run.effects.length > 0);
    expect(run.effects).toEqual(['late']);
  });

  test(`${label}: a step that wants the lock a sleep was under gets it, and runs once`, async () => {
    const run = await flow(async ({ step }, effects) => {
      await Promise.all([
        withLock('ledger', () => step.sleep('settle', '1h'), { ttl: '30s' }),
        step.run('book', () =>
          withLock('ledger', () => effects.push('book'), { ttl: '30s', wait: '5s' }),
        ),
      ]);
    });
    expect((await run.endsWithin(await run.attempt(), 20_000)).outcome).toBe('suspended');
    await run.elapse(HOUR + MINUTE);
    expect((await run.endsWithin(await run.attempt(), 20_000)).outcome).toBe('completed');
    expect(run.effects).toEqual(['book']);
  });

  // Held for the steps inside it alone: the body caught the refusal, and its other work is long.
  test(`${label}: a limiter around one step does not stay taken for a step outside it`, async () => {
    const taken = gate();
    const exporting = gate();
    const outside = gate();
    const refused = gate();
    const run = await flow(async ({ step }) => {
      const priced = async (): Promise<void> => {
        await withLimiter(vendor(), () =>
          step.run('quote', async () => {
            taken.open();
            await exporting.opened;
            throw new CarrierDown();
          }),
        ).catch(() => refused.open());
      };
      const exported = async (): Promise<void> => {
        await taken.opened;
        await step.run('export', async () => {
          exporting.open();
          await outside.opened;
        });
      };
      await Promise.all([priced(), exported()]);
    });
    const { done } = await run.attempt();
    await refused.opened;
    await letIn(run, () => withLimiter(vendor(), () => 'in'));
    outside.open();
    expect((await done).outcome).toBe('completed');
  });
}

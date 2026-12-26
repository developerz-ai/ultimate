// How an attempt ends while a step of it is still running and something else goes wrong: the body
// has failed, the worker is told to stop, the claim is lost. One set of scenarios on every store,
// beside `steps-in-flight-fixture.ts`. The promise under each: a verdict is never lost, and nothing
// with an effect begins for a run that is over.

import { expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { JobRunArgs } from './job';
import type { EndingsHarness } from './saga-endings-fixture';
import type { EventLookup } from './steps';
import {
  CarrierDown,
  gate,
  HAND_BACK_MS,
  HOUR,
  inFlightRig,
  LEASE_MS,
  MINUTE,
} from './steps-in-flight-rig-fixture';

const ONCE = { attempts: 1, backoff: 'fixed', delay: 1_000, jitter: 'none' } as const;
const THRICE = { ...ONCE, attempts: 3 } as const;

/** `operator: false`: a store with no operator surface, which keeps no progress either. */
export function stepsLeftBehind(
  label: string,
  harness: EndingsHarness,
  { operator = true }: { readonly operator?: boolean } = {},
): void {
  const { time } = harness;
  const { until, flow } = inFlightRig(harness);

  /** A body that has failed beside a step that never ends, and the deploy that cuts the wait. */
  const cutAfterFailure = async (retry: typeof ONCE | typeof THRICE) => {
    const settled: unknown[] = [];
    let logins = 0;
    const run = await flow(
      ({ step }) =>
        Promise.all([
          step.run('login', () => {
            logins += 1;
            throw new CarrierDown();
          }),
          step.run('report', () => new Promise(() => undefined)),
        ]),
      {
        retry,
        timeout: 10 * MINUTE,
        onSettled: async ({ outcome }) => {
          settled.push(outcome);
        },
      },
    );
    const first = await run.attempt();
    await until(async () => (await run.step('login')) === 'failed:1');
    await run.over(first);
    expect(first.watched.ended).toBeUndefined();
    run.drain();
    // At half of what the drain leaves it, and then as long as the store takes: a commit is slower than
    // the reads that time is paced by.
    await run.pass(HAND_BACK_MS / 2 + 100, 50);
    await until(() => first.watched.ended !== undefined);
    await run.handBack();
    const { state, attempt, lastError } = await run.row();
    return { logins, settled, state, attempt, lastError, outcome: (await first.done).outcome };
  };

  test(`${label}: a final failure is the verdict, also when a deploy cuts the wait for a sibling`, async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { lastError, ...row } = await cutAfterFailure(ONCE);
    const said = warn.mock.calls.filter(([line]) => line === 'jobs.step.abandoned');
    warn.mockRestore();
    expect(row).toEqual({
      logins: 1,
      settled: ['dead-lettered'],
      state: 'dead',
      attempt: 1,
      outcome: 'dead-lettered',
    });
    expect(lastError).toContain('carrier down');
    expect(said).toMatchObject([['jobs.step.abandoned', { steps: ['report'], cutBy: 'drain' }]]);
  });

  test(`${label}: a failure that will be retried is counted there too`, async () => {
    const { lastError, state, attempt, outcome } = await cutAfterFailure(THRICE);
    expect([outcome, state, attempt]).toEqual(['retried', 'ready', 1]);
    expect(lastError).toContain('carrier down');
  });

  test(`${label}: a step that ends once the deploy told it to is recorded with that failure`, async () => {
    const run = await flow(async ({ step, attempt }, effects) => {
      await Promise.all([
        step.run('charge', async (signal) => {
          effects.push('charge');
          await new Promise((heard) => signal.addEventListener('abort', heard));
          await time.sleep(HAND_BACK_MS / 10);
        }),
        step.run('ship', () => {
          if (attempt === 1) throw new CarrierDown();
        }),
      ]);
    });
    const first = await run.attempt();
    await until(async () => (await run.step('ship')) === 'failed:1');
    await run.over(first);
    run.drain();
    await run.pass(HAND_BACK_MS / 2 - 100, 50);
    await until(() => first.watched.ended !== undefined);
    expect([(await first.done).outcome, (await run.row()).attempt]).toEqual(['retried', 1]);
    await run.elapse(MINUTE);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['charge']);
  });

  for (const retry of [ONCE, THRICE]) {
    test(`${label}: a body that failed starts nothing more, with ${retry.attempts} attempt(s)`, async () => {
      const reserve = gate();
      const run = await flow(
        async ({ step }, effects) => {
          const branch = async (): Promise<void> => {
            await step.run('reserve', async () => {
              effects.push('reserve');
              await reserve.opened;
            });
            await step.run('charge', () => effects.push('charge'));
          };
          await Promise.all([
            step.run('validate', () => {
              throw new CarrierDown();
            }),
            branch(),
          ]);
        },
        { retry },
      );
      const first = await run.attempt();
      await until(async () => (await run.step('validate')) === 'failed:1');
      await run.over(first);
      expect((await run.row()).state).toBe('running');
      reserve.open();
      await first.done;
      await time.flush(30);
      expect(run.effects).toEqual(['reserve']);
      expect([await run.step('reserve'), await run.step('charge')]).toEqual([
        'completed:1',
        undefined,
      ]);
    });
  }

  // The attempt has work of its own between the body's end and the wait: the last progress value. A
  // store that keeps none has no such moment, so there the case is not registered: a skipped test is
  // one that something missing kept from running, and `x.verify.json` counts those.
  if (operator) {
    test(`${label}: nor in the moment before the attempt has begun to wait`, async () => {
      const reserve = gate();
      const refused = gate();
      const run = await flow(async ({ step, progress }, effects) => {
        const branch = async (): Promise<void> => {
          await step.run('reserve', () => reserve.opened);
          await step.run('charge', () => effects.push('charge')).finally(refused.open);
        };
        progress(1, 2);
        progress(2, 2);
        await Promise.all([
          branch(),
          step.run('validate', () => {
            throw new CarrierDown();
          }),
        ]);
      });
      const surface = run.driver.introspect ?? expect.unreachable('this one has a surface');
      const record = surface.recordProgress;
      let reports = 0;
      surface.recordProgress = async (...value) => {
        reports += 1;
        // The first goes out as it is reported, the second once the body is over.
        if (reports === 2) {
          reserve.open();
          await refused.opened;
        }
        return record.apply(surface, value);
      };
      const { done } = await run.attempt();
      await done;
      expect([reports, run.effects]).toEqual([2, []]);
    });
  }

  test(`${label}: a failed job waits one lease for its sibling, not the rest of its timeout`, async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const run = await flow(
      ({ step }) =>
        Promise.all([
          step.run(
            'pump',
            (signal) =>
              new Promise((resolve) => signal.addEventListener('abort', () => resolve(null))),
          ),
          step.run('fetch', () => {
            throw new CarrierDown();
          }),
        ]),
      { retry: ONCE, timeout: 6 * HOUR },
    );
    const first = await run.attempt();
    await until(async () => (await run.step('fetch')) === 'failed:1');
    await run.over(first);
    await run.pass(LEASE_MS - 1_000, 1_000);
    const before = first.watched.ended?.outcome;
    await run.endsWithin(first, 5_000);
    const said = warn.mock.calls.filter(([line]) => line === 'jobs.step.abandoned');
    warn.mockRestore();
    expect([before, (await run.row()).state]).toEqual([undefined, 'dead']);
    // Not `timeout`: a longer one changes nothing here.
    expect(said).toMatchObject([
      [
        'jobs.step.abandoned',
        { cutBy: 'failure', fix: expect.stringContaining('visibilityTimeoutMs') },
      ],
    ]);
  });

  test(`${label}: no step starts once the deploy told the run to stop, and it runs once`, async () => {
    const between = gate();
    const run = await flow(async ({ step }, effects) => {
      await step.run('first', () => effects.push('first'));
      // Work of the body's own that never reads its signal.
      if (effects.length === 1) await between.opened;
      await step.run('charge', () => effects.push('charge'));
    });
    const first = await run.attempt();
    await until(async () => (await run.step('first')) === 'completed:1');
    run.drain();
    between.open();
    expect((await first.done).outcome).toBe('interrupted');
    expect((await run.row()).attempt).toBe(0);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['first', 'charge']);
  });

  // A park has no effect to lose, and saves the next worker the work between two steps.
  test(`${label}: a run told to stop may still park`, async () => {
    const between = gate();
    const run = await flow(async ({ step }) => {
      await between.opened;
      await step.sleep('pause', '1h');
    });
    const first = await run.attempt();
    run.drain();
    between.open();
    expect((await first.done).outcome).toBe('suspended');
    expect(await run.step('pause')).toBe('sleeping:1');
  });

  for (const how of ['taken over by another worker', 'cancelled'] as const) {
    test(`${label}: a run ${how} starts no further step, though its body catches the refusal`, async () => {
      const seen: unknown[] = [];
      const run = await flow(async ({ step }, effects) => {
        for (const item of [1, 2, 3, 4]) {
          await step
            .run(`item ${item}`, async () => {
              if (item === 1) {
                if (how === 'cancelled') await run.cancel();
                else {
                  await run.elapse(LEASE_MS + 1_000);
                  expect(await run.claim('w2')).toHaveLength(1);
                }
              }
              effects.push(`charge ${item}`);
            })
            .catch((error: { readonly code?: string }) => seen.push(error.code));
        }
      });
      await (await run.attempt()).done;
      expect(run.effects).toEqual(['charge 1']);
      expect(seen).toEqual(['X_JOB_LEASE_LOST', 'X_ABORTED', 'X_ABORTED', 'X_ABORTED']);
    });
  }

  /** A step that fails while the run is parked beside it, `attempts: 1`. */
  const failsBeside = async (
    park: (args: JobRunArgs<object>) => Promise<unknown>,
    handled = false,
  ) => {
    const charge = gate();
    const run = await flow(
      async (args, effects) => {
        const charged = args.step.run('charge', async () => {
          effects.push('charge');
          await charge.opened;
          throw new CarrierDown();
        });
        await Promise.all([handled ? charged.catch(() => 'later') : charged, park(args)]);
      },
      { retry: ONCE },
    );
    const first = await run.attempt();
    await until(async () => (await run.step('park')) !== undefined);
    await run.over(first);
    charge.open();
    return { run, execution: await first.done };
  };
  const sleeps = ({ step }: JobRunArgs<object>) => step.sleep('park', '30d');
  const waits = ({ step }: JobRunArgs<object>) =>
    step.waitForEvent('park', 'approved', { schema: t.object({}), timeout: '1h' });

  for (const [what, park] of [
    ['a sleep of 30 days', sleeps],
    ['a wait', waits],
  ] as const) {
    test(`${label}: a step that fails beside ${what} runs again at the wake, and the row says why`, async () => {
      const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
      const { run, execution } = await failsBeside(park);
      const said = warn.mock.calls.filter(([event]) => event === 'jobs.step.failed-unheard');
      warn.mockRestore();
      expect(said.map(([, fields]) => fields)).toEqual([
        expect.objectContaining({
          step: 'charge',
          fix: expect.stringContaining("step.run('charge'"),
        }),
      ]);
      expect([execution.outcome, execution.error?.includes('carrier down')]).toEqual([
        'suspended',
        true,
      ]);
      const row = await run.row();
      expect([row.state, row.lastError?.includes('carrier down')]).toEqual(['suspended', true]);
      expect([await run.step('charge'), run.effects]).toEqual(['failed:1', ['charge']]);
      await run.elapse(30 * 24 * HOUR);
      // The one attempt it has is still there: the park counted nothing.
      await (await run.attempt()).done;
      expect(run.effects).toEqual(['charge', 'charge']);
    });
  }

  // The sleep's own wake is 30 days on, and nothing failed: the deploy cut the branch, not its vendor.
  for (const [what, stops] of [
    ['a step that stops when told', true],
    ['the step after one that ended in time', false],
  ] as const) {
    test(`${label}: ${what} by a deploy, beside a sleep of 30 days, runs on the next worker`, async () => {
      const charge = gate();
      const run = await flow(async (args, effects) => {
        const branch = async (): Promise<void> => {
          await args.step.run('charge', (signal) => {
            effects.push('charge');
            if (!stops || effects.length > 1) return charge.opened;
            return new Promise<void>((_, stop) => {
              signal.addEventListener('abort', () => stop(signal.reason), { once: true });
            });
          });
          await args.step.run('receipt', () => effects.push('receipt'));
        };
        await Promise.all([branch(), sleeps(args)]);
      });
      const first = await run.attempt();
      await until(async () => (await run.step('park')) !== undefined);
      await run.over(first);
      run.drain();
      charge.open();
      await first.done;
      await run.elapse(MINUTE);
      const second = await (await run.attempt()).done;
      expect(second.outcome).toBe('suspended');
      expect(run.effects).toEqual(stops ? ['charge', 'charge', 'receipt'] : ['charge', 'receipt']);
      const left = (second.resumeAt ?? 0) - (await harness.now(run.driver));
      expect(Math.abs(left - 30 * 24 * HOUR)).toBeLessThan(2 * MINUTE);
    });
  }

  test(`${label}: a failure the body caught beside a sleep leaves the sleep standing`, async () => {
    const { run, execution } = await failsBeside(sleeps, true);
    expect(execution.outcome).toBe('suspended');
    expect([(await run.row()).state, await run.step('charge')]).toEqual(['suspended', 'failed:1']);
  });

  // A park waits for the steps beside it and never for the one it is in, or it would wait for itself.
  test(`${label}: a sleep inside a step does not wait for that step`, async () => {
    const run = await flow(({ step }) =>
      Promise.all([
        step.run('outer', () => step.sleep('inner', '1h')),
        step.run('other', () => step.sleep('second', '2h')),
      ]),
    );
    const first = await run.attempt();
    // With no time moved: held for the step around it, it would sit out the whole bound.
    await until(() => first.watched.ended !== undefined);
    expect((await first.done).outcome).toBe('suspended');
  });

  // Asked once more after the wait: what it says then is a help, and no reason to lose the park.
  for (const [what, answer] of [
    ['does not answer', () => new Promise<undefined>(() => undefined)],
    ['fails', () => Promise.reject(new CarrierDown())],
  ] as const) {
    test(`${label}: a bus that ${what} holds the attempt no longer than its bound`, async () => {
      const charge = gate();
      let finds = 0;
      const busNow = await harness.now(await harness.driver());
      const bus: EventLookup = {
        now: () => Promise.resolve(busNow),
        wakes: true,
        find: () => {
          finds += 1;
          return finds <= 2 ? Promise.resolve(undefined) : answer();
        },
      };
      const run = await flow(
        ({ step }) =>
          Promise.all([
            step.run('charge', () => charge.opened),
            step.waitForEvent('approval', 'approved', { schema: t.object({}), timeout: '1h' }),
          ]),
        { timeout: MINUTE },
        bus,
      );
      const first = await run.attempt();
      await until(async () => (await run.step('approval')) !== undefined);
      await run.over(first);
      charge.open();
      await until(() => finds > 2);
      await run.pass(MINUTE, 1_000);
      await run.endsWithin(first, 5_000);
      expect((await first.done).outcome).toBe('suspended');
    });
  }

  test(`${label}: a once step cut before its function is called runs on the next attempt`, async () => {
    const wire = gate();
    const run = await flow(
      ({ step }, effects) =>
        step.run('charge', () => effects.push('charge'), {
          once: true,
        }),
      { timeout: MINUTE },
    );
    const { steps } = run.driver;
    const { put } = steps;
    let sent = 0;
    steps.put = async (record, fence) => {
      await put.call(steps, record, fence);
      sent += 1;
      if (sent === 1) await wire.opened;
    };
    const first = await run.attempt();
    await until(async () => (await run.step('charge'))?.startsWith('started') === true);
    await run.pass(MINUTE, 1_000);
    await time.flush(30);
    wire.open();
    expect((await first.done).outcome).toBe('retried');
    expect([await run.step('charge'), run.effects]).toEqual(['cleared:0', []]);
    await run.elapse(MINUTE);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['charge']);
  });
}

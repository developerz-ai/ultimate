// What becomes of a step still running when the body beside it is over: one set of scenarios, run on
// every store by `steps-in-flight.test.ts`, `.job.test.ts`, `.live.test.ts` and `-pg.live.test.ts`.
// The promise under each: an effect that happened is on the record before another attempt can own
// the run, and no effect begins that could not be recorded.

import { expect, spyOn, test } from 'bun:test';
import { ctxOf, frozenClock, logger } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { memoryEventBus } from './events';
import type { JobRunArgs } from './job';
import type { EndingsHarness } from './saga-endings-fixture';
import type { EventLookup } from './steps';
import {
  CarrierDown,
  gate,
  HOUR,
  inFlightRig,
  LEASE_MS,
  MINUTE,
} from './steps-in-flight-rig-fixture';
import { jobWorker } from './worker';

/** The event one scenario waits for and sends. */
const APPROVED = 'approved';

export function stepsInFlight(label: string, harness: EndingsHarness): void {
  const { time } = harness;
  const { until, flow } = inFlightRig(harness);

  /** One attempt whose `charge` ends only after the body beside it is over, then the next one. */
  const beside = async (
    once: boolean,
    sibling: (args: JobRunArgs<object>, charging: Promise<void>) => Promise<unknown>,
  ) => {
    const vendor = gate();
    const charging = gate();
    const run = await flow(async (args, effects) => {
      await Promise.all([
        args.step.run(
          'charge',
          async () => {
            effects.push('charge');
            charging.open();
            await vendor.opened;
          },
          { once },
        ),
        sibling(args, charging.opened),
      ]);
    });
    const first = await run.attempt();
    // The other one has its outcome on the record, and the charge is still on the wire.
    await until(async () => (await run.step('other')) !== undefined);
    await run.over(first);
    expect(first.watched.ended).toBeUndefined();
    vendor.open();
    const { outcome } = await first.done;
    await run.elapse(2 * HOUR);
    const second = await run.attempt();
    return { ...run, outcomes: [outcome, (await second.done).outcome] };
  };

  for (const once of [false, true]) {
    const kind = once ? 'a once step' : 'a step';

    test(`${label}: ${kind} still running when one beside it sleeps runs once`, async () => {
      const run = await beside(once, ({ step }) => step.sleep('other', '1h'));
      expect([run.outcomes, run.effects]).toEqual([['suspended', 'completed'], ['charge']]);
      expect(await run.step('charge')).toBe('completed:1');
    });

    test(`${label}: ${kind} still running when one beside it fails runs once`, async () => {
      const run = await beside(once, ({ step, attempt }, charging) =>
        step.run('other', async () => {
          // Failed any sooner, a `once` charge whose record is on the wire is not called at all.
          await charging;
          if (attempt === 1) throw new CarrierDown();
        }),
      );
      expect([run.outcomes, run.effects]).toEqual([['retried', 'completed'], ['charge']]);
    });
  }

  test(`${label}: a branch goes on to its next step beside one that sleeps, and each runs once`, async () => {
    const vendor = gate();
    const run = await flow(async ({ step }, effects) => {
      const branch = async (): Promise<void> => {
        await step.run('charge', async () => {
          effects.push('charge');
          await vendor.opened;
        });
        await step.run('receipt', async () => {
          effects.push('receipt');
          await time.flush(10);
        });
        await step.sleep('settle', '10m');
      };
      await Promise.all([branch(), step.sleep('pause', '1h')]);
    });
    const first = await run.attempt();
    await until(async () => (await run.step('pause')) !== undefined);
    await run.over(first);
    vendor.open();
    const parked = await first.done;
    expect(parked.outcome).toBe('suspended');
    // The earliest of the two sleeps, so the shorter branch does not wait out the longer one.
    const left = (parked.resumeAt ?? Number.NaN) - (await harness.now(run.driver));
    expect(Math.abs(left - 10 * MINUTE)).toBeLessThan(5_000);
    await run.elapse(9 * MINUTE);
    expect(await run.claim()).toEqual([]);
    await run.elapse(MINUTE);
    expect((await (await run.attempt()).done).outcome).toBe('suspended');
    await run.elapse(HOUR);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['charge', 'receipt']);
  });

  test(`${label}: a step that fails beside a sleep runs again when that is over, and the sleep keeps its wake`, async () => {
    const vendor = gate();
    const run = await flow(async ({ step, attempt }, effects) => {
      await Promise.all([
        step.run('charge', async () => {
          effects.push(`charge ${attempt}`);
          await vendor.opened;
          if (effects.length === 1) throw new CarrierDown();
        }),
        step.sleep('pause', '1h'),
      ]);
    });
    const first = await run.attempt();
    await until(async () => (await run.step('pause')) !== undefined);
    await run.over(first);
    vendor.open();
    const execution = await first.done;
    expect([execution.outcome, await run.step('charge')]).toEqual(['suspended', 'failed:1']);
    const left = (execution.resumeAt ?? 0) - (await harness.now(run.driver));
    expect(Math.abs(left - HOUR)).toBeLessThan(5_000);
    await run.elapse(HOUR + MINUTE);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['charge 1', 'charge 1']);
    expect(await run.step('charge')).toBe('completed:2');
  });

  // Without its record the wait begins again at the wake, and what was published before is no longer its.
  test(`${label}: a wait still asking its bus when one beside it sleeps keeps its place`, async () => {
    const asked = gate();
    const answer = gate();
    const busClock = frozenClock(await harness.now(await harness.driver()));
    const bus = memoryEventBus({ clock: busClock });
    const slow: EventLookup = {
      now: () => bus.now(),
      find: async (...args) => {
        asked.open();
        await answer.opened;
        return bus.find(...args);
      },
    };
    const run = await flow(
      async ({ step }, effects) => {
        const [approval] = await Promise.all([
          step.waitForEvent('approval', APPROVED, { schema: t.object({ by: t.string }) }),
          step.sleep('cooling-off', '1h'),
        ]);
        effects.push(approval?.by ?? 'timed out');
      },
      {},
      slow,
    );
    const first = await run.attempt();
    await asked.opened;
    await until(async () => (await run.step('cooling-off')) !== undefined);
    await run.over(first);
    answer.open();
    const parked = await first.done;
    expect(await run.step('approval')).toBe('waiting:1');
    // Asked again at the wait's own poll, not only when the sleep is over.
    expect((parked.resumeAt ?? 0) - (await harness.now(run.driver))).toBeLessThanOrEqual(MINUTE);
    busClock.advance(10 * MINUTE);
    await bus.publish(APPROVED, { by: 'ann' });
    busClock.advance(HOUR);
    await run.elapse(10 * MINUTE);
    expect((await (await run.attempt()).done).outcome).toBe('suspended');
    await run.elapse(HOUR);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['ann']);
  });

  /** `late`: the branch comes to its step once the row is back, or while that is on the wire. */
  const comesLate = async (late: boolean) => {
    const quote = gate();
    let refused: unknown;
    const branch = gate();
    const run = await flow(async ({ step }, effects) => {
      const priced = async (): Promise<void> => {
        await quote.opened;
        await step.run('charge', () => effects.push('charge'));
      };
      const late = priced().catch((error: unknown) => {
        refused = error;
        branch.open();
      });
      await Promise.all([late, step.sleep('pause', '1h')]);
    });
    const { nack } = run.driver;
    run.driver.nack = async (id, options) => {
      if (!late) {
        quote.open();
        await branch.opened;
      }
      run.driver.nack = nack;
      return nack.call(run.driver, id, options);
    };
    const first = await run.attempt();
    expect((await first.done).outcome).toBe('suspended');
    quote.open();
    await branch.opened;
    expect(refused).toMatchObject({ code: 'X_ABORTED' });
    expect(run.effects).toEqual([]);
    await run.elapse(HOUR);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['charge']);
  };

  test(`${label}: a branch that comes to a step after the row is handed back does not start it`, () =>
    comesLate(true));

  test(`${label}: nor while the hand-back is on the wire`, () => comesLate(false));

  test(`${label}: the lease is renewed for as long as a step is waited for`, async () => {
    const vendor = gate();
    const run = await flow(
      async ({ step }, effects) => {
        await Promise.all([
          step.run('charge', async () => {
            effects.push('charge');
            await vendor.opened;
          }),
          step.sleep('pause', '1h'),
        ]);
      },
      { timeout: 10 * MINUTE },
    );
    const worker = jobWorker({
      driver: run.driver,
      context: () => ctxOf({ role: 'worker', buildId: 'test' }),
      workerId: 'w',
      visibilityTimeoutMs: LEASE_MS,
      heartbeatIntervalMs: LEASE_MS / 3,
      drainOnShutdown: false,
    });
    let passed = false;
    const pass = worker.tick().finally(() => {
      passed = true;
    });
    await until(async () => (await run.step('pause')) !== undefined);
    let renewals = 0;
    const { heartbeat } = run.driver;
    run.driver.heartbeat = async (id, options) => {
      const held = await heartbeat.call(run.driver, id, options);
      renewals += 1;
      return held;
    };
    // Three leases long, and a second worker asks at every turn of it.
    for (let beat = 1; beat <= 9; beat += 1) {
      await run.elapse(LEASE_MS / 3);
      await time.advance(LEASE_MS / 3, LEASE_MS / 3);
      await until(() => renewals >= beat);
      expect(await run.claim()).toEqual([]);
    }
    vendor.open();
    await until(() => passed);
    expect((await pass).map((execution) => execution.outcome)).toEqual(['suspended']);
    expect([run.effects, await run.step('charge')]).toEqual([['charge'], 'completed:1']);
  });

  // A call of the body's own is nothing the run knows of: it parks, and the step behind that call comes
  // too late, at this wake and at every one after it. An app that asked a question there, and waited for
  // the answer beside it, waited in silence.
  for (const { what, ends, call, asked, named } of [
    { what: 'a wait', ends: 'suspended', call: 'its own', asked: 0, named: 1 },
    { what: 'a failure', ends: 'retried', call: 'its own', asked: 0, named: 0 },
    // The edit the warning asks for.
    { what: 'a wait', ends: 'suspended', call: 'a step', asked: 1, named: 0 },
  ] as const) {
    test(`${label}: a step behind ${call === 'a step' ? call : 'a call'} beside ${what} is started ${asked}x and named ${named}x`, async () => {
      const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
      const heard: unknown[] = [];
      let vendor = gate();
      const run = await flow(async ({ step }, effects) => {
        const { opened } = vendor;
        const ask = async () => {
          await (call === 'a step' ? step.run('look up', () => opened) : opened);
          await step.run('ask', () => {
            effects.push('asked');
          });
        };
        await Promise.all([
          what === 'a wait'
            ? step.waitForEvent('answer', APPROVED, { schema: t.object({}), timeout: '2h' })
            : step.run('bad', () => {
                throw new CarrierDown();
              }),
          ask()
            .then(
              () => heard.push('asked'),
              (error: unknown) => heard.push((error as { code?: unknown }).code),
            )
            // A name taken twice is a mistake of its own, and the edit would not mend it.
            .then(() => (what === 'a wait' ? step.run('answer', () => 0).catch(() => 0) : 0)),
        ]);
      });
      const outcomes: string[] = [];
      for (const attempt of [1, 2]) {
        const now = await run.attempt();
        await run.over(now);
        vendor.open();
        outcomes.push((await now.done).outcome);
        await until(() => heard.length === attempt);
        await time.flush(5);
        vendor = gate();
        await run.elapse(20 * MINUTE);
      }
      const said = warn.mock.calls.filter(([line]) => line === 'jobs.step.not-started');
      warn.mockRestore();
      expect(outcomes).toEqual([ends, ends]);
      expect(heard).toEqual(asked === 1 ? ['asked', 'asked'] : ['X_ABORTED', 'X_ABORTED']);
      expect(run.effects).toHaveLength(asked);
      expect(said).toHaveLength(named);
      for (const [, fields] of said) expect(fields).toMatchObject({ job: 'flow', step: 'ask' });
    });
  }

  /** A step that ends on its signal alone, beside one that sleeps: only the bound ends the wait. */
  const outlives = async (timeout?: number) => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    let toldAtNack: boolean | undefined;
    let signal: AbortSignal | undefined;
    const run = await flow(
      async ({ step }) => {
        await Promise.all([
          step
            .run('charge', (heard) => {
              signal = heard;
              return new Promise((resolve) => heard.addEventListener('abort', () => resolve(null)));
            })
            .catch(() => step.run('receipt', () => null)),
          step.sleep('pause', '1h'),
        ]);
      },
      timeout === undefined ? {} : { timeout },
    );
    const { nack } = run.driver;
    run.driver.nack = (id, options) => {
      toldAtNack = signal?.aborted;
      return nack.call(run.driver, id, options);
    };
    const first = await run.attempt();
    await until(async () => (await run.step('pause')) !== undefined);
    await run.over(first);
    await run.pass((timeout ?? LEASE_MS) - 1_000, 1_000);
    const before = first.watched.ended?.outcome;
    // Past the bound, and what the store took before the wait began.
    await run.endsWithin(first, 5_000);
    const { outcome } = await first.done;
    await time.flush(20);
    // The step after it is no second finding: the bound is what stopped that branch.
    const said = warn.mock.calls.filter(([line]) => String(line).startsWith('jobs.step.'));
    warn.mockRestore();
    expect({ before, outcome, toldAtNack }).toEqual({
      before: undefined,
      outcome: 'suspended',
      toldAtNack: true,
    });
    // Its outcome is not known, so it is on no record: the next attempt runs it again.
    expect(await run.step('charge')).toBeUndefined();
    expect(said).toMatchObject([
      [
        'jobs.step.abandoned',
        { job: 'flow', steps: ['charge'], cutBy: timeout === undefined ? 'lease' : 'timeout' },
      ],
    ]);
  };

  test(`${label}: a step is waited for as long as the job's timeout has left`, () =>
    outlives(5 * MINUTE));

  test(`${label}: with no timeout it is waited for one lease`, () => outlives());
}

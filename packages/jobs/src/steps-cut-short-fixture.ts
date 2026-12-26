// What an attempt on its way out still asks of others, and what cuts that short: an event bus that does
// not answer, a stop that lands between two statements of a step's own. One set of scenarios on every
// store, beside `steps-left-behind-fixture.ts`.

import { expect, test } from 'bun:test';
import { t } from '@ultimat3/schema';
import type { EndingsHarness } from './saga-endings-fixture';
import type { EventLookup } from './steps-api';
import {
  CarrierDown,
  gate,
  HOUR,
  inFlightRig,
  LEASE_MS,
  MINUTE,
} from './steps-in-flight-rig-fixture';

export function stepsCutShort(label: string, harness: EndingsHarness): void {
  const { time } = harness;
  const { until, flow } = inFlightRig(harness);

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

  // The sleep is not what the step was waiting for. Once: a step that never ends in time would run again
  // at every bound for 30 days. A `once` step would not run at all, only fail before the sleep answers.
  for (const { what, once, hours, park } of [
    { what: 'a step cut at its bound', once: false, hours: [0, 720], park: 'sleep' },
    { what: 'a step cut at its bound', once: false, hours: [0, 720], park: 'wait' },
    { what: 'a once step cut there', once: true, hours: [720], park: 'sleep' },
  ] as const) {
    const how = once ? 'is left alone until' : 'runs again at once, and then after';
    test(`${label}: ${what} ${how} the ${park} of 30 days beside it`, async () => {
      const answer = { schema: t.object({}), timeout: '60d' } as const;
      const run = await flow(
        ({ step }, effects) =>
          Promise.all([
            step.run(
              'charge',
              (signal) => {
                effects.push('charge');
                return new Promise((stop) => signal.addEventListener('abort', () => stop(null)));
              },
              { once },
            ),
            park === 'sleep'
              ? step.sleep('park', '30d')
              : step.waitForEvent('park', 'never', answer),
          ]),
        { eventPoll: '30d' },
      );
      const due: number[] = [];
      for (const _ of hours) {
        const now = await run.attempt();
        await until(async () => (await run.step('park')) !== undefined);
        await run.over(now);
        await run.pass(LEASE_MS, 1_000);
        const { outcome, resumeAt = 0 } = await run.endsWithin(now, 5_000);
        expect(outcome).toBe('suspended');
        due.push(Math.max(0, Math.round((resumeAt - (await harness.now(run.driver))) / HOUR)));
        await run.elapse(MINUTE);
      }
      expect(due).toEqual([...hours]);
      expect(run.effects).toHaveLength(hours.length);
      expect((await run.row()).attempt).toBe(0);
    });
  }

  // Two questions, not one behind the other: the event that is there wakes the run, whatever became of
  // the other lookup. With no time moved, or the bound of the first one would do it.
  for (const [when, before] of [
    ['while the attempt waited for a step', 2],
    ['while the row was being parked', 3],
  ] as const) {
    test(`${label}: an event that came ${when} wakes the run though the lookup of another wait stalls`, async () => {
      const charge = gate();
      const finds = new Map<string, number>();
      const woken: string[] = [];
      const busNow = await harness.now(await harness.driver());
      const bus: EventLookup = {
        now: () => Promise.resolve(busNow),
        wakes: true,
        wake: async (event) => void woken.push(event),
        find: async (event) => {
          const asked = (finds.get(event) ?? 0) + 1;
          finds.set(event, asked);
          if (asked <= before) return undefined;
          if (event === 'approved') return new Promise(() => undefined);
          return { id: 'e', payload: {}, publishedAt: busNow + 1 };
        },
      };
      const wait = { schema: t.object({}), timeout: '1h' } as const;
      const run = await flow(
        ({ step }) =>
          Promise.all([
            step.waitForEvent('approval', 'approved', wait),
            step.waitForEvent('payment', 'paid', wait),
            step.run('charge', () => charge.opened),
          ]),
        {},
        bus,
      );
      const first = await run.attempt();
      await until(async () => (await run.step('payment')) !== undefined);
      await run.over(first);
      charge.open();
      await until(() => first.watched.ended !== undefined);
      const { outcome, resumeAt = Number.POSITIVE_INFINITY } = await first.done;
      expect(outcome).toBe('suspended');
      // Before the row is parked it is parked as due at once, and after that the bus makes it so.
      const due = resumeAt <= (await harness.now(run.driver));
      expect([due, woken]).toEqual(before === 2 ? [true, []] : [false, ['paid']]);
    });
  }

  // The stop comes after the record that the step began, a promise job or a few before its function: asked
  // one job too early, the step began under a signal that had aborted, and a card was charged.
  test(`${label}: no once step begins after the stop, whichever promise job that lands in`, async () => {
    const jobs = 20;
    const run = await flow(async ({ step }, effects) => {
      for (let item = 0; item < jobs; item += 1) {
        await step.run(
          `charge ${item}`,
          (signal) => {
            effects.push(`${item}${signal.aborted ? ' after the stop' : ''}`);
          },
          { once: true },
        );
      }
    });
    const { steps } = run.driver;
    const { put } = steps;
    let before: number | undefined;
    const stop = async (after: number): Promise<void> => {
      for (let job = 0; job < after; job += 1) await Promise.resolve();
      run.drain();
    };
    steps.put = async (record, fence) => {
      await put.call(steps, record, fence);
      if (record.status !== 'started' || before === undefined) return;
      void stop(before);
      before = undefined;
    };
    for (let job = 0; job < jobs; job += 1) {
      before = job;
      const { outcome } = await (await run.attempt()).done;
      expect(outcome).toBe('interrupted');
    }
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(Array.from({ length: jobs }, (_, item) => `${item}`));
  });
}

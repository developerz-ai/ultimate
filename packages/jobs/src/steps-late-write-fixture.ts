// What may still land after an attempt has answered its body, or handed its row back. One set of
// scenarios on every store, beside `steps-order-fixture.ts`. The rule under each: a record stands once
// the store takes it under the claim, and until that claim is gone a write without an answer may land.

import { expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { claimOf } from './driver';
import type { EndingsHarness } from './saga-endings-fixture';
import type { EventLookup } from './steps-api';
import { WAKING_EVENT_POLL_MS } from './steps-api';
import {
  CarrierDown,
  gate,
  HOUR,
  inFlightRig,
  LEASE_MS,
  MINUTE,
} from './steps-in-flight-rig-fixture';
import type { StepFence } from './steps-store';

const PAID = 'paid';
const never = (): Promise<never> => new Promise(() => undefined);

export function stepsLateWrites(label: string, harness: EndingsHarness): void {
  const { time } = harness;
  const { until, flow } = inFlightRig(harness);

  // The write failed, the lease lapsed, and the next worker has written the same step. A reading of the
  // store shows a record like this attempt's own, and the function behind it was then called twice.
  for (const { what, once, status } of [
    { what: 'a once step begins', once: true, status: 'started' },
    { what: 'a step ended', once: false, status: 'completed' },
  ] as const) {
    test(`${label}: that ${what} is not taken from the record of the worker that has the run now`, async () => {
      const failed = gate();
      const taken = gate();
      const run = await flow(async ({ step }, effects) => {
        await step.run('charge', () => effects.push('charge'), { once });
        await step.run('mail', () => effects.push('mail'));
      });
      const { steps } = run.driver;
      const { put } = steps;
      let writes = 0;
      steps.put = async (record, fence) => {
        if (record.name === 'charge' && record.status === status) writes += 1;
        if (writes !== 1) return put.call(steps, record, fence);
        writes += 1;
        failed.open();
        await taken.opened;
        throw new CarrierDown();
      };
      const first = await run.attempt();
      await failed.opened;
      await run.elapse(LEASE_MS + 1_000);
      const [next] = await run.claim('w2');
      if (next === undefined) return expect.unreachable('the lease had lapsed');
      const by: StepFence = { job: 'flow', jobId: run.id, ...claimOf(next) };
      const at = await harness.now(run.driver);
      const theirs = { runId: run.runId, name: 'charge', status, startedAt: at, attempts: 7 };
      await put.call(steps, status === 'completed' ? { ...theirs, completedAt: at } : theirs, by);
      const before = [...run.effects];
      taken.open();
      await run.endsWithin(first, 5_000);
      expect([before, run.effects]).toEqual([once ? [] : ['charge'], before]);
      expect(await run.step('charge')).toBe(`${status}:7`);
      expect(await run.step('mail')).toBeUndefined();
    });
  }

  // Stored, and the answer never comes: nobody has called the step, and the next replay would ask a
  // person about it. Settled before the row goes back, for after that nothing can be.
  for (const answers of ['never', 'late, and with a failure'] as const) {
    test(`${label}: that a once step began is taken back before the row is, the store answering ${answers}`, async () => {
      const late = gate();
      const cleared = gate();
      const run = await flow(({ step }, effects) =>
        Promise.all([
          step.run('charge', () => effects.push('charge'), { once: true }),
          step.sleep('pause', '1h'),
        ]),
      );
      const { steps } = run.driver;
      const { put } = steps;
      let writes = 0;
      steps.put = async (record, fence) => {
        await put.call(steps, record, fence);
        if (record.status === 'cleared') await cleared.opened;
        if (record.status !== 'started') return;
        writes += 1;
        if (writes > 1) return;
        if (answers === 'never') return never();
        await late.opened;
        throw new CarrierDown();
      };
      const first = await run.attempt();
      await until(async () => (await run.step('pause')) !== undefined && writes === 1);
      await run.over(first);
      await run.pass(LEASE_MS, 1_000);
      await run.pass(450, 50);
      late.open();
      await run.pass(300, 50);
      // Not begun once more behind the record that takes it back.
      expect(writes).toBe(1);
      cleared.open();
      const { outcome } = await run.endsWithin(first, 5_000);
      expect([outcome, await run.step('charge')]).toEqual(['suspended', 'cleared:1']);
      await run.elapse(HOUR + MINUTE);
      expect((await (await run.attempt()).done).outcome).toBe('completed');
      expect(run.effects).toEqual(['charge']);
    });
  }

  // On its way all that time, it comes to the store behind the record that took it back, and before the
  // hand-back. And says nothing of the claim: what ends beside it is recorded still.
  test(`${label}: that a once step began does not come back behind the record that took it back`, async () => {
    const other = gate();
    const cleared = gate();
    const replied = gate();
    let refused: unknown;
    let begin = (): Promise<void> => Promise.resolve();
    const run = await flow(({ step }, effects) =>
      Promise.all([
        step.run('charge', () => effects.push('charge'), { once: true }),
        step.run('other', () => other.opened.then(() => effects.push('other'))),
        step.sleep('pause', '1h'),
      ]),
    );
    const { steps } = run.driver;
    const { put } = steps;
    let held = false;
    steps.put = async (record, fence) => {
      if (record.status === 'started' && !held) {
        held = true;
        return new Promise((answer, refuse) => {
          begin = () =>
            put.call(steps, record, fence).then(answer, (error: unknown) => {
              refused = error;
              refuse(error);
            });
        });
      }
      await put.call(steps, record, fence);
      if (record.status !== 'cleared') return;
      cleared.open();
      await replied.opened;
    };
    const first = await run.attempt();
    await until(async () => (await run.step('pause')) !== undefined && held);
    await run.over(first);
    await run.pass(LEASE_MS, 1_000);
    await run.pass(600, 50);
    await cleared.opened;
    await begin();
    expect(refused).toMatchObject({ code: 'X_JOB_LEASE_LOST' });
    other.open();
    await until(async () => (await run.step('other')) !== undefined);
    replied.open();
    expect((await run.endsWithin(first, 5_000)).outcome).toBe('suspended');
    expect(await run.step('charge')).toStartWith('cleared:');
    await run.elapse(HOUR + MINUTE);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['other', 'charge']);
  });

  // Refused each time by a store that answers, and not there: nothing of it can land. The step that ran is
  // not run again for it, as a failed attempt would.
  test(`${label}: a race goes on without a record that is known to be missing`, async () => {
    const run = await flow(async ({ step }, effects) => {
      const slow = step.run('slow', () => {
        effects.push('charge');
        return 'slow';
      });
      const good = step.run('good', () => time.flush(2).then(() => 'good'));
      effects.push(await Promise.race([slow, good]));
    });
    const { steps } = run.driver;
    const { put } = steps;
    steps.put = (record, fence) =>
      record.name === 'slow' ? Promise.reject(new CarrierDown()) : put.call(steps, record, fence);
    expect((await run.endsWithin(await run.attempt(), 5_000)).outcome).toBe('completed');
    expect(run.effects).toEqual(['charge', 'good']);
  });

  // The claim takes a write until the row goes back, a drain or not.
  test(`${label}: a deploy does not decide a race over a record that is still on its way`, async () => {
    const landed = gate();
    const slow = gate();
    const run = await flow(async ({ step }, effects) => {
      const race = [
        step.run('slow', () => 'slow'),
        step.run('good', () => time.flush(2).then(() => 'good')),
      ];
      effects.push(await Promise.race(race));
      await step.sleep('one', '1h');
    });
    const { steps } = run.driver;
    const { put } = steps;
    steps.put = async (record, fence) => {
      if (record.name === 'slow') await slow.opened;
      await put.call(steps, record, fence);
      if (record.name === 'good') landed.open();
    };
    const first = await run.attempt();
    await landed.opened;
    await run.idle(first.watched);
    run.drain();
    await run.idle(first.watched);
    slow.open();
    expect((await first.done).outcome).toBe('suspended');
    await run.elapse(HOUR + MINUTE);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['slow', 'slow']);
  });

  // The wait is on the record, and is only asked for once more: its poll and its wake are the run's from
  // the moment it is stored. An event published before the hand-back found the row running.
  // Answered by that look once the sleep has parked the body, it makes the run due for the answer. Failed
  // by it, it has no more to do with when the run wakes.
  for (const [look, does, wakesIn] of [
    ['stalls', 'stalls still wakes the run', WAKING_EVENT_POLL_MS],
    ['answers', 'answers it beside a sleep wakes the run at once', 0],
    ['fails', 'fails it leaves the wake to the sleep, the body having caught that', 30 * 24 * HOUR],
  ] as const) {
    const stalls = look === 'stalls';
    test(`${label}: a wait whose second look ${does}`, async () => {
      const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
      const woken: string[] = [];
      let finds = 0;
      const parked = gate();
      const busNow = await harness.now(await harness.driver());
      const bus: EventLookup = {
        now: () => Promise.resolve(busNow),
        wakes: true,
        wake: async (event) => void woken.push(event),
        find: async () => {
          finds += 1;
          if (finds === 2 && stalls) return never();
          if (finds === 2) await parked.opened;
          if (finds === 2 && look === 'fails') throw new CarrierDown();
          return finds === 1 ? undefined : { id: 'e', payload: {}, publishedAt: busNow + 1 };
        },
      };
      const run = await flow(
        ({ step }) =>
          Promise.all([
            step
              .waitForEvent('payment', PAID, { schema: t.object({}), timeout: '60d' })
              .catch((error: unknown) => {
                if (!(error instanceof CarrierDown)) throw error;
              }),
            step.sleep('pause', '30d'),
          ]),
        {},
        bus,
      );
      const first = await run.attempt();
      await until(async () => (await run.step('pause')) !== undefined && finds === 2);
      await run.over(first);
      parked.open();
      const { outcome, resumeAt } = await run.endsWithin(first, LEASE_MS + 5_000);
      const said = warn.mock.calls.filter(([line]) => line === 'jobs.step.abandoned');
      warn.mockRestore();
      const left = (resumeAt ?? Number.NaN) - (await harness.now(run.driver));
      expect([outcome, woken, said]).toEqual(['suspended', stalls ? [PAID] : [], []]);
      expect(Math.abs(left - wakesIn)).toBeLessThan(5_000);
    });
  }
}

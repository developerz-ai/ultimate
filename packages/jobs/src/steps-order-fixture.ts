// A `Promise.race` over steps answers on every replay what it answered first (`steps-order.ts`). One set
// of scenarios on every store, beside `steps-in-flight-fixture.ts`. The promise under each: a body that
// took one way on its first attempt never takes the other on a later one.

import { expect, test } from 'bun:test';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import { t } from '@ultimat3/schema';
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
  onRecord,
} from './steps-in-flight-rig-fixture';
import { WAIT_TIMED_OUT } from './steps-suspension';

const DAY = 24 * HOUR;

export function stepsInOrder(label: string, harness: EndingsHarness): void {
  const { time } = harness;
  const { until, flow } = inFlightRig(harness);

  /** Attempts until the row is done, time passing between two of them; answers how each ended. */
  const drive = async (
    run: Awaited<ReturnType<typeof flow>>,
    { apart = HOUR, behind = [] as readonly number[] } = {},
  ): Promise<string[]> => {
    const outcomes: string[] = [];
    while (outcomes.at(-1) !== 'completed') {
      if (outcomes.length > 12) expect.unreachable('the run never ended');
      const { done } = await run.attempt(behind[outcomes.length] ?? 0);
      outcomes.push((await done).outcome);
      await run.elapse(apart);
    }
    return outcomes;
  };

  /** The body goes on for three attempts after its race, and says each time what the race answered. */
  const races = (race: (args: JobRunArgs<object>) => Promise<unknown>, events?: EventLookup) =>
    flow(
      async (args, effects) => {
        effects.push(String(await race(args)));
        await args.step.sleep('one', '1h');
        await args.step.sleep('two', '1h');
      },
      {},
      events,
    );
  const said = (run: Awaited<ReturnType<typeof flow>>): string[] => [...new Set(run.effects)];

  for (const listed of ['the wait first', 'the sleep first']) {
    test(`${label}: an order paid within three days is shipped, and never cancelled after, ${listed}`, async () => {
      let paid = false;
      const clock = await harness.now(await harness.driver());
      const bus: EventLookup = {
        now: () => Promise.resolve(clock),
        find: () =>
          Promise.resolve(paid ? { id: 'e1', payload: {}, publishedAt: clock + 1 } : undefined),
      };
      const run = await flow(
        async ({ step }, effects) => {
          const order = () =>
            step
              .waitForEvent('paid', 'order.paid', { schema: t.object({}), timeout: '30d' })
              .then(() => 'paid');
          const late = () => step.sleep('three days', '3d').then(() => 'late');
          const won = await Promise.race(
            listed === 'the wait first' ? [order(), late()] : [late(), order()],
          );
          if (won === 'paid') {
            await step.run('ship', () => effects.push('ship'));
            await step.sleep('ask for a review', '7d');
            await step.sleep('ask again', '7d');
          } else await step.run('cancel the order', () => effects.push('cancel the order'));
        },
        {},
        bus,
      );
      expect((await (await run.attempt()).done).outcome).toBe('suspended');
      paid = true;
      await run.elapse(HOUR);
      await drive(run, { apart: DAY * 8 });
      expect(run.effects).toEqual(['ship']);
    });
  }

  // Both are on the record. The stored event is parsed on every replay, and a schema may ask a server: the
  // event has its place from the moment the body asks for it, and holds it no longer than its verdict takes.
  for (const { what, verdict, afterMs, answer } of [
    { what: 'takes its time', verdict: () => time.flush(5), afterMs: 0, answer: 'paid' },
    {
      what: 'refuses it now',
      verdict: () => time.flush(5).then(() => Promise.reject(new CarrierDown())),
      afterMs: 0,
      answer: 'late',
    },
    {
      what: 'never answers',
      verdict: () => new Promise<void>(() => undefined),
      afterMs: LEASE_MS,
      answer: 'late',
    },
  ]) {
    test(`${label}: an event before a sleep, its schema ${what}: the race answers "${answer}"`, async () => {
      const schema: StandardSchemaV1<unknown, unknown> = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: (value) => verdict().then(() => ({ value })),
        },
      };
      const asks = gate();
      const run = await flow(async ({ step }, effects) => {
        await asks.opened;
        const paid = step.waitForEvent('paid', 'order.paid', { schema }).then(() => 'paid');
        effects.push(await Promise.race([paid, step.sleep('late', '3d').then(() => 'late')]));
      });
      const at = await harness.now(run.driver);
      await run.written([
        ['paid', at - 2],
        ['late', at - 1],
      ]);
      const first = await run.attempt();
      // The lease it may hold the others for begins as it is asked for, not with the attempt.
      await run.pass(LEASE_MS, 5_000);
      asks.open();
      if (afterMs > 0) {
        await run.idle(first.watched);
        await run.pass(afterMs - 1_000, 1_000);
        expect(run.effects).toEqual([]);
        await run.endsWithin(first, 5_000);
      }
      expect((await first.done).outcome).toBe('completed');
      expect(run.effects).toEqual([answer]);
    });
  }

  // A stored timeout has nothing to parse, and waits its turn like any answer: a sleep's before it too,
  // and an event's whose schema takes its time.
  const slow: StandardSchemaV1<unknown, unknown> = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) => time.flush(5).then(() => ({ value })),
    },
  };
  for (const [before, listed] of [
    ['quote', 'the wait'],
    ['quote', 'the quote'],
    ['sleep', 'the wait'],
    ['sleep', 'the sleep'],
    ['event', 'the wait'],
    ['event', 'the event'],
  ] as const) {
    test(`${label}: a wait that timed out after a ${before} does not beat it on a replay, ${listed} first`, async () => {
      const run = await flow(async ({ step }, effects) => {
        const answer = () =>
          step
            .waitForEvent('answer', 'answered', { schema: t.object({}), timeout: '1h' })
            .then(() => 'timed out');
        const others = {
          sleep: () => step.sleep('sleep', '1h'),
          quote: () => step.run('quote', onRecord),
          event: () => step.waitForEvent('event', 'other', { schema: slow }),
        };
        const other = () => others[before]().then(() => before);
        effects.push(
          await Promise.race(listed === 'the wait' ? [answer(), other()] : [other(), answer()]),
        );
      });
      const at = await harness.now(run.driver);
      await run.written([[before, at - 2]]);
      await run.driver.steps.put({
        runId: run.runId,
        name: 'answer',
        status: 'completed',
        output: WAIT_TIMED_OUT,
        event: 'answered',
        startedAt: at - 2,
        completedAt: at - 1,
        attempts: 1,
      });
      expect((await (await run.attempt()).done).outcome).toBe('completed');
      expect(run.effects).toEqual([before]);
    });
  }

  test(`${label}: a quote that came in time beats the sleep it raced, on every replay`, async () => {
    const run = await races(({ step }) =>
      Promise.race([
        step.sleep('give up', '10s').then(() => 'gave up'),
        step.run('quote', () => time.flush(3).then(() => 'quote')),
      ]),
    );
    await drive(run);
    expect(said(run)).toEqual(['quote']);
  });

  test(`${label}: so does a branch of several steps`, async () => {
    const run = await races(({ step }) => {
      const branch = async (): Promise<string> => {
        for (const page of ['a', 'b', 'c']) await step.run(page, () => time.flush(2));
        return 'pages';
      };
      return Promise.race([step.sleep('give up', '10s').then(() => 'gave up'), branch()]);
    });
    await drive(run);
    expect(said(run)).toEqual(['pages']);
  });

  // Both end in the one instant a frozen clock has, and the body does more with the faster answer.
  test(`${label}: two steps that end in one millisecond keep the order they ended in`, async () => {
    const run = await races(({ step }) =>
      Promise.race([
        step.run('slow', () => time.flush(8).then(() => 'slow')),
        step
          .run('fast', () => 'fast')
          .then((answer) => Promise.resolve(answer))
          .then((answer) => Promise.resolve(answer)),
      ]),
    );
    await drive(run);
    expect(said(run)).toEqual(['fast']);
  });

  test(`${label}: a record that is slow to land is not overtaken by the one after it`, async () => {
    const overtaken = gate();
    const run = await races(({ step }) =>
      Promise.race([step.run('first', () => 'first'), step.run('second', () => 'second')]),
    );
    const { steps } = run.driver;
    const { put } = steps;
    steps.put = async (record, fence) => {
      if (record.name === 'first') await overtaken.opened;
      await put.call(steps, record, fence);
      if (record.name === 'second') overtaken.open();
    };
    await drive(run);
    expect(said(run)).toEqual(['first']);
  });

  // The second attempt runs an hour behind: by its clock, what it completes ended before the first did.
  test(`${label}: a worker whose clock is behind does not put its steps before the others`, async () => {
    const run = await races(({ step }) =>
      Promise.race([
        step
          .run('retried', () => {
            if (run.effects.length === 0)
              return new Promise((_, down) => down(new TypeError('down')));
            return 'retried';
          })
          .catch((error: unknown) => {
            if (error instanceof TypeError) return new Promise(() => undefined);
            throw error;
          }),
        step.run('steady', () => time.flush(4).then(() => 'steady')),
      ]),
    );
    await drive(run, { apart: 3 * HOUR, behind: [0, 2 * HOUR] });
    expect(said(run)).toEqual(['steady']);
  });

  const either = ({ step }: JobRunArgs<object>) =>
    Promise.race([step.run('x', onRecord), step.run('y', onRecord)]);

  test(`${label}: the rows of a release before this one answer in the order they were completed`, async () => {
    const at = (await harness.now(await harness.driver())) - MINUTE;
    const run = await races(either);
    await run.written([
      ['x', at + 7],
      ['y', at],
    ]);
    await drive(run);
    expect(said(run)).toEqual(['y']);
  });

  test(`${label}: and those that share an instant answer the same way each time`, async () => {
    const at = (await harness.now(await harness.driver())) - MINUTE;
    const run = await races(either);
    await run.written([
      ['y', at],
      ['x', at],
    ]);
    await drive(run);
    expect(said(run)).toHaveLength(1);
  });

  // Work of the body's own keeps the race back: by then a later step has been answered.
  test(`${label}: a race that is reached late still answers in that order`, async () => {
    const at = (await harness.now(await harness.driver())) - MINUTE;
    const run = await races(async ({ step }) => {
      const reached = async (): Promise<string> => {
        await time.flush(6);
        return Promise.race([
          step.run('z', onRecord),
          step.run('x', onRecord),
          step.run('y', onRecord),
        ]);
      };
      const [won] = await Promise.all([reached(), step.run('beside', onRecord)]);
      return won;
    });
    await run.written([
      ['y', at],
      ['x', at + 1],
      ['beside', at + 2],
      ['z', at + 3],
    ]);
    await drive(run);
    expect(said(run)).toEqual(['y']);
  });

  // Two replays are answered a turn apart, and by then the sleep that lost has parked again.
  test(`${label}: nor when the answer is that of two steps`, async () => {
    const at = (await harness.now(await harness.driver())) - MINUTE;
    const run = await flow(async ({ step }, effects) => {
      const both = Promise.all([step.run('fare', onRecord), step.run('room', onRecord)]);
      effects.push(
        await Promise.race([
          step.sleep('give up', '30d').then(() => 'gave up'),
          both.then(() => 'both'),
        ]),
      );
    });
    await run.written([
      ['fare', at],
      ['room', at + 1],
    ]);
    const first = await run.attempt();
    await until(() => first.watched.ended !== undefined);
    expect([(await first.done).outcome, run.effects]).toEqual(['completed', ['both']]);
  });

  // The place a step took goes with its record: kept, the step after it is not answered for a lease.
  for (const { what, name, landsFirst, times, outcome } of [
    {
      what: 'refuses to end a sleep',
      name: 'nap',
      landsFirst: false,
      times: 9,
      outcome: 'retried',
    },
    { what: 'refuses that once', name: 'nap', landsFirst: false, times: 1, outcome: 'completed' },
    { what: 'refuses a record', name: 'page', landsFirst: false, times: 9, outcome: 'retried' },
    // Stored each time and never said: the next attempt finds it, and no step runs again.
    { what: 'loses each answer', name: 'page', landsFirst: true, times: 9, outcome: 'retried' },
    { what: 'loses one answer', name: 'page', landsFirst: true, times: 1, outcome: 'completed' },
  ] as const) {
    test(`${label}: a store that ${what} does not hold back the step beside it`, async () => {
      const at = (await harness.now(await harness.driver())) - MINUTE;
      const run = await flow(({ step }, effects) =>
        Promise.all([
          name === 'nap'
            ? step.sleep('nap', '1s')
            : step.run('page', () => effects.push('page') && 'page'),
          step.run('beside', () => time.flush(2)),
        ]),
      );
      const { steps } = run.driver;
      const { put } = steps;
      if (name === 'nap') {
        const parked = {
          name,
          status: 'sleeping',
          startedAt: at,
          wakeAt: at,
          attempts: 1,
        } as const;
        await put.call(steps, { ...parked, runId: run.runId });
      }
      let faults = 0;
      steps.put = async (record, fence) => {
        const ends = record.name === name && record.status === 'completed';
        const faulty = ends && faults < times;
        if (faulty) faults += 1;
        if (!faulty || landsFirst) await put.call(steps, record, fence);
        if (faulty) throw new CarrierDown();
      };
      // Well within the lease a kept place would cost.
      expect((await run.endsWithin(await run.attempt(), 5_000)).outcome).toBe(outcome);
      expect(run.effects).toHaveLength(name === 'nap' ? 0 : 1);
      if (outcome === 'completed') {
        expect(await run.step(name)).toStartWith('completed:');
        return;
      }
      steps.put = put;
      await run.elapse(MINUTE);
      expect((await (await run.attempt()).done).outcome).toBe('completed');
      // Once, where the store has it: nobody needed to be told for that.
      expect(run.effects).toHaveLength(name === 'nap' ? 0 : landsFirst ? 1 : 2);
    });
  }

  // The sleep that lost is parked from the start of the attempt, and one lease goes by before the next.
  test(`${label}: a charge beside a sleep is waited for, however long ago another one lost its race`, async () => {
    const at = (await harness.now(await harness.driver())) - MINUTE;
    const pages = gate();
    const vendor = gate();
    const run = await flow(async ({ step }, effects) => {
      await Promise.race([step.run('quote', onRecord), step.sleep('give up', '30d')]);
      await step.run('pages', () => pages.opened);
      await Promise.all([
        step.run('charge', async () => {
          effects.push('charge');
          await vendor.opened;
        }),
        step.sleep('cooling', '1h'),
      ]);
    });
    await run.written([['quote', at]]);
    const first = await run.attempt();
    await run.idle(first.watched);
    await run.pass(LEASE_MS + 1_000, 1_000);
    pages.open();
    await until(async () => (await run.step('cooling')) !== undefined);
    await run.over(first);
    expect(first.watched.ended).toBeUndefined();
    vendor.open();
    expect((await first.done).outcome).toBe('suspended');
    await run.elapse(HOUR + MINUTE);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['charge']);
  });

  test(`${label}: nor is a failure the body caught after that said to be unheard`, async () => {
    const at = (await harness.now(await harness.driver())) - MINUTE;
    const run = await flow(async ({ step }) => {
      await Promise.race([step.run('quote', onRecord), step.sleep('give up', '30d')]);
      const refused = step.run('charge', async () => {
        await time.flush(10);
        throw new CarrierDown();
      });
      await refused.catch(() => 'the body goes on');
      await step.sleep('cooling', '1h');
    });
    await run.written([['quote', at]]);
    const execution = await (await run.attempt()).done;
    expect([execution.outcome, execution.error]).toEqual(['suspended', undefined]);
    expect([await run.step('charge'), (await run.row()).lastError]).toEqual([
      'failed:1',
      undefined,
    ]);
  });

  test(`${label}: a run that has its answer does not wait out the sleep that lost`, async () => {
    const at = (await harness.now(await harness.driver())) - MINUTE;
    const run = await flow(async ({ step }, effects) => {
      effects.push(
        await Promise.race([
          step.sleep('give up', '30d').then(() => 'gave up'),
          step.run('quote', onRecord),
        ]),
      );
    });
    await run.written([['quote', at]]);
    const first = await run.attempt();
    await until(() => first.watched.ended !== undefined);
    expect([(await first.done).outcome, run.effects]).toEqual(['completed', ['quote']]);
  });
}

// A race whose winner is on the record is not lost to its loser on a later replay: whatever fails at
// once, a step or what is held around one, comes after the answers the run already has. One set of
// scenarios on every store, beside `steps-order-fixture.ts`.

import { expect, test } from 'bun:test';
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
  onRecord,
} from './steps-in-flight-rig-fixture';

export function stepsThatLose(label: string, harness: EndingsHarness): void {
  const { time } = harness;
  const { until, flow } = inFlightRig(harness);
  const vendor = () => limiter('vendor', { concurrency: 1 });
  type Run = Awaited<ReturnType<typeof flow>>;

  /** What the run has of the loser when the attempt begins, and who else is at work meanwhile. */
  const unfinished = (status: 'failed' | 'started') => (run: Run, at: number) =>
    run.driver.steps.put({ runId: run.runId, name: 'bad', status, startedAt: at, attempts: 1 });
  const busy =
    (hold: (work: () => Promise<void>) => Promise<unknown>) => async (): Promise<void> => {
      const taken = gate();
      void hold(async () => {
        taken.open();
        await new Promise(() => undefined);
      });
      await taken.opened;
    };
  const nothing = async (): Promise<void> => undefined;
  const never = (): Promise<never> => new Promise(() => undefined);

  const LOSERS = [
    {
      what: 'a once step that failed',
      lose: ({ step }: JobRunArgs<object>) => step.run('bad', never, { once: true }),
      before: unfinished('failed'),
    },
    {
      what: 'a once step that was cut',
      lose: ({ step }: JobRunArgs<object>) => step.run('bad', never, { once: true }),
      before: unfinished('started'),
    },
    {
      what: 'a step that fails again',
      lose: ({ step }: JobRunArgs<object>) =>
        step.run('bad', () => {
          throw new CarrierDown();
        }),
      before: nothing,
    },
    {
      what: 'a limiter with no place left',
      lose: ({ step }: JobRunArgs<object>) => withLimiter(vendor(), () => step.run('bad', never)),
      before: busy((work) => withLimiter(vendor(), work)),
    },
    {
      what: 'a lock somebody holds',
      lose: ({ step }: JobRunArgs<object>) =>
        withLock('ledger', () => step.run('bad', never), { ttl: '30s', wait: 0 }),
      before: busy((work) => withLock('ledger', work, { ttl: '30s' })),
    },
    {
      // No step, so it cannot wait: the answers have to be there before the network's.
      what: 'a call of its own that fails',
      lose: () =>
        time.flush(3).then(() => {
          throw new CarrierDown();
        }),
      before: nothing,
    },
  ] as const;

  for (const { what, lose, before } of LOSERS) {
    for (const [where, rows] of [
      ['a step beside the race', 1],
      ['300 steps beside it', 300],
    ] as const) {
      test(`${label}: ${what} does not beat the answer on the record, with ${where}`, async () => {
        const names = Array.from({ length: rows }, (_, row) => `beside ${row}`);
        const run = await flow(async (args, effects) => {
          const beside = names.map((name) => args.step.run(name, onRecord));
          const race = Promise.race([lose(args), args.step.run('good', onRecord)]);
          const [won] = await Promise.all([race, ...beside]);
          effects.push(String(won));
          await args.step.sleep('one', '1h');
        });
        const at = (await harness.now(run.driver)) - MINUTE;
        await run.written([
          ...names.map((name, row) => [name, at + row] as const),
          ['good', at + rows],
        ]);
        await before(run, at);
        const first = await run.attempt();
        await until(() => first.watched.ended !== undefined);
        expect([(await first.done).outcome, run.effects]).toEqual(['suspended', ['good']]);
      });
    }
  }

  // The step inside is on the record and never asked for again: whatever follows it waits a turn.
  test(`${label}: nor after a step that was run inside another`, async () => {
    const run = await flow(async ({ step }, effects) => {
      await step.run('outer', onRecord);
      const branch = async (): Promise<string> => {
        await step.run('good', onRecord);
        return step.run('better', onRecord).then((answer) => Promise.resolve(answer));
      };
      effects.push(await Promise.race([step.run('bad', never, { once: true }), branch()]));
      await step.sleep('one', '1h');
    });
    const at = (await harness.now(run.driver)) - MINUTE;
    await run.written([
      ['inner', at],
      ['outer', at + 1],
      ['good', at + 2],
      ['better', at + 3],
    ]);
    await unfinished('failed')(run, at);
    const execution = await (await run.attempt()).done;
    expect([execution.outcome, run.effects]).toEqual(['suspended', ['better']]);
  });

  // The next step is refused as it is asked for: the worker is going, and the row goes back anyway.
  test(`${label}: nor does a step refused because a deploy has begun`, async () => {
    const run = await flow(async ({ step }, effects) => {
      const race = Promise.race([step.run('bad', never), step.run('good', onRecord)]);
      const [won] = await Promise.all([race, step.run('beside', onRecord)]);
      effects.push(won);
    });
    const at = (await harness.now(run.driver)) - MINUTE;
    await run.written([
      ['beside', at],
      ['good', at + 1],
    ]);
    const first = await run.attempt();
    run.drain();
    await until(() => first.watched.ended !== undefined);
    expect(run.effects).toEqual(['good']);
  });

  // Its time had come before this attempt began: only the record of that is still on the wire.
  for (const { what, lose, before } of LOSERS.filter(({ what }) => /once|limiter/.test(what))) {
    test(`${label}: ${what} does not beat a sleep whose time has come, its record not written yet`, async () => {
      const run = await flow(async (args, effects) => {
        const { step } = args;
        const refused = lose(args);
        const late = step.sleep('give up', '1h').then(() => 'gave up');
        effects.push(await Promise.race([refused, late]));
        await step.sleep('one', '1h');
      });
      const at = (await harness.now(run.driver)) - HOUR;
      await before(run, at);
      const slept = {
        status: 'sleeping',
        startedAt: at,
        wakeAt: at + MINUTE,
        attempts: 1,
      } as const;
      const { steps } = run.driver;
      const { put } = steps;
      await put.call(steps, { ...slept, runId: run.runId, name: 'give up' });
      steps.put = async (record, fence) => {
        await time.flush(5);
        await put.call(steps, record, fence);
      };
      const execution = await (await run.attempt()).done;
      expect([execution.outcome, run.effects]).toEqual(['suspended', ['gave up']]);
    });
  }

  // Neither has an answer to wait for, so the first to end is the first to be heard.
  test(`${label}: nor a sleep that parked before it failed`, async () => {
    const run = await flow(async ({ step }) => {
      await step.run('before', onRecord);
      const late = step.sleep('give up', '1h').then(() => 'gave up');
      await Promise.race([late, step.run('bad', never, { once: true })]);
    });
    const at = await harness.now(run.driver);
    await run.written([
      ['a', at - 2],
      ['before', at - 1],
    ]);
    await unfinished('failed')(run, at);
    const slept = { status: 'sleeping', startedAt: at, wakeAt: at + HOUR, attempts: 1 } as const;
    await run.driver.steps.put({ ...slept, runId: run.runId, name: 'give up' });
    expect((await (await run.attempt()).done).outcome).toBe('suspended');
  });

  // Whoever ends the body waits for the records before it, and no longer than a record may take.
  for (const [what, end, outcome] of [
    ['a sleep', ({ step }: JobRunArgs<object>) => step.sleep('one', '1h'), 'suspended'],
    [
      'a sleep beside an answer it holds back',
      ({ step }: JobRunArgs<object>) =>
        Promise.all([
          step.run('receipt', () => time.flush(2)),
          time.flush(6).then(() => step.sleep('one', '1h')),
        ]),
      'suspended',
    ],
    [
      'a failure',
      ({ step }: JobRunArgs<object>) =>
        step.run('bad', () => {
          throw new CarrierDown();
        }),
      'retried',
    ],
  ] as const) {
    test(`${label}: a record the store never answers does not turn ${what} into a timeout`, async () => {
      const run = await flow(
        (args) => Promise.all([args.step.run('charge', () => 'charged'), end(args)]),
        { timeout: MINUTE },
      );
      const { steps } = run.driver;
      const { put } = steps;
      steps.put = (record, fence) =>
        record.name === 'charge' ? never() : put.call(steps, record, fence);
      const execution = await run.endsWithin(await run.attempt(), 2 * MINUTE);
      expect([execution.outcome, execution.error?.includes('X_JOB_TIMEOUT') ?? false]).toEqual([
        outcome,
        false,
      ]);
    });
  }

  // On the first attempt too: it ended, was recorded, and only waits for a slower record before it. The
  // next replay gives that answer whatever happens now, so however slow, the failure does not go first.
  for (const [what, slowMs, caught] of [
    ['', 0, false],
    [', for seconds', 5_000, false],
    [', for seconds, and the body catches the failure', 5_000, true],
  ] as const) {
    test(`${label}: nor does a failure beat a step that ended before it, its answer held back${what}`, async () => {
      const landed = gate();
      const slower = gate();
      const fail = gate();
      const slow = gate();
      const run = await flow(async ({ step }, effects) => {
        const race = Promise.race([
          step.run('bad', async () => {
            await fail.opened;
            throw new CarrierDown();
          }),
          step
            .run('good', () => time.flush(2).then(() => 'good'))
            .then((answer) => Promise.resolve(answer)),
        ]);
        const answer = caught ? race.catch(() => 'bad') : race;
        const [won] = await Promise.all([
          answer,
          step.run('slow', () => 0),
          step.run('slower', () => time.flush(5)),
        ]);
        effects.push(won);
        await step.sleep('one', '1h');
      });
      const { steps } = run.driver;
      const { put } = steps;
      steps.put = async (record, fence) => {
        if (record.name === 'slow') await slow.opened;
        if (record.name === 'slower') await slower.opened;
        await put.call(steps, record, fence);
        if (record.name === 'good') landed.open();
      };
      const first = await run.attempt();
      await landed.opened;
      await run.idle(first.watched);
      fail.open();
      await run.idle(first.watched);
      await run.pass(slowMs, 100);
      slow.open();
      await run.idle(first.watched);
      slower.open();
      await until(() => first.watched.ended !== undefined);
      expect([(await first.done).outcome, run.effects]).toEqual(['suspended', ['good']]);
      await run.elapse(HOUR + MINUTE);
      expect((await (await run.attempt()).done).outcome).toBe('completed');
      expect(run.effects).toEqual(['good', 'good']);
    });
  }

  // On 33.3.0 the winner was heard at once: held back for good, the run kept its slot. Two such records
  // are waited for together.
  test(`${label}: an answer waits one lease for a record that never comes, and then wins its race`, async () => {
    const landed = gate();
    const run = await flow(async ({ step }, effects) => {
      const lost = ['lost', 'lost too'].map((name) => step.run(name, () => name));
      const good = step.run('good', () => time.flush(2).then(() => 'good'));
      effects.push(await Promise.race([...lost, good]));
    });
    const { steps } = run.driver;
    const { put } = steps;
    steps.put = async (record, fence) => {
      if (record.name.startsWith('lost')) return never();
      await put.call(steps, record, fence);
      landed.open();
    };
    const first = await run.attempt();
    await landed.opened;
    await run.idle(first.watched);
    await run.pass(LEASE_MS - 1_000, 1_000);
    expect(run.effects).toEqual([]);
    expect((await run.endsWithin(first, 5_000)).outcome).toBe('completed');
    expect(run.effects).toEqual(['good']);
  });

  // With no `timeout` on the job nothing else ended that wait: the run kept its slot for good.
  // Two failures wait for it together, not one behind the other.
  test(`${label}: failures wait one lease for a record that never comes, and are then what the body hears`, async () => {
    const landed = gate();
    const fail = gate();
    const run = await flow(async ({ step }) => {
      const fails = (name: string) =>
        step.run(name, async () => {
          await fail.opened;
          throw new CarrierDown();
        });
      const both = Promise.allSettled([fails('bad'), fails('worse')]);
      await Promise.all([
        step.run('lost', () => 0),
        step.run('good', () => time.flush(2)),
        both.then(([one]) => (one.status === 'rejected' ? Promise.reject(one.reason) : undefined)),
      ]);
    });
    const { steps } = run.driver;
    const { put } = steps;
    steps.put = async (record, fence) => {
      if (record.name === 'lost') return never();
      await put.call(steps, record, fence);
      if (record.name === 'good') landed.open();
    };
    const first = await run.attempt();
    let over = false;
    const ends = first.bodyOver.then(() => {
      over = true;
    });
    await landed.opened;
    await run.idle(first.watched);
    fail.open();
    // Each waits from the instant its own failure is recorded: time moved before that would not count.
    for (const step of ['bad', 'worse'])
      await until(async () => (await run.step(step)) === 'failed:1');
    await run.idle(first.watched);
    await run.pass(LEASE_MS - 1_000, 1_000);
    expect(over).toBe(false);
    await run.settlesWithin(ends, 5_000);
    // That lease was the attempt's too: the step that is still running gets no second one.
    const execution = await run.endsWithin(first, 1_000);
    expect([execution.outcome, execution.error?.includes('carrier down')]).toEqual([
      'retried',
      true,
    ]);
  });
}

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

  /** What the run has of the loser when the attempt begins, and who else is at work until `release`. */
  type Release = () => Promise<unknown>;
  const nothing = async (): Promise<Release> => async () => undefined;
  const unfinished =
    (status: 'failed' | 'started') =>
    async ({ driver, runId }: Run, at: number): Promise<Release> => {
      await driver.steps.put({ runId, name: 'bad', status, startedAt: at, attempts: 1 });
      return nothing;
    };
  const busy =
    (hold: (work: () => Promise<void>) => Promise<unknown>) => async (): Promise<Release> => {
      const taken = gate();
      const over = gate();
      const held = hold(async () => {
        taken.open();
        await over.opened;
      });
      await taken.opened;
      return () => {
        over.open();
        return held;
      };
    };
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
        const release = await before(run, at);
        try {
          const first = await run.attempt();
          await until(() => first.watched.ended !== undefined);
          expect([(await first.done).outcome, run.effects]).toEqual(['suspended', ['good']]);
        } finally {
          await release();
        }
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
      const release = await before(run, at);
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
      try {
        const execution = await (await run.attempt()).done;
        expect([execution.outcome, run.effects]).toEqual(['suspended', ['gave up']]);
      } finally {
        await release();
      }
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
      'a sleep under a limiter beside such an answer',
      ({ step }: JobRunArgs<object>) =>
        Promise.all([
          step.run('receipt', () => time.flush(2)),
          time.flush(6).then(() => withLimiter(vendor(), () => step.sleep('one', '1h'))),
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

  // A lease without an answer is a write to look after, never a turn to give away: it may land yet, and
  // the next replay answers with it first.
  for (const { what, first } of [
    { what: 'that lands after more than a lease', first: 'late' },
    { what: 'whose store never says that it has it', first: 'landed' },
    { what: 'whose first write never arrives', first: 'lost' },
  ] as const) {
    test(`${label}: a race waits for a record ${what}, and answers the same on every replay`, async () => {
      const landed = gate();
      const late = gate();
      const run = await flow(async ({ step }, effects) => {
        const slow = step.run('slow', () => {
          effects.push('charge');
          return 'slow';
        });
        const good = step.run('good', () => time.flush(2).then(() => 'good'));
        effects.push(await Promise.race([slow, good]));
        await step.sleep('one', '1h');
      });
      const { steps } = run.driver;
      const { put } = steps;
      let writes = 0;
      steps.put = async (record, fence) => {
        if (record.name === 'slow') writes += 1;
        const faulty = record.name === 'slow' && writes === 1;
        if (faulty && first === 'lost') return never();
        if (faulty && first === 'late') await late.opened;
        await put.call(steps, record, fence);
        if (faulty && first === 'landed') return never();
        if (record.name === 'good') landed.open();
      };
      const attempt = await run.attempt();
      await landed.opened;
      await run.idle(attempt.watched);
      await run.pass(LEASE_MS - 1_000, 1_000);
      expect(run.effects).toEqual(['charge']);
      await run.pass(1_050, 50);
      late.open();
      expect((await run.endsWithin(attempt, 5_000)).outcome).toBe('suspended');
      await run.elapse(HOUR + MINUTE);
      expect((await (await run.attempt()).done).outcome).toBe('completed');
      expect(run.effects).toEqual(['charge', 'slow', 'slow']);
    });
  }

  // Nobody can say then which of the two the next replay finds first, so the body hears neither. The
  // attempt fails instead, and does not keep its slot: three leases for the first one, and the second gets
  // the one that a failed attempt gives what it left running.
  for (const { what, landsFirst, down, withinMs, answer } of [
    {
      what: 'that never comes',
      landsFirst: false,
      down: false,
      withinMs: 4 * LEASE_MS + 5_000,
      answer: 'good',
    },
    {
      what: 'of a store that went down',
      landsFirst: true,
      down: true,
      withinMs: 5_000,
      answer: 'lost',
    },
  ] as const) {
    test(`${label}: a race is not decided over a record ${what}, but on the next attempt`, async () => {
      const landed = gate();
      let broken = true;
      const run = await flow(async ({ step }, effects) => {
        const lost = ['lost', 'lost too'].map((name) => step.run(name, () => name));
        const good = step.run('good', () => time.flush(2).then(() => 'good'));
        effects.push(await Promise.race([...lost, good]));
      });
      const { steps } = run.driver;
      const { get, put } = steps;
      steps.put = async (record, fence) => {
        const faulty = broken && record.name.startsWith('lost');
        if (!faulty || landsFirst) await put.call(steps, record, fence);
        if (faulty) return down ? Promise.reject(new CarrierDown()) : never();
        if (record.name === 'good') landed.open();
      };
      steps.get = (runId, name) =>
        broken && down ? Promise.reject(new CarrierDown()) : get.call(steps, runId, name);
      const first = await run.attempt();
      await landed.opened;
      const { outcome, error } = await run.endsWithin(first, withinMs);
      expect([outcome, run.effects]).toEqual(['retried', []]);
      expect(error).toContain(down ? 'carrier down' : 'X_DRIVER_UNAVAILABLE');
      broken = false;
      await run.elapse(MINUTE);
      expect((await (await run.attempt()).done).outcome).toBe('completed');
      expect(run.effects).toEqual([answer]);
    });
  }

  // With no `timeout` on the job nothing else ended that wait: the run kept its slot for good.
  // Two failures wait for it together, not one behind the other: as long as the store is asked for it.
  test(`${label}: failures wait three leases for a record that never comes, and are then what the body hears`, async () => {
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
    await run.pass(3 * LEASE_MS - 1_000, 1_000);
    expect(over).toBe(false);
    await run.settlesWithin(ends, 5_000);
    // Those leases were the attempt's too: what is still running gets no further one.
    const execution = await run.endsWithin(first, 1_000);
    expect([execution.outcome, execution.error?.includes('carrier down')]).toEqual([
      'retried',
      true,
    ]);
  });
}

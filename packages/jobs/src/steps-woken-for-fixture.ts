// What a run was woken for reaches its body in that wake, though the body parks at a sleep beside it
// before the answer is there. One set of scenarios on every store, beside `steps-order-fixture.ts`.

import { expect, test } from 'bun:test';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import { t } from '@ultimat3/schema';
import type { JobExecution } from './execute-result';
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

const DAY = 24 * HOUR;
const POLL = 15 * MINUTE;

type Find = EventLookup['find'];
type Body = (args: JobRunArgs<object>, effects: string[]) => Promise<unknown>;
type Run = Awaited<ReturnType<ReturnType<typeof inFlightRig>['flow']>>;

export function stepsWokenFor(label: string, harness: EndingsHarness): void {
  const { until, flow } = inFlightRig(harness);

  /** A run on a bus of the store's clock, whose lookup the test replaces between two attempts. */
  const waits = async (body: Body) => {
    const bus: { find: Find } = { find: () => Promise.resolve(undefined) };
    const run: Run = await flow(
      body,
      {},
      {
        now: () => harness.now(run.driver),
        find: (...args) => bus.find(...args),
        wakes: true,
      },
    );
    expect((await (await run.attempt()).done).outcome).toBe('suspended');
    return { run, bus };
  };

  const paid = (
    { step }: JobRunArgs<object>,
    timeout: string,
    schema: StandardSchemaV1<unknown, unknown> = t.object({}),
  ) =>
    step
      .waitForEvent('paid', 'order.paid', { schema, timeout })
      .then((event) => (event === undefined ? 'timed out' : 'paid'));
  const late = ({ step }: JobRunArgs<object>) => step.sleep('late', '3d').then(() => 'late');

  /** Parked beside a sleep of three days, `after` ago; then what the bus says is slower than the park. */
  const wokenBeside = async (body: Body, after: number, find: Find) => {
    const { run, bus } = await waits(body);
    await run.elapse(after);
    const asked = gate();
    const answer = gate();
    bus.find = async (...args) => {
      asked.open();
      await answer.opened;
      return find(...args);
    };
    const woken = await run.attempt();
    await asked.opened;
    await run.over(woken);
    return { run, bus, woken, answer };
  };
  const event: Find = async (_name, _key, afterMs) => ({
    id: 'e1',
    payload: {},
    publishedAt: afterMs + 1,
  });
  const dueIn = async (run: Run, { resumeAt = Number.NaN }: JobExecution): Promise<number> =>
    resumeAt - (await harness.now(run.driver));

  for (const { what, find, timeout, after, won } of [
    { what: 'an event', find: event, timeout: '30d', after: POLL, won: 'paid' },
    {
      what: 'the end of a wait',
      find: () => Promise.resolve(undefined),
      timeout: '1h',
      after: HOUR,
      won: 'timed out',
    },
  ]) {
    for (const listed of ['the wait first', 'the sleep first']) {
      test(`${label}: ${what} wins its race when it comes, not when the sleep is over, ${listed}`, async () => {
        const { run, woken, answer } = await wokenBeside(
          async (args, effects) => {
            const both = [paid(args, timeout), late(args)];
            const answered = await Promise.race(
              listed === 'the wait first' ? both : both.reverse(),
            );
            effects.push(answered);
            await args.step.run('act', () => effects.push(`act: ${answered}`));
            await args.step.sleep('settle', '7d');
          },
          after,
          find,
        );
        answer.open();
        const first = await woken.done;
        expect([first.outcome, run.effects]).toEqual(['suspended', []]);
        expect(await dueIn(run, first)).toBeLessThanOrEqual(0);
        // With no time gone by, and past the end of the sleep that lost.
        expect((await (await run.attempt()).done).outcome).toBe('suspended');
        expect(run.effects).toEqual([won, `act: ${won}`]);
        await run.elapse(8 * DAY);
        expect((await (await run.attempt()).done).outcome).toBe('completed');
        expect(run.effects).toEqual([won, `act: ${won}`, won]);
      });
    }
  }

  // One attempt for what came, and none after it: nothing that is on the record wakes a run.
  test(`${label}: a body that needs both parks once more, until the sleep is over`, async () => {
    const { run, woken, answer } = await wokenBeside(
      async (args, effects) =>
        effects.push(...(await Promise.all([paid(args, '30d'), late(args)]))),
      POLL,
      event,
    );
    answer.open();
    expect(await dueIn(run, await woken.done)).toBeLessThanOrEqual(0);
    const again = await (await run.attempt()).done;
    expect(again.outcome).toBe('suspended');
    expect(await dueIn(run, again)).toBeGreaterThan(2 * DAY);
    await run.elapse(3 * DAY);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['paid', 'late']);
  });

  test(`${label}: an event the body had before it parked does not wake it again`, async () => {
    const { run, bus } = await waits((args) => Promise.all([paid(args, '30d'), late(args)]));
    await run.elapse(POLL);
    bus.find = event;
    const woken = await (await run.attempt()).done;
    expect([woken.outcome, await run.step('paid')]).toEqual(['suspended', 'completed:2']);
    expect(await dueIn(run, woken)).toBeGreaterThan(2 * DAY);
  });

  // Parsed again on every replay, and there longer than a park waits: due for it each time, the run would
  // go round without a pause for as long as the sleep lasts.
  test(`${label}: a stored event whose schema is slow makes the run due once, not at every replay`, async () => {
    let parsing = gate();
    const schema: StandardSchemaV1<unknown, unknown> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: (value) => parsing.opened.then(() => ({ value })),
      },
    };
    const { run, woken, answer } = await wokenBeside(
      (args) => Promise.race([paid(args, '30d', schema), late(args)]),
      POLL,
      event,
    );
    answer.open();
    parsing.open();
    expect(await dueIn(run, await woken.done)).toBeLessThanOrEqual(0);
    parsing = gate();
    const replay = await run.attempt();
    await run.pass(1_000, 100);
    await run.over(replay);
    parsing.open();
    const again = await replay.done;
    expect(again.outcome).toBe('suspended');
    expect(await dueIn(run, again)).toBeGreaterThan(2 * DAY);
  });

  // The publish has woken the run, and wakes it no second time: the poll of the wait is all that is left.
  test(`${label}: a lookup that fails beside a sleep is asked again at the poll of its wait`, async () => {
    const { run, bus, woken, answer } = await wokenBeside(
      async (args, effects) => effects.push(await Promise.race([paid(args, '30d'), late(args)])),
      POLL,
      () => Promise.reject(new CarrierDown()),
    );
    answer.open();
    const failed = await woken.done;
    expect(failed.outcome).toBe('suspended');
    expect(await dueIn(run, failed)).toBeLessThanOrEqual(POLL);
    bus.find = event;
    await run.elapse(POLL);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['paid']);
  });

  // The timeout of the wait is nearer than its poll, or over: then the lookup is tried again soon, and not
  // at once, or a bus that is down would be asked without a pause.
  for (const { left, within } of [
    { left: MINUTE, within: MINUTE },
    { left: 0, within: MINUTE / 2 },
  ]) {
    for (const what of ['fails', 'does not answer'] as const) {
      test(`${label}: a lookup that ${what} with ${left} ms of its wait left puts its timeout off by no poll`, async () => {
        const { run, bus, woken, answer } = await wokenBeside(
          async (args, effects) => effects.push(await Promise.race([paid(args, '1h'), late(args)])),
          HOUR - left,
          () => Promise.reject(new CarrierDown()),
        );
        if (what === 'fails') answer.open();
        const parked = await run.endsWithin(woken, LEASE_MS + 5_000);
        expect(parked.outcome).toBe('suspended');
        const due = await dueIn(run, parked);
        expect(due).toBeGreaterThan(0);
        expect(due).toBeLessThanOrEqual(within);
        bus.find = () => Promise.resolve(undefined);
        await run.elapse(within);
        const timedOut = await (await run.attempt()).done;
        if (timedOut.outcome === 'suspended') await (await run.attempt()).done;
        expect(run.effects).toEqual(['timed out']);
      });
    }
  }

  // A park waits half a second for the record of what ended before it, and a busy store may take longer.
  test(`${label}: a sleep whose end is slow to be stored is heard when it ends, not with the longer one`, async () => {
    const run = await flow(async ({ step }, effects) => {
      const naps = [step.sleep('short', '1h'), step.sleep('long', '3d')];
      effects.push(
        await Promise.race(naps.map((nap, at) => nap.then(() => ['short', 'long'][at] ?? ''))),
      );
    });
    await (await run.attempt()).done;
    await run.elapse(HOUR);
    const { steps } = run.driver;
    const { put } = steps;
    const wire = gate();
    steps.put = async (record, fence) => {
      steps.put = put;
      await wire.opened;
      return put.call(steps, record, fence);
    };
    const woken = await run.attempt();
    await until(() => steps.put === put);
    await run.pass(1_000, 100);
    await run.over(woken);
    wire.open();
    expect(await dueIn(run, await woken.done)).toBeLessThanOrEqual(0);
    expect((await (await run.attempt()).done).outcome).toBe('completed');
    expect(run.effects).toEqual(['short']);
  });
}

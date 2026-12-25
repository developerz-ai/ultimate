// What is held around several steps, a limiter's place or a lock, while one of them has failed and the
// others still run. One set of scenarios on every store, beside `steps-left-behind-fixture.ts`. The
// promise under each: nobody else is let in beside a call still on the wire, nor kept out after it.

import { expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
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
  const letIn = (ask: () => Promise<unknown>): Promise<void> =>
    until(async () => (await time.settles(codeOf(ask()), 5_000, 5)) === 'let in');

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
      await run.idle(first.watched);
      const during = await codeOf(stranger());
      wire.open();
      expect((await first.done).outcome).toBe('retried');
      expect(during).toBe(busy);
      await letIn(stranger);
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
      await run.idle(first.watched);
      await time.advance(LEASE_MS, 1_000);
      await until(() => first.watched.ended !== undefined);
      warn.mockRestore();
      await letIn(stranger);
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
      await letIn(stranger);
    });
  }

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
    await letIn(() => withLimiter(vendor(), () => 'in'));
    outside.open();
    expect((await done).outcome).toBe('completed');
  });
}

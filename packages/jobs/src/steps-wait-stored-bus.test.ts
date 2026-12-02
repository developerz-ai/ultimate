// A wait on an in-memory bus in a deployed process can never see another process's publish: it
// parks to its 24 h timeout and resolves `undefined`, with nothing written before then. The runner
// refuses that wait before it asks the bus anything. This file moves ULTIMATE_ENV, so it is its own
// suite rather than a block in `steps-wait-cursor.test.ts` / `-horizon.test.ts`.

import { afterEach, describe, expect, test } from 'bun:test';
import type { Clock } from '@ultimat3/core';
import { isUltimateError } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { EventBus } from './events';
import { memoryEventBus } from './events';
import { isStepSuspension, stepRunner } from './steps';
import { memoryStepStore } from './steps-memory';

const T0 = 1_760_000_000_000;
const frozen: Clock = { now: () => new Date(T0) } as Clock;
const Approval = t.object({ amount: t.number });

const previous = process.env['ULTIMATE_ENV'];

const setEnvironment = (value: string): void => {
  process.env['ULTIMATE_ENV'] = value;
};

afterEach(() => {
  if (previous === undefined) delete process.env['ULTIMATE_ENV'];
  else setEnvironment(previous);
});

/** A real memory bus with its `stored` flag flipped: same park, but the flag says cross-process. */
const storedBus = (): EventBus => ({ ...memoryEventBus({ clock: frozen }), stored: true });

const wait = (events: EventBus): Promise<unknown> =>
  stepRunner({
    runId: 'run-stored-bus',
    jobName: 'pay',
    store: memoryStepStore(),
    clock: frozen,
    events,
  })
    .step.waitForEvent('approval', 'invoice.approved', { schema: Approval, timeout: '1h' })
    .catch((error: unknown) => error);

const codeOf = (value: unknown): string | undefined =>
  isUltimateError(value) ? value.code : undefined;

describe('unit · step.waitForEvent needs a stored bus outside development and test', () => {
  test('production refuses the in-memory bus before the first find, naming the 24 h cohort and the fix', async () => {
    setEnvironment('production');
    const bus = memoryEventBus({ clock: frozen });
    let finds = 0;
    const tracked: EventBus = {
      ...bus,
      find: (...args) => {
        finds += 1;
        return bus.find(...args);
      },
    };

    const refused = await wait(tracked);

    expect(codeOf(refused)).toBe('X_DRIVER_UNAVAILABLE');
    if (!isUltimateError(refused)) return expect.unreachable('expected X_DRIVER_UNAVAILABLE');
    expect(refused.cause).toContain('24 h timeout');
    expect(refused.cause).toContain('undefined');
    expect(refused.fix).toContain('postgresEventBus({ executor })');
    // The refusal is ahead of the park: no mark, no step record, no wait on the bus.
    expect(finds).toBe(0);
  });

  test('staging refuses the in-memory bus the way production does', async () => {
    setEnvironment('staging');
    expect(codeOf(await wait(memoryEventBus({ clock: frozen })))).toBe('X_DRIVER_UNAVAILABLE');
  });

  test('test still parks on the in-memory bus and resolves with the published answer', async () => {
    setEnvironment('test');
    const bus = memoryEventBus({ clock: frozen });
    const store = memoryStepStore();
    const attempt = () =>
      stepRunner({
        runId: 'run-local-test',
        jobName: 'pay',
        store,
        clock: frozen,
        events: bus,
      })
        .step.waitForEvent('approval', 'invoice.approved', { schema: Approval, timeout: '1h' })
        .catch((error: unknown) => error);

    expect(isStepSuspension(await attempt())).toBe(true);
    await bus.publish('invoice.approved', { amount: 12 });
    expect(await attempt()).toEqual({ amount: 12 });
  });

  test('development still parks on the in-memory bus', async () => {
    setEnvironment('development');
    expect(isStepSuspension(await wait(memoryEventBus({ clock: frozen })))).toBe(true);
  });

  test('a stored bus still parks in production', async () => {
    setEnvironment('production');
    expect(isStepSuspension(await wait(storedBus()))).toBe(true);
  });
});

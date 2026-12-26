// A waiting step's backstop follows the bus: 30 s when nothing wakes it, 15 min when a publish
// does (`EventLookup.wakes`), an explicit `eventPoll` either way. A waking bus is also asked once
// more after the wait is written and again once the run is parked, so an event committed in between is
// not left to the backstop.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { ctxOf, frozenClock, logger } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { memoryJobDriver } from './driver-memory';
import { memoryEventBus } from './events';
import { executeJob } from './execute';
import type { AnyJobHandle } from './job';
import { job, resetJobs } from './job';
import type { EventLookup } from './steps';
import { DEFAULT_EVENT_POLL_MS, isStepSuspension, stepRunner, WAKING_EVENT_POLL_MS } from './steps';
import { memoryStepStore } from './steps-memory';

const T0 = 1_760_000_000_000;
const PAID = t.object({ amount: t.number });
type EventHit = NonNullable<Awaited<ReturnType<EventLookup['find']>>>;

/** How long the run parks: the suspension's `resumeAt` less the clock it read. */
async function parkedFor(
  events: EventLookup,
  extra: { readonly eventPollMs?: number; readonly timeout?: number } = {},
): Promise<number> {
  const runner = stepRunner({
    runId: 'run-1',
    jobName: 'approve',
    store: memoryStepStore(),
    clock: frozenClock(T0),
    events,
    ...(extra.eventPollMs === undefined ? {} : { eventPollMs: extra.eventPollMs }),
  });
  try {
    await runner.step.waitForEvent('paid', 'invoice.paid', {
      schema: PAID,
      ...(extra.timeout === undefined ? {} : { timeout: extra.timeout }),
    });
  } catch (error) {
    if (isStepSuspension(error)) return error.resumeAt - T0;
    throw error;
  }
  return expect.unreachable('the wait answered with nothing published');
}

const quietBus = (wakes: boolean): EventLookup => ({
  wakes,
  now: () => Promise.resolve(T0),
  find: () => Promise.resolve(undefined),
});

describe('the backstop poll follows the bus', () => {
  test('a bus that wakes parks a wait for 15 min', async () => {
    expect(await parkedFor(quietBus(true))).toBe(WAKING_EVENT_POLL_MS);
    expect(WAKING_EVENT_POLL_MS).toBe(900_000);
  });

  test('a bus that does not wake parks it for 30 s, as before', async () => {
    expect(await parkedFor(quietBus(false))).toBe(DEFAULT_EVENT_POLL_MS);
    expect(await parkedFor(memoryEventBus({ clock: frozenClock(T0) }))).toBe(30_000);
  });

  test('an explicit eventPoll wins over either default', async () => {
    expect(await parkedFor(quietBus(true), { eventPollMs: 5_000 })).toBe(5_000);
    expect(await parkedFor(quietBus(false), { eventPollMs: 5_000 })).toBe(5_000);
  });

  test('a timeout sooner than the backstop parks until the timeout', async () => {
    expect(await parkedFor(quietBus(true), { timeout: 60_000 })).toBe(60_000);
  });

  test('a 24 h wait on a waking bus replays at most 96 times plus one', async () => {
    const store = memoryStepStore();
    let at = T0;
    const clock = { now: () => new Date(at), monotonic: () => at };
    let replays = 0;
    for (;;) {
      replays += 1;
      const runner = stepRunner({
        runId: 'run-1',
        jobName: 'approve',
        store,
        clock,
        events: { ...quietBus(true), now: () => Promise.resolve(at) },
      });
      try {
        const answer = await runner.step.waitForEvent('paid', 'invoice.paid', { schema: PAID });
        expect(answer).toBeUndefined();
        break;
      } catch (error) {
        if (!isStepSuspension(error)) throw error;
        at = error.resumeAt;
      }
    }
    expect(replays).toBeLessThanOrEqual(97);
  });
});

/** One attempt of a job that waits; the bus answers its searches in turn, the last one for good. */
async function park(finds: readonly (() => Promise<EventHit | undefined>)[], leaseMs = 30_000) {
  let asked = 0;
  const woken: unknown[][] = [];
  const events: EventLookup = {
    wakes: true,
    wake: async (...target) => void woken.push(target),
    now: () => Promise.resolve(T0),
    find: () => {
      asked += 1;
      return finds[Math.min(asked, finds.length) - 1]?.() ?? Promise.resolve(undefined);
    },
  };
  const handle = job<object>({
    name: 'approve',
    tenant: 'none',
    input: t.object({}),
    idempotencyKey: () => 'k',
    retry: { attempts: 1 },
    run: async ({ step }) => {
      await step.waitForEvent('paid', 'invoice.paid', { schema: PAID, match: 'inv-1' });
    },
  }) as AnyJobHandle;
  const driver = memoryJobDriver({ clock: frozenClock(T0) });
  await driver.enqueue({
    name: 'approve',
    queue: 'default',
    input: {},
    idempotencyKey: 'k',
    maxAttempts: 1,
  });
  const [claimed] = await driver.claim({
    queues: ['default'],
    limit: 1,
    visibilityTimeoutMs: leaseMs,
    workerId: 'w',
  });
  if (claimed === undefined) return expect.unreachable('the row was due');
  const ctx = ctxOf({ role: 'worker', buildId: 'test' });
  const execution = await executeJob({
    driver,
    claimed,
    handle,
    ctx,
    clock: frozenClock(T0),
    events,
  });
  return { outcome: execution.outcome, asked, woken };
}

// A publish that lands while the row is being parked finds it running, and wakes nobody.
describe('a waking bus is asked again once the run is parked', () => {
  const none = (): Promise<undefined> => Promise.resolve(undefined);
  const paid = (): Promise<EventHit> =>
    Promise.resolve({ id: 'evt-1', payload: { amount: 12 }, publishedAt: T0 });
  afterEach(resetJobs);

  test('its event is there: the run is made due, by the event and the key it waits for', async () => {
    const parked = await park([none, none, paid]);
    expect(parked).toEqual({
      outcome: 'suspended',
      asked: 3,
      woken: [['invoice.paid', 'inv-1']],
    });
  });

  test('it is not: nothing is woken', async () => {
    expect(await park([none])).toEqual({ outcome: 'suspended', asked: 3, woken: [] });
  });

  test('the bus fails: the run stays parked for its poll, and the log says why', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const parked = await park([none, none, () => Promise.reject(new TypeError('gone'))]);
    const said = warn.mock.calls.map(([event]) => event);
    warn.mockRestore();
    expect([parked.outcome, parked.woken, said]).toEqual([
      'suspended',
      [],
      ['jobs.event.park-wake-failed'],
    ]);
  });

  test('the bus does not answer: the slot is kept for no longer than a lease', async () => {
    const parked = await park([none, none, () => new Promise(() => undefined)], 20);
    expect([parked.outcome, parked.woken]).toEqual(['suspended', []]);
  });
});

describe('a waking bus is asked once more after the park is written', () => {
  test('an event that lands between the first find and the park answers without a suspension', async () => {
    let asked = 0;
    const store = memoryStepStore();
    const events: EventLookup = {
      wakes: true,
      now: () => Promise.resolve(T0),
      // The first ask meets nothing; the publish commits while the `waiting` row is written.
      find: async () => {
        asked += 1;
        return asked === 1 ? undefined : { id: 'evt-1', payload: { amount: 12 }, publishedAt: T0 };
      },
    };
    const runner = stepRunner({ runId: 'run-1', jobName: 'approve', store, events });
    const answer = await runner.step.waitForEvent('paid', 'invoice.paid', { schema: PAID });
    expect(answer).toEqual({ amount: 12 });
    expect(asked).toBe(2);
    expect((await store.get('run-1', 'paid'))?.status).toBe('completed');
  });

  test('a bus that does not wake is asked once: its poll is the guarantee', async () => {
    let asked = 0;
    const events: EventLookup = {
      now: () => Promise.resolve(T0),
      find: async () => {
        asked += 1;
        return undefined;
      },
    };
    const runner = stepRunner({
      runId: 'run-1',
      jobName: 'approve',
      store: memoryStepStore(),
      events,
    });
    const thrown = await runner.step.waitForEvent('paid', 'invoice.paid', { schema: PAID }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isStepSuspension(thrown)).toBe(true);
    expect(asked).toBe(1);
  });
});

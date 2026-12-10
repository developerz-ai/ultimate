// `deliverPush(session, …)`'s deadlines and races over the fake connection: one deadline from the
// call, each caller bounded by its own while the enable is shared, a worker found too late or gone
// by the send, never pushed to.

import { describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import type { CdpConnection, CdpResult } from '@ultimat3/scraping/cdp';
import { deliverPush, pushDelivery } from './cdp-e2e-push';
import {
  drained,
  held,
  MIXED,
  ORIGIN,
  pushes,
  refusal,
  registration,
  version,
} from './cdp-e2e-push-fixture';
import { cdpE2eSession } from './cdp-e2e-session';
import { fake } from './cdp-e2e-session-fake-fixture';

describe('deliverPush deadlines and races', () => {
  test('one deadline from the call: a slow enable spends it, and the wait gets what is left', async () => {
    const { connection, calls } = fake({
      serviceWorkers: {
        registrations: [registration('2', `${ORIGIN}/`)],
        versions: [version('12', '2', 'activating')],
      },
    });
    let clock = 0;
    let enableDeadline: number | undefined;
    const enable = held();
    const slow: CdpConnection = {
      ...connection,
      send: (method, params, sessionId, deadlineMs): Promise<CdpResult> => {
        if (method !== 'ServiceWorker.enable') {
          return connection.send(method, params, sessionId, deadlineMs);
        }
        enableDeadline = deadlineMs;
        return enable.answered.then(() => connection.send(method, params, sessionId, deadlineMs));
      },
    };

    const deliver = pushDelivery({
      connection: slow,
      pageSessions: () => ['tab-session'],
      timeoutMs: 500,
      now: () => clock,
    });

    // The delay every timer is armed with while the push runs: the wait's is what the deadline left.
    const armed: number[] = [];
    const real = globalThis.setTimeout;
    const recording = ((handler: () => void, delay?: number) => {
      armed.push(delay ?? 0);
      return real(handler, delay);
    }) as typeof setTimeout;
    globalThis.setTimeout = recording;
    let refused: Awaited<ReturnType<typeof refusal>>;
    try {
      const pending = refusal(deliver({ origin: ORIGIN, data: 'x', timeoutMs: 50 }, undefined));
      clock = 60;
      enable.answer();
      refused = await pending;
    } finally {
      globalThis.setTimeout = real;
    }

    // The enable's bound is armed with the whole 50 ms at the call; a wait that restarted after the
    // enable would arm a second 50 instead of what was left (0).
    expect(armed.filter((delay) => delay === 50)).toHaveLength(1);
    expect(armed).toContain(0);
    expect(refused.cause).toContain('within 50ms');
    // The shared enable carries no caller's budget; each caller races it against its own.
    expect(enableDeadline).toBeUndefined();
    expect(pushes(calls)).toEqual([]);
  });

  test('a short push joining a long enable is refused at its own deadline', async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    const enable = held();
    const slow: CdpConnection = {
      ...connection,
      send: (method, params, sessionId, deadlineMs): Promise<CdpResult> =>
        method === 'ServiceWorker.enable'
          ? enable.answered.then(() => connection.send(method, params, sessionId, deadlineMs))
          : connection.send(method, params, sessionId, deadlineMs),
    };
    const session = await cdpE2eSession({ connection: slow, loadTimeoutMs: 500 });
    await session.newTab();

    const long = deliverPush(session, { origin: ORIGIN, data: 'long', timeoutMs: 2_000 });
    const short = await deliverPush(session, { origin: ORIGIN, data: 'short', timeoutMs: 20 }).then(
      () => 'sent',
      (error: unknown) => (isUltimateError(error) ? error.code : String(error)),
    );
    enable.answer();
    await long;

    expect(short).toBe('X_CDP_TIMEOUT');
    expect(pushes(calls).map((call) => call.params['data'])).toEqual(['long']);
  });

  test("a long push joining a short one's enable is not cut short by the short budget", async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    const enable = held();
    const sent: (number | undefined)[] = [];
    const slow: CdpConnection = {
      ...connection,
      send: (method, params, sessionId, deadlineMs): Promise<CdpResult> => {
        if (method !== 'ServiceWorker.enable') {
          return connection.send(method, params, sessionId, deadlineMs);
        }
        sent.push(deadlineMs);
        return enable.answered.then(() => connection.send(method, params, sessionId, deadlineMs));
      },
    };
    const session = await cdpE2eSession({ connection: slow, loadTimeoutMs: 500 });
    await session.newTab();

    const short = deliverPush(session, { origin: ORIGIN, data: 'short', timeoutMs: 20 }).then(
      () => 'sent',
      (error: unknown) => (isUltimateError(error) ? error.code : String(error)),
    );
    // Joins while the short push's enable is in flight, and outlives the short budget.
    const long = deliverPush(session, { origin: ORIGIN, data: 'long', timeoutMs: 2_000 });
    expect(await short).toBe('X_CDP_TIMEOUT');
    enable.answer();
    await long;

    expect(sent).toEqual([undefined]);
    expect(pushes(calls).map((call) => call.params['data'])).toEqual(['long']);
  });

  test('a worker deleted between the wait settling and the send is not pushed to', async () => {
    const { connection, calls, emit, reported } = fake({
      serviceWorkers: {
        registrations: [registration('2', `${ORIGIN}/`)],
        versions: [version('12', '2', 'activating')],
      },
    });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 2_000 });
    await session.newTab();

    const delivered = deliverPush(session, { origin: ORIGIN, data: 'x' });
    await reported('tab-session');
    // Activated, which settles the wait, then deleted in the same turn, before the call resumes.
    emit(
      'ServiceWorker.workerVersionUpdated',
      { versions: [version('12', '2', 'activated')] },
      'tab-session',
    );
    emit(
      'ServiceWorker.workerRegistrationUpdated',
      { registrations: [registration('2', `${ORIGIN}/`, true)] },
      'tab-session',
    );
    await drained();
    expect(pushes(calls)).toEqual([]);
    // Its replacement is what the push lands on.
    emit(
      'ServiceWorker.workerRegistrationUpdated',
      { registrations: [registration('5', `${ORIGIN}/`)] },
      'tab-session',
    );
    emit(
      'ServiceWorker.workerVersionUpdated',
      { versions: [version('15', '5', 'activated')] },
      'tab-session',
    );
    await delivered;

    expect(pushes(calls).map((call) => call.params['registrationId'])).toEqual(['5']);
  });

  test('a worker found only after the deadline passed is not pushed to', async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    let clock = 0;
    const enable = held();
    const slow: CdpConnection = {
      ...connection,
      send: (method, params, sessionId, deadlineMs): Promise<CdpResult> =>
        method === 'ServiceWorker.enable'
          ? enable.answered.then(() => connection.send(method, params, sessionId, deadlineMs))
          : connection.send(method, params, sessionId, deadlineMs),
    };
    const deliver = pushDelivery({
      connection: slow,
      pageSessions: () => ['tab-session'],
      timeoutMs: 500,
      now: () => clock,
    });
    // Watches the profile, and finds nothing on an origin with no worker.
    const first = refusal(
      deliver({ origin: 'http://nowhere.test', data: 'x', timeoutMs: 50 }, undefined),
    );
    enable.answer();
    await first;

    // The profile is watched now and `3` is active; this call's clock runs out before it looks.
    const late = deliver({ origin: ORIGIN, data: 'late', timeoutMs: 50 }, undefined);
    clock = 60;
    const refused = await refusal(late);

    expect(refused.code).toBe('X_TEST_PUSH_NO_ACTIVE_WORKER');
    expect(pushes(calls)).toEqual([]);
  });
});

// `deliverPush(session, …)` over the fake connection: the registration it resolves from what the
// browser reported — active, on the origin and scope, not deleted — the data sent unchanged, the
// one deadline from the call, the shared enable, and the refusals that send nothing. The real
// browser run is `cdp-e2e-push.e2e.test.ts`.

import { describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import type { CdpConnection, CdpResult } from '@ultimat3/scraping/cdp';
import { deliverPush, pushDelivery, RETIRED_KEPT } from './cdp-e2e-push';
import type { E2eSession } from './cdp-e2e-session';
import { cdpE2eSession } from './cdp-e2e-session';
import { type Call, fake } from './cdp-e2e-session-fake-fixture';

const ORIGIN = 'http://app.test';

const registration = (registrationId: string, scopeURL: string, isDeleted = false) => ({
  registrationId,
  scopeURL,
  isDeleted,
});

const version = (versionId: string, registrationId: string, status: string) => ({
  versionId,
  registrationId,
  status,
});

/** A profile where only registration `3` is an active worker on the origin. */
const MIXED = {
  registrations: [
    registration('0', `${ORIGIN}/`, true),
    registration('1', 'http://other.test/'),
    registration('2', `${ORIGIN}/drafts/`),
    registration('3', `${ORIGIN}/app/`),
    registration('4', `${ORIGIN}/x/?token=secret#frag`),
    // Malformed entries are skipped, never a registration named `undefined`.
    { scopeURL: `${ORIGIN}/` },
  ],
  versions: [
    version('10', '0', 'activated'),
    version('11', '1', 'activated'),
    version('12', '2', 'activating'),
    version('13', '3', 'activated'),
    { versionId: '14' },
  ],
};

const pushes = (calls: readonly Call[]): Call[] =>
  calls.filter((call) => call.method === 'ServiceWorker.deliverPushMessage');

const enables = (calls: readonly Call[]): Call[] =>
  calls.filter((call) => call.method === 'ServiceWorker.enable');

/** Every continuation queued so far runs: a timer of 0 fires after the microtasks before it. */
const drained = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const refusal = async (
  pending: Promise<void>,
): Promise<{ code: string; cause: string; fix: string }> =>
  pending.then(
    () => expect.unreachable('the push was delivered'),
    (error: unknown) => {
      if (!isUltimateError(error)) throw error;
      return { code: error.code, cause: String(error.cause), fix: String(error.fix) };
    },
  );

/** One answer the test hands out by hand. */
const held = () => {
  let answer: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  return { answered, answer };
};

describe('deliverPush', () => {
  test('delivers to the active registration on the origin, the data unchanged', async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    await session.newTab();
    const data = '{"title":"héllo","body":"line\\nbreak"}';

    await deliverPush(session, { origin: `${ORIGIN}/`, data });

    expect(enables(calls).map((call) => call.sessionId)).toEqual(['tab-session']);
    expect(pushes(calls)).toEqual([
      {
        method: 'ServiceWorker.deliverPushMessage',
        params: { origin: ORIGIN, registrationId: '3', data },
        sessionId: 'tab-session',
      },
    ]);
  });

  test('waits for a worker still activating, hears only the tab watched, enables once', async () => {
    const { connection, calls, emit, reported } = fake({
      serviceWorkers: {
        registrations: [registration('2', `${ORIGIN}/`)],
        versions: [version('12', '2', 'activating')],
      },
    });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 2_000 });
    await session.newTab();

    const delivered = deliverPush(session, { origin: ORIGIN, data: 'first' });
    await reported('tab-session');
    emit(
      'ServiceWorker.workerVersionUpdated',
      { versions: [version('12', '2', 'activated')] },
      'other-session',
    );
    await drained();
    expect(pushes(calls)).toEqual([]);
    emit(
      'ServiceWorker.workerVersionUpdated',
      { versions: [version('12', '2', 'activated')] },
      'tab-session',
    );
    await delivered;
    await deliverPush(session, { origin: ORIGIN, data: 'second' });

    expect(pushes(calls).map((call) => call.params)).toEqual([
      { origin: ORIGIN, registrationId: '2', data: 'first' },
      { origin: ORIGIN, registrationId: '2', data: 'second' },
    ]);
    expect(enables(calls)).toHaveLength(1);
  });

  test('none active is X_TEST_PUSH_NO_ACTIVE_WORKER naming only that origin, stripped', async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 2_000 });
    await session.newTab();

    const scoped = await refusal(
      deliverPush(session, {
        origin: ORIGIN,
        scope: `${ORIGIN}/drafts/`,
        data: 'x',
        timeoutMs: 20,
      }),
    );
    expect(scoped.code).toBe('X_TEST_PUSH_NO_ACTIVE_WORKER');
    expect(scoped.cause).toContain(
      '"http://app.test" at scope "http://app.test/drafts/" within 20ms',
    );
    expect(scoped.cause).toContain('"http://app.test/drafts/" (activating)');
    expect(scoped.cause).toContain('"http://app.test/x/" (no version)');
    expect(scoped.cause).toContain('"http://app.test/" (deleted)');
    expect(scoped.cause).not.toContain('other.test');
    expect(scoped.cause).not.toContain('token');
    expect(scoped.fix).toStartWith('await tab.evaluate(');

    const elsewhere = await refusal(
      deliverPush(session, { origin: 'http://nowhere.test', data: 'x', timeoutMs: 5 }),
    );
    expect(elsewhere.cause).toContain('reported no registration on that origin');
    expect(pushes(calls)).toEqual([]);
  });

  test('two active on the origin with no scope is X_TEST_PUSH_WORKER_AMBIGUOUS; a scope picks', async () => {
    const { connection, calls } = fake({
      serviceWorkers: {
        registrations: [registration('1', `${ORIGIN}/`), registration('2', `${ORIGIN}/app/`)],
        versions: [version('11', '1', 'activated'), version('12', '2', 'activated')],
      },
    });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    await session.newTab();

    const ambiguous = await refusal(deliverPush(session, { origin: ORIGIN, data: 'x' }));
    expect(ambiguous.code).toBe('X_TEST_PUSH_WORKER_AMBIGUOUS');
    expect(ambiguous.cause).toContain('"http://app.test/", "http://app.test/app/"');
    expect(pushes(calls)).toEqual([]);

    await deliverPush(session, { origin: ORIGIN, scope: `${ORIGIN}/app/`, data: 'x' });
    expect(pushes(calls).map((call) => call.params['registrationId'])).toEqual(['2']);
  });

  test('a bad origin or scope, or no open tab, is refused at once and enables nothing', async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 60_000 });

    expect((await refusal(deliverPush(session, { origin: ORIGIN, data: 'x' }))).cause).toContain(
      'no open tab',
    );
    await session.newTab();
    for (const bad of [
      { origin: 'app.test', data: 'x' },
      { origin: 'data:text/plain,x', data: 'x' },
      { origin: ORIGIN, scope: '/app/', data: 'x' },
    ]) {
      const refused = await refusal(deliverPush(session, bad));
      expect(refused.code).toBe('X_TEST_PUSH_NO_ACTIVE_WORKER');
      expect(refused.cause).toContain('not a URL origin');
    }
    expect(enables(calls)).toEqual([]);
    expect(pushes(calls)).toEqual([]);
  });

  test('a tab that refuses the domain is passed over; every tab refusing is that refusal', async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    const refusing: CdpConnection = {
      ...connection,
      send: (method, params, sessionId, deadlineMs) =>
        method === 'ServiceWorker.enable' && sessionId === 'tab-session'
          ? Promise.reject(new TypeError(`refused ${method} on ${sessionId}`))
          : connection.send(method, params, sessionId, deadlineMs),
    };
    const session = await cdpE2eSession({ connection: refusing, loadTimeoutMs: 500 });
    await session.newTab();

    const alone = await deliverPush(session, { origin: ORIGIN, data: 'x' }).catch(String);
    expect(alone).toContain('refused ServiceWorker.enable on tab-session');

    await session.newTab();
    await deliverPush(session, { origin: ORIGIN, data: 'x' });
    expect(pushes(calls).map((call) => call.sessionId)).toEqual(['tab-session-2']);
  });

  test('pushes that arrive while an enable is in flight share it, and its outcome', async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    const first = held();
    const slow: CdpConnection = {
      ...connection,
      send: (method, params, sessionId, deadlineMs) => {
        const sent = connection.send(method, params, sessionId, deadlineMs);
        if (method !== 'ServiceWorker.enable' || sessionId !== 'tab-session') return sent;
        return first.answered.then(() => Promise.reject(new TypeError('tab closed')));
      },
    };
    const session = await cdpE2eSession({ connection: slow, loadTimeoutMs: 500 });
    await session.newTab();
    await session.newTab();

    const both = Promise.all([
      deliverPush(session, { origin: ORIGIN, data: 'a' }),
      deliverPush(session, { origin: ORIGIN, data: 'b' }),
    ]);
    first.answer();
    await both;

    expect(enables(calls).map((call) => call.sessionId)).toEqual(['tab-session', 'tab-session-2']);
    expect(pushes(calls).map((call) => call.sessionId)).toEqual(['tab-session-2', 'tab-session-2']);
  });

  test('a tab given is the profile read and the session delivered on', async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    await session.newTab();
    const other = await session.newTab();

    await deliverPush(session, { origin: ORIGIN, data: 'x', tab: other });

    expect(enables(calls).map((call) => call.sessionId)).toEqual(['tab-session-2']);
    expect(pushes(calls).map((call) => call.sessionId)).toEqual(['tab-session-2']);
  });

  test('a closed tab is forgotten: the push asks the open one', async () => {
    const { connection, calls, emit } = fake({ serviceWorkers: MIXED });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    await session.newTab();
    await session.newTab();
    emit('Target.detachedFromTarget', { sessionId: 'tab-session' });

    await deliverPush(session, { origin: ORIGIN, data: 'x' });

    expect(enables(calls).map((call) => call.sessionId)).toEqual(['tab-session-2']);
  });

  test('deleted registrations and redundant versions leave the lookup; history is bounded', async () => {
    const { connection, emit, reported } = fake({ serviceWorkers: MIXED });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    await session.newTab();
    await deliverPush(session, { origin: ORIGIN, data: 'x' });
    await reported('tab-session');
    emit(
      'ServiceWorker.workerRegistrationUpdated',
      {
        registrations: Array.from({ length: 20 }, (_, n) =>
          registration(`d${String(n)}`, `${ORIGIN}/gone-${String(n)}/`, true),
        ),
      },
      'tab-session',
    );
    emit(
      'ServiceWorker.workerVersionUpdated',
      { versions: [version('13', '3', 'redundant')] },
      'tab-session',
    );

    const refused = await refusal(
      deliverPush(session, { origin: ORIGIN, data: 'x', timeoutMs: 5 }),
    );

    expect(refused.cause).toContain('"http://app.test/app/" (no version)');
    expect(refused.cause.match(/\(deleted\)/g)).toHaveLength(RETIRED_KEPT);
    expect(refused.cause).toContain('gone-19');
    expect(refused.cause).not.toContain('gone-0/');
  });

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

  test("a tab of another browser is refused: its session is not this connection's", async () => {
    const a = fake({ serviceWorkers: MIXED });
    const b = fake({ serviceWorkers: MIXED });
    const session = await cdpE2eSession({ connection: a.connection, loadTimeoutMs: 500 });
    await session.newTab();
    const elsewhere = await (
      await cdpE2eSession({ connection: b.connection, loadTimeoutMs: 500 })
    ).newTab();

    const code = await deliverPush(session, { origin: ORIGIN, data: 'x', tab: elsewhere }).then(
      () => 'sent',
      (error: unknown) => (isUltimateError(error) ? error.code : String(error)),
    );

    expect(code).toBe('X_TEST_FIXTURE_UNAVAILABLE');
    expect([
      ...pushes(a.calls),
      ...pushes(b.calls),
      ...enables(a.calls),
      ...enables(b.calls),
    ]).toEqual([]);
  });

  test('a session the harness did not build rejects through the promise', async () => {
    const pending = deliverPush({} as E2eSession, { origin: ORIGIN, data: 'x' });
    expect(
      await pending.then(
        () => 'sent',
        (error: unknown) => (error as { code: string }).code,
      ),
    ).toBe('X_TEST_FIXTURE_UNAVAILABLE');
  });
});

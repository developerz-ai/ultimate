// `deliverPush(session, …)` over the fake connection: the registration it resolves from what the
// browser reported — active, on the origin and scope, not deleted — the data sent unchanged, the
// shared enable, and the refusals that send nothing. Deadlines and races are
// `cdp-e2e-push-races.test.ts`; the real browser run is `cdp-e2e-push.e2e.test.ts`.

import { describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import type { CdpConnection } from '@ultimat3/scraping/cdp';
import { deliverPush, pushDelivery, RETIRED_KEPT } from './cdp-e2e-push';
import {
  drained,
  enables,
  held,
  MIXED,
  ORIGIN,
  pushes,
  refusal,
  registration,
  version,
} from './cdp-e2e-push-fixture';
import type { E2eSession } from './cdp-e2e-session';
import { cdpE2eSession } from './cdp-e2e-session';
import { fake } from './cdp-e2e-session-fake-fixture';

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

  test('a detached tab given by name is forgotten: its session is watched afresh, never reused', async () => {
    const { connection, calls, emit } = fake({ serviceWorkers: MIXED });
    const deliver = pushDelivery({ connection, pageSessions: () => [], timeoutMs: 500 });

    await deliver({ origin: ORIGIN, data: 'x' }, 'tab-session');
    emit('Target.detachedFromTarget', { sessionId: 'tab-session' });
    await deliver({ origin: ORIGIN, data: 'y' }, 'tab-session');

    // A watcher kept past its tab is the leak (one per disposed tab in a suite that names its tab)
    // and its stale registrations would answer a later push: the second push enables again.
    expect(enables(calls).map((call) => call.sessionId)).toEqual(['tab-session', 'tab-session']);
    expect(pushes(calls)).toHaveLength(2);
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

// `deliverPush(session, …)` over the fake connection: the registration it resolves from what the browser
// reported — active, on the origin, not deleted — the data sent unchanged, the wait for a worker
// still activating, and the refusal that sends nothing. The real browser run is
// `cdp-e2e-push.e2e.test.ts`.

import { describe, expect, test } from 'bun:test';
import type { CdpConnection } from '@ultimat3/scraping/cdp';
import { deliverPush } from './cdp-e2e-push';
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

/** What Chrome reports for a profile where only registration `3` is an active worker on the origin. */
const MIXED = {
  registrations: [
    registration('0', `${ORIGIN}/`, true),
    registration('1', 'http://other.test/'),
    registration('2', `${ORIGIN}/drafts/`),
    registration('3', `${ORIGIN}/app/`),
    registration('4', 'http://installing.test/'),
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

const refusal = async (pending: Promise<void>): Promise<unknown> =>
  pending.then(
    () => expect.unreachable('the push was delivered'),
    (error: unknown) => error,
  );

describe('deliverPush', () => {
  test('delivers to the active registration on the origin, the data unchanged', async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    await session.newTab();
    const data = '{"title":"héllo","body":"line\\nbreak"}';

    await deliverPush(session, { origin: `${ORIGIN}/`, data });

    const enable = calls.findIndex((call) => call.method === 'ServiceWorker.enable');
    expect(calls[enable]?.sessionId).toBe('tab-session');
    expect(pushes(calls)).toEqual([
      {
        method: 'ServiceWorker.deliverPushMessage',
        params: { origin: ORIGIN, registrationId: '3', data },
        sessionId: 'tab-session',
      },
    ]);
    expect(calls.indexOf(pushes(calls)[0] as Call)).toBeGreaterThan(enable);
  });

  test('waits for a worker still activating, and enables the domain once', async () => {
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
    expect(pushes(calls)).toEqual([]);
    // Another session's report is not the profile watched: it activates nothing.
    emit(
      'ServiceWorker.workerVersionUpdated',
      { versions: [version('12', '2', 'activated')] },
      'other-session',
    );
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
    expect(calls.filter((call) => call.method === 'ServiceWorker.enable')).toHaveLength(1);
  });

  test('no active worker on the origin is X_TEST_PUSH_NO_ACTIVE_WORKER, and nothing is sent', async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 2_000 });
    await session.newTab();

    const refused = await refusal(
      deliverPush(session, { origin: 'http://nowhere.test', data: 'x', timeoutMs: 20 }),
    );

    expect(refused).toMatchObject({ code: 'X_TEST_PUSH_NO_ACTIVE_WORKER' });
    const cause = String((refused as { cause: unknown }).cause);
    expect(cause).toContain('"http://nowhere.test" within 20ms');
    expect(cause).toContain('"http://app.test/" (deleted)');
    expect(cause).toContain('"http://app.test/drafts/" (activating)');
    expect(cause).toContain('"http://installing.test/" (no version)');
    expect(String((refused as { fix: unknown }).fix)).toContain(
      'deliverPush(session, { origin: "http://nowhere.test", data })',
    );
    expect(pushes(calls)).toEqual([]);
  });

  test('a browser that reported nothing says so', async () => {
    const { connection, calls } = fake();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 2_000 });
    await session.newTab();

    const refused = await refusal(
      deliverPush(session, { origin: ORIGIN, data: 'x', timeoutMs: 5 }),
    );

    expect(String((refused as { cause: unknown }).cause)).toContain('reported no registration');
    expect(pushes(calls)).toEqual([]);
  });

  test('no open tab, or an origin that is not one, is refused at once', async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 60_000 });

    const untabbed = await refusal(deliverPush(session, { origin: ORIGIN, data: 'x' }));
    expect(String((untabbed as { cause: unknown }).cause)).toContain('within 0ms');
    await session.newTab();
    const unparsed = await refusal(deliverPush(session, { origin: 'app.test', data: 'x' }));
    expect(unparsed).toMatchObject({ code: 'X_TEST_PUSH_NO_ACTIVE_WORKER' });
    expect(String((unparsed as { cause: unknown }).cause)).toContain('within 0ms');
    expect(pushes(calls)).toEqual([]);
  });

  test('a tab that refuses the domain is passed over; every tab refusing is that refusal', async () => {
    const { connection, calls } = fake({ serviceWorkers: MIXED });
    const closed = new Set(['tab-session']);
    const refusing: CdpConnection = {
      ...connection,
      send: (method, params, sessionId, deadlineMs) =>
        method === 'ServiceWorker.enable' && sessionId !== undefined && closed.has(sessionId)
          ? Promise.reject(new TypeError(`refused ${method} on ${sessionId}`))
          : connection.send(method, params, sessionId, deadlineMs),
    };
    const session = await cdpE2eSession({ connection: refusing, loadTimeoutMs: 500 });
    await session.newTab();

    const alone = await refusal(deliverPush(session, { origin: ORIGIN, data: 'x' }));
    expect(String(alone)).toContain('refused ServiceWorker.enable on tab-session');

    await session.newTab();
    await deliverPush(session, { origin: ORIGIN, data: 'x' });
    expect(pushes(calls).map((call) => call.sessionId)).toEqual(['tab-session-2']);
  });
});

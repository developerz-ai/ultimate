// The browser half over a fake connection: what attaches at which level and paused how, what a new
// tab waits for, and that the offline switch and init scripts reach targets attached LATER. The real
// browser run is `e2e/cdp-session.e2e.test.ts`; this is the part a fake can pin exactly.

import { describe, expect, test } from 'bun:test';
import type { CdpConnection } from '@ultimat3/scraping/cdp';
import { grantPermissions } from './cdp-e2e-permissions';
import { deliverPush } from './cdp-e2e-push';
import { cdpE2eSession } from './cdp-e2e-session';
import { type Call, confirming, fake } from './cdp-e2e-session-fake-fixture';
import { NETWORK_PROBE } from './cdp-network-probe';
import { OFFLINE_FIRST_SCRIPT, RESTORE_ONLINE } from './cdp-offline-script';
import { sessionPortOf } from './cdp-ports';

describe('cdpE2eSession', () => {
  test('attaches every target at browser level, PAUSED, so a worker is watched from byte one', async () => {
    const { connection, calls } = fake();
    await cdpE2eSession({ connection, loadTimeoutMs: 500 });

    const auto = calls.find((call) => call.method === 'Target.setAutoAttach');
    expect(auto?.sessionId).toBeUndefined();
    expect(auto?.params).toEqual({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  });

  test('a new tab is handed out only once attached, enabled and released', async () => {
    const { connection, calls } = fake();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });

    const tab = await session.newTab();

    expect(tab.targetId).toBe('tab-1');
    const onTab = calls.filter((call) => call.sessionId === 'tab-session').map((c) => c.method);
    expect(onTab).toEqual([
      'Network.enable',
      'Page.enable',
      'Runtime.enable',
      'Target.setAutoAttach',
      'Runtime.runIfWaitingForDebugger',
    ]);
  });

  test('a pinned Accept-Language reaches every target before it is released', async () => {
    const { connection, calls, emit, released } = fake();
    const session = await cdpE2eSession({
      connection,
      loadTimeoutMs: 500,
      acceptLanguage: 'es-co',
    });
    await session.newTab();
    emit('Target.attachedToTarget', {
      sessionId: 'worker-session',
      targetInfo: { type: 'shared_worker', targetId: 'w-1' },
    });
    await released('worker-session');

    for (const target of ['tab-session', 'worker-session']) {
      const on = calls.filter((call) => call.sessionId === target);
      const pin = on.findIndex((call) => call.method === 'Network.setExtraHTTPHeaders');
      expect(on[pin]?.params).toEqual({ headers: { 'accept-language': 'es-co' } });
      expect(pin).toBeLessThan(
        on.findIndex((call) => call.method === 'Runtime.runIfWaitingForDebugger'),
      );
    }
  });

  test('with nothing pinned no header is sent — the browser keeps its own', async () => {
    const { connection, calls } = fake();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    await session.newTab();
    expect(calls.some((call) => call.method === 'Network.setExtraHTTPHeaders')).toBe(false);
  });

  test('a paused target that answers nothing until released is still released at once', async () => {
    // The deadlock: configuration AWAITED before the release, on a target that serves no command
    // while it waits for a debugger. The SharedWorker stayed paused for the full call deadline,
    // and the shared gate page stalled on it — `offline-feed.e2e.test.ts` timing out in `x verify`.
    const { connection, calls, emit, released } = fake({ held: new Set(['worker-session']) });
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    await session.offline(true);

    emit('Target.attachedToTarget', {
      sessionId: 'worker-session',
      targetInfo: { type: 'shared_worker', targetId: 'w-1' },
      waitingForDebugger: true,
    });
    await released('worker-session');

    const onWorker = calls
      .filter((call) => call.sessionId === 'worker-session')
      .map((c) => c.method);
    // Still configured BEFORE the release in dispatch order, so its first request is watched.
    expect(onWorker).toEqual([
      'Network.enable',
      'Network.emulateNetworkConditions',
      'Runtime.runIfWaitingForDebugger',
    ]);
  });

  test('a worker attached while offline inherits the cut; init scripts reach later tabs', async () => {
    const { connection, calls, emit, released } = fake();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    await session.addInitScript('window.__init = true;');
    await session.offline(true);

    emit('Target.attachedToTarget', {
      sessionId: 'worker-session',
      targetInfo: { type: 'shared_worker', targetId: 'w-1' },
    });
    await session.newTab();
    await released('worker-session');

    const conditions = calls.filter(
      (call) => call.method === 'Network.emulateNetworkConditions' && call.params['offline'],
    );
    expect(conditions.map((call) => call.sessionId)).toContain('worker-session');
    const scripts = calls.filter((call) => call.method === 'Page.addScriptToEvaluateOnNewDocument');
    const sources = (source: string) =>
      scripts.filter((call) => call.params['source'] === source).map((call) => call.sessionId);
    expect(sources('window.__init = true;')).toEqual(['tab-session']);
    // A page attached while cut reads `navigator.onLine` false from its first script too.
    expect(sources(OFFLINE_FIRST_SCRIPT)).toEqual(['tab-session']);
  });

  // The refusal used to be swallowed AND the page dropped from the set: every later offline() then
  // skipped that tab's `navigator.onLine`, and the test after it read an online page as proof.
  test('a page whose restore is refused surfaces it, and is still switched the next time', async () => {
    const { connection, calls } = fake();
    let refuse = true;
    const flaky: CdpConnection = {
      ...connection,
      send(method, params, sessionId) {
        if (refuse && method === 'Page.removeScriptToEvaluateOnNewDocument') {
          return Promise.reject(new Error('Script not found'));
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          void connection.send(method, params, sessionId);
          return Promise.resolve({ result: { identifier: '1' } });
        }
        return connection.send(method, params, sessionId);
      },
    };
    const session = await cdpE2eSession({ connection: flaky, loadTimeoutMs: 500 });
    await session.newTab();
    await session.offline(true);

    const thrown: unknown = await session.offline(false).then(
      () => expect.unreachable('the refused restore vanished'),
      (error: unknown) => error,
    );
    expect((thrown as { code?: string }).code).toBe('X_CDP_CALL_FAILED');
    const restores = (): number =>
      calls.filter(
        (call) =>
          call.method === 'Runtime.evaluate' &&
          call.sessionId === 'tab-session' &&
          call.params['expression'] === RESTORE_ONLINE,
      ).length;
    expect(restores()).toBe(1);

    refuse = false;
    await session.offline(true);
    await session.offline(false);
    expect(restores()).toBe(2);
  });

  // #572: `offline(true)` resolved once the condition was SENT, and a `fetch` fired on the next line
  // raced the renderer applying it — on a slow runner the page was still online and the fetch got
  // through. The switch is thrown only once every page READS the state it was switched to.
  describe('offline() returns once every page reads the state it was switched to', () => {
    const confirmations = (calls: readonly Call[], session: string): number =>
      calls.filter(
        (call) =>
          call.method === 'Runtime.evaluate' &&
          call.sessionId === session &&
          confirming(call.params) !== undefined,
      ).length;

    /** Every task already queued has run: only a promise that is still WAITING is unsettled. */
    const drained = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

    test('a page that applies the cut late is waited for, both ways, asked ONCE each', async () => {
      const { connection, calls, asked, apply } = fake({ lag: 'on-apply' });
      const session = await cdpE2eSession({ connection, loadTimeoutMs: 2_000 });
      await session.newTab();
      await session.newTab();

      for (const online of [false, true]) {
        let returned = false;
        const switched = session.offline(!online).then(() => {
          returned = true;
        });
        await Promise.all([asked('tab-session'), asked('tab-session-2')]);
        apply('tab-session');
        await drained();
        // One page reads the state; the other has not applied it yet. Not done.
        expect({ online, returned }).toEqual({ online, returned: false });
        apply('tab-session-2');
        await switched;
      }
      // The page answers when it flips — asked once per switch, never read again and again.
      expect(confirmations(calls, 'tab-session')).toBe(2);
      expect(confirmations(calls, 'tab-session-2')).toBe(2);
    });

    test('a page mid-navigation is asked again in the document that replaces it', async () => {
      const { connection, calls } = fake({ navigating: new Set(['tab-session']) });
      const session = await cdpE2eSession({ connection, loadTimeoutMs: 2_000 });
      await session.newTab();

      await session.offline(true);
      expect(confirmations(calls, 'tab-session')).toBe(2);
    });

    test('a page that never reads the switched state is a bounded X_CDP_TIMEOUT naming it', async () => {
      const { connection, asked, apply } = fake({ lag: 'on-apply' });
      const session = await cdpE2eSession({ connection, loadTimeoutMs: 300 });
      await session.newTab();
      await session.newTab();

      const started = performance.now();
      const switching = session.offline(true);
      await asked('tab-session');
      apply('tab-session');
      const thrown: unknown = await switching.then(
        () => expect.unreachable('offline(true) resolved over a page that still reads online'),
        (error: unknown) => error,
      );
      expect((thrown as { code?: string }).code).toBe('X_CDP_TIMEOUT');
      const cause = (thrown as { cause?: string }).cause;
      expect(cause).toContain(
        'navigator.onLine === false and a request refused in page session tab-session-2',
      );
      expect(cause).not.toContain('tab-session,');
      expect(performance.now() - started).toBeLessThan(2_000);
    });

    // CI run 39223207154: the page read `navigator.onLine === false`, offline() returned, and the
    // test's next `fetch` still reached the server — the network service had not applied the cut.
    test('a page that reads the switch before its network enforces it is probed until it does', async () => {
      const { connection, calls } = fake({ netLag: 3 });
      const session = await cdpE2eSession({ connection, loadTimeoutMs: 2_000 });
      await session.newTab();
      const probes = (): number =>
        calls.filter(
          (call) =>
            call.method === 'Runtime.evaluate' && call.params['expression'] === NETWORK_PROBE,
        ).length;

      await session.offline(true);
      // Three probes still met the old network, the fourth was refused — and only then returned.
      expect(probes()).toBe(4);
      await session.offline(false);
      expect(probes()).toBe(8);
      // The probes are the switch's own traffic, never the app's.
      expect(session.requests()).toEqual([]);
    });

    test('a network that never enforces the cut is a bounded X_CDP_TIMEOUT naming the page', async () => {
      const { connection } = fake({ netLag: Number.POSITIVE_INFINITY });
      const session = await cdpE2eSession({ connection, loadTimeoutMs: 200 });
      await session.newTab();
      const thrown: unknown = await session.offline(true).then(
        () => expect.unreachable('offline(true) resolved while requests still reached the server'),
        (error: unknown) => error,
      );
      expect((thrown as { code?: string }).code).toBe('X_CDP_TIMEOUT');
      expect((thrown as { cause?: string }).cause).toContain(
        'a request refused in page session tab-session',
      );
    });

    test('workers are not asked: navigator.onLine is a page`s to report', async () => {
      const { connection, calls, emit, released } = fake();
      const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
      emit('Target.attachedToTarget', {
        sessionId: 'worker-session',
        targetInfo: { type: 'shared_worker', targetId: 'w-1' },
      });
      await released('worker-session');
      await session.offline(true);
      expect(confirmations(calls, 'worker-session')).toBe(0);
    });
  });

  test('every WebSocket and request the browser reports is logged, in order', async () => {
    const { connection, emit } = fake();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });

    emit('Network.webSocketCreated', { url: 'ws://app.test/_x/sync' });
    emit('Network.requestWillBeSent', { request: { method: 'POST', url: 'http://app.test/api' } });

    expect(session.sockets()).toEqual(['ws://app.test/_x/sync']);
    expect(session.requests()).toEqual(['POST http://app.test/api']);
  });

  // Each `send` was awaited bare, so one closed tab's dead session rejected the whole call and the
  // tabs after it never got the script — the case `offline()` already guarded.
  test('a closed tab does not stop an init script reaching the tabs still open', async () => {
    const { connection, calls } = fake();
    const dead = new Set<string>();
    const guarded: CdpConnection = {
      ...connection,
      send(method, params, sessionId) {
        if (sessionId !== undefined && dead.has(sessionId)) {
          // What a CDP session that has gone away answers: a refusal, for every call.
          return Promise.reject(new Error(`session ${sessionId} is closed`));
        }
        return connection.send(method, params, sessionId);
      },
    };
    const session = await cdpE2eSession({ connection: guarded, loadTimeoutMs: 500 });
    // Each `newTab()` returns once its tab is attached, enabled, released and published.
    await session.newTab();
    await session.newTab();
    dead.add('tab-session');

    await session.addInitScript('window.__late = true;');

    const reached = calls
      .filter((call) => call.params['source'] === 'window.__late = true;')
      .map((call) => call.sessionId);
    expect(reached).toEqual(['tab-session-2']);
  });
});

// One browser context per e2e FILE (`e2e-file-context.ts`): the session's defaults follow the
// context the run points it at, so a file's `newTab()`, cookie, permission and push land in its own
// profile — never in the first one, where the last file's sign-in still lives.
describe('the session’s default context', () => {
  /** A fake whose tabs are announced with the context they were created in, as Chrome does. */
  const contexts = () => {
    const base = fake({
      serviceWorkers: {
        registrations: [{ registrationId: '1', scopeURL: 'http://app.test/', isDeleted: false }],
        versions: [{ versionId: '11', registrationId: '1', status: 'activated' }],
      },
    });
    let tabs = 0;
    const connection: CdpConnection = {
      ...base.connection,
      send(method, params = {}, sessionId, deadlineMs) {
        if (method !== 'Target.createTarget') {
          return base.connection.send(method, params, sessionId, deadlineMs);
        }
        base.calls.push({ method, params, sessionId });
        tabs += 1;
        const targetId = `ctx-tab-${String(tabs)}`;
        const browserContextId = params['browserContextId'] ?? 'default';
        queueMicrotask(() =>
          base.emit('Target.attachedToTarget', {
            sessionId: `${targetId}-session`,
            targetInfo: { type: 'page', targetId, browserContextId },
          }),
        );
        return Promise.resolve({ result: { targetId } });
      },
    };
    return { ...base, connection };
  };
  const sent = (calls: readonly Call[], method: string) =>
    calls.filter((call) => call.method === method).map((call) => call.params);

  test('offline(false) on a network never cut sends nothing: the per-test reset is free', async () => {
    const { connection, calls } = fake();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    await session.newTab();
    const before = calls.length;

    await session.offline(false);

    expect(calls.slice(before).map((call) => call.method)).toEqual([]);
  });

  test('newTab and setCookie land in the context the run points the session at', async () => {
    const { connection, calls } = contexts();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    await session.newTab();
    await session.setCookie('http://app.test', 'a', '1');
    sessionPortOf(session, 'test').useContext('file-2');
    await session.newTab();
    await session.setCookie('http://app.test', 'b', '2');

    expect(sent(calls, 'Target.createTarget').map((p) => p['browserContextId'])).toEqual([
      undefined,
      'file-2',
    ]);
    expect(sent(calls, 'Storage.setCookies').map((p) => p['browserContextId'])).toEqual([
      undefined,
      'file-2',
    ]);
  });

  test('a switch still in flight holds every default until it lands', async () => {
    const { connection, calls } = contexts();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    const landing = Promise.withResolvers<string | undefined>();
    sessionPortOf(session, 'test').useContext(landing.promise);

    const cookie = session.setCookie('http://app.test', 'signed-in', 'ada');
    const tab = session.newTab();
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent(calls, 'Storage.setCookies')).toEqual([]);
    landing.resolve('file-3');
    await Promise.all([cookie, tab]);

    expect(sent(calls, 'Storage.setCookies')[0]?.['browserContextId']).toBe('file-3');
    expect(sent(calls, 'Target.createTarget')[0]?.['browserContextId']).toBe('file-3');
  });

  test('a switch that failed refuses the defaults with its own error, never the old profile', async () => {
    const { connection, calls } = contexts();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    sessionPortOf(session, 'test').useContext(Promise.reject(new TypeError('browser gone')));

    const refused: unknown = await session.newTab().catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(TypeError);
    expect(sent(calls, 'Target.createTarget')).toEqual([]);
  });

  test('grantPermissions and deliverPush default to that context’s profile and tab', async () => {
    const { connection, calls, reported } = contexts();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 2_000 });
    await session.newTab();
    sessionPortOf(session, 'test').useContext('file-2');
    await session.newTab();

    await grantPermissions(session, { origin: 'http://app.test', permissions: ['notifications'] });
    const delivered = deliverPush(session, { origin: 'http://app.test', data: 'hi' });
    await reported('ctx-tab-2-session');
    await delivered;

    expect(sent(calls, 'Browser.grantPermissions')[0]?.['browserContextId']).toBe('file-2');
    const enabled = calls.filter((call) => call.method === 'ServiceWorker.enable');
    expect(enabled.map((call) => call.sessionId)).toEqual(['ctx-tab-2-session']);
  });
});

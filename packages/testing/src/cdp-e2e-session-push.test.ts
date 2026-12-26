// `deliverPush` through the session's port while a file's context switch is in flight or refused:
// a push naming its own tab never waits on the switch, and one that does wait spends its budget
// from the call — the switch's wait included — never a fresh one after it.

import { describe, expect, spyOn, test } from 'bun:test';
import { CdpTimeoutError } from '@ultimat3/scraping/cdp';
import { deliverPush } from './cdp-e2e-push';
import { cdpE2eSession } from './cdp-e2e-session';
import { contexts } from './cdp-e2e-session-fake-fixture';
import { sessionPortOf } from './cdp-ports';

const ORIGIN = 'http://app.test';

describe('deliverPush beside a file’s context switch', () => {
  test('a push to an explicit live tab is delivered after a switch was refused', async () => {
    const { connection, calls, reported } = contexts();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 2_000 });
    const tab = await session.newTab();
    sessionPortOf(session, 'test').useContext(Promise.reject(new TypeError('browser gone')));

    const delivered = deliverPush(session, { origin: ORIGIN, data: 'hi', tab });
    await reported('ctx-tab-1-session');
    await delivered;

    const pushed = calls.filter((call) => call.method === 'ServiceWorker.deliverPushMessage');
    expect(pushed.map((call) => call.sessionId)).toEqual(['ctx-tab-1-session']);
  });

  test('a push waiting on the switch is refused at its own budget, counted from the call', async () => {
    const { connection, calls } = contexts();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 2_000 });
    // Open BEFORE the switch is held: had the refused push kept going once the switch landed, this
    // tab is where it would enable and push. Opened after, a continuation that ran first found no
    // tab, sent nothing, and the assertion below passed on a push that had never stopped (#1797).
    await session.newTab();
    const landing = Promise.withResolvers<string | undefined>();
    sessionPortOf(session, 'test').useContext(landing.promise);

    // The switch arms its timer during the call. Check the delay independently of the diagnostic.
    const timers = spyOn(globalThis, 'setTimeout');
    let refused: Promise<unknown>;
    try {
      refused = deliverPush(session, { origin: ORIGIN, data: 'late', timeoutMs: 30 }).then(
        () => 'sent',
        (error: unknown) => error,
      );
      expect(timers.mock.calls.map(([, delay]) => delay)).toEqual([30]);
    } finally {
      timers.mockRestore();
    }
    const outcome = await refused;
    if (!(outcome instanceof CdpTimeoutError)) {
      return expect.unreachable(`expected a CDP timeout, got ${String(outcome)}`);
    }
    expect(outcome.cause).toContain('deliverPush: the file’s browser context to open');
    expect(outcome.cause).toMatch(/did not answer inside 30ms$/);

    // The switch lands only now, long past the push's budget: the refused push sends nothing.
    landing.resolve(undefined);
    for (let turn = 0; turn < 20; turn += 1) await new Promise((tick) => setImmediate(tick));
    const sent = calls.map((call) => call.method);
    expect(sent).not.toContain('ServiceWorker.enable');
    expect(sent).not.toContain('ServiceWorker.deliverPushMessage');
  });
});

// `grantPermissions(session, …)` over the fake connection: one `Browser.grantPermissions` at browser
// level, for the origin and the names given, in the context given; a refusal is the call's. The real
// browser run is `cdp-e2e-push.e2e.test.ts`, where a granted notification is shown.

import { describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import type { CdpConnection } from '@ultimat3/scraping/cdp';
import { CdpCallFailedError } from '@ultimat3/scraping/cdp';
import type { E2eContext } from './cdp-e2e-context';
import { grantPermissions } from './cdp-e2e-permissions';
import type { E2eSession } from './cdp-e2e-session';
import { cdpE2eSession } from './cdp-e2e-session';
import { type Call, fake } from './cdp-e2e-session-fake-fixture';

const grants = (calls: readonly Call[]): Call[] =>
  calls.filter((call) => call.method === 'Browser.grantPermissions');

const codeOf = (pending: Promise<void>): Promise<string> =>
  pending.then(
    () => 'granted',
    (error: unknown) => (isUltimateError(error) ? error.code : String(error)),
  );

describe('grantPermissions', () => {
  test('grants the names to the origin, browser-wide, in the first profile', async () => {
    const { connection, calls } = fake();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });

    await grantPermissions(session, {
      origin: 'http://app.test',
      permissions: ['notifications', 'geolocation'],
    });

    expect(grants(calls)).toEqual([
      {
        method: 'Browser.grantPermissions',
        params: { origin: 'http://app.test', permissions: ['notifications', 'geolocation'] },
        sessionId: undefined,
      },
    ]);
  });

  test('a context given is the profile granted in', async () => {
    const { connection, calls } = fake();
    const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
    const context = { id: 'ctx-1' } as E2eContext;

    await grantPermissions(session, {
      origin: 'http://app.test',
      permissions: ['notifications'],
      context,
    });

    expect(grants(calls).map((call) => call.params)).toEqual([
      { origin: 'http://app.test', permissions: ['notifications'], browserContextId: 'ctx-1' },
    ]);
  });

  test("the browser's refusal is the call's", async () => {
    const { connection } = fake();
    const refusing: CdpConnection = {
      ...connection,
      send: (method, params, sessionId, deadlineMs) =>
        method === 'Browser.grantPermissions'
          ? Promise.reject(new CdpCallFailedError({ method, detail: 'Unknown permission type' }))
          : connection.send(method, params, sessionId, deadlineMs),
    };
    const session = await cdpE2eSession({ connection: refusing, loadTimeoutMs: 500 });

    expect(
      await codeOf(grantPermissions(session, { origin: 'http://app.test', permissions: ['nope'] })),
    ).toBe('X_CDP_CALL_FAILED');
  });

  test('a session the harness did not build rejects through the promise', async () => {
    const pending = grantPermissions({} as E2eSession, {
      origin: 'http://app.test',
      permissions: ['notifications'],
    });
    expect(await codeOf(pending)).toBe('X_TEST_FIXTURE_UNAVAILABLE');
  });
});

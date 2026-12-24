// `close()` on a tab whose browser already went away: closing it is cleanup, never a second failure
// that masks the test's own. Driven over a REAL `cdpConnect` to a local WebSocket server standing in
// for the browser, so the refusal is the one the connection itself raises once its socket closed.

import { afterEach, describe, expect, test } from 'bun:test';
import type { CdpConnection } from '@ultimat3/scraping/cdp';
import { CdpCallFailedError, cdpConnect } from '@ultimat3/scraping/cdp';
import { cdpE2eTab } from './cdp-e2e-page';

type Browser = ReturnType<typeof Bun.serve>;
let browser: Browser | undefined;

afterEach(async () => {
  await browser?.stop(true);
  browser = undefined;
});

/** A browser that answers each call with `answer(method)`: a result, or a CDP error frame. */
const serveBrowser = (answer: (method: string) => Record<string, unknown>): Browser =>
  Bun.serve({
    port: 0,
    fetch: (request, server) =>
      server.upgrade(request, { data: undefined })
        ? undefined
        : new Response('not a socket', { status: 400 }),
    websocket: {
      message(socket, raw) {
        const frame = JSON.parse(String(raw)) as { id: number; method: string };
        socket.send(JSON.stringify({ id: frame.id, ...answer(frame.method) }));
      },
    },
  });

const tabOver = (connection: CdpConnection, closed: string[]) =>
  cdpE2eTab({
    connection,
    sessionId: 'session-1',
    targetId: 'target-1',
    loadTimeoutMs: 1_000,
    offline: () => Promise.resolve(),
    audit: {
      navigated: () => Promise.resolve(),
      used: () => undefined,
      closed: () => closed.push('closed'),
    },
  });

describe('cdpE2eTab · close()', () => {
  test('a browser that died first: close() resolves, and the audit still hears it', async () => {
    browser = serveBrowser(() => ({ result: {} }));
    const connection = await cdpConnect({
      endpoint: `ws://127.0.0.1:${browser.port}`,
      timeoutMs: 1_000,
    });
    const closed: string[] = [];
    const tab = tabOver(connection, closed);

    // The browser goes away on its own: the server drops every socket, as a crashed Chrome does.
    await browser.stop(true);
    // The refusal under test is the connection's own, so wait until it really knows.
    const refused = await connection.send('Browser.getVersion').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(CdpCallFailedError);

    await tab.close();
    expect(closed).toEqual(['closed']);
  });

  test('any other refusal of Target.closeTarget is still a fault, and the audit is not told', async () => {
    browser = serveBrowser((method) =>
      method === 'Target.closeTarget'
        ? { error: { code: -32602, message: 'No target with given id found' } }
        : { result: {} },
    );
    const connection = await cdpConnect({
      endpoint: `ws://127.0.0.1:${browser.port}`,
      timeoutMs: 1_000,
    });
    const closed: string[] = [];

    const thrown = await tabOver(connection, closed)
      .close()
      .catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(CdpCallFailedError);
    expect((thrown as CdpCallFailedError).cause).toContain('No target with given id found');
    expect(closed).toEqual([]);
    connection.close();
  });
});

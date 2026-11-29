// No CDP byte crosses Bun's WebSocket client (#1410): an attached browser is driven over this
// package's own socket (`cdp-socket.ts`), handed to the launcher as `connect({ transport })`, and a
// launched one over Chrome's pipe. The socket's own behaviour is `cdp-socket.test.ts`.

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock, structuredLogger } from '@ultimat3/core';
import { fakeCdpLauncher } from './cdp-fake-fixture';
import type { CdpLauncherLike } from './cdp-port';
import type { CdpSocketTransport } from './cdp-socket';
import type { SessionInit } from './driver';
import { localBrowser, remoteBrowser } from './driver-cdp';

const TOKEN = 'tok_live_0a9b8c7d6e5f';

const init = (): SessionInit => ({
  name: 'orders',
  logger: structuredLogger({ writer: () => undefined }),
  rules: { allowHosts: ['shop.test'] },
  clock: frozenClock(),
  timeoutMs: 1_000,
});

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** A loopback WebSocket server answering every message with `reply`, or refusing the upgrade. */
const browserEndpoint = (refuse: boolean): string => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, bun) =>
      !refuse && bun.upgrade(request) ? undefined : new Response('no', { status: 401 }),
    websocket: {
      message(ws, message) {
        ws.send(`{"id":1,"result":{"heard":${String(message)}}}`);
      },
    },
  });
  stops.push(() => server.stop(true));
  return `ws://127.0.0.1:${String(server.port)}/devtools/browser/abc?token=${TOKEN}`;
};

const transportOf = (options: Record<string, unknown>): CdpSocketTransport => {
  const transport = options['transport'] as CdpSocketTransport | undefined;
  if (transport === undefined) return expect.unreachable('connect() was handed no transport');
  return transport;
};

/** What puppeteer's `connect({ transport })` does first: speak, and wait for the answer. */
const firstAnswer = (transport: CdpSocketTransport): Promise<string> =>
  new Promise((resolve, reject) => {
    transport.onmessage = resolve;
    // puppeteer's own words when the transport closes under a pending call.
    transport.onclose = () => reject(new Error('Protocol error: Connection closed.'));
    transport.send('{"id":1,"method":"Target.getBrowserContexts"}');
  });

describe('unit · an attached browser is driven over the package socket, never Bun WebSocket', () => {
  test('connect() gets a transport to the cdpUrl and no browserWSEndpoint to dial itself', async () => {
    const cdpUrl = browserEndpoint(false);
    const fake = fakeCdpLauncher({ url: 'https://shop.test/', html: '<p>hi</p>' });
    const handed: Record<string, unknown>[] = [];
    let answer = '';
    const launcher: CdpLauncherLike = {
      connect: async (options) => {
        handed.push(options);
        const transport = transportOf(options);
        answer = await firstAnswer(transport);
        transport.close();
        return fake.browser;
      },
    };
    const session = await remoteBrowser({ launcher, cdpUrl }).open(init());
    await session.close();
    expect(handed[0]?.['browserWSEndpoint']).toBeUndefined();
    expect(answer).toBe(
      '{"id":1,"result":{"heard":{"id":1,"method":"Target.getBrowserContexts"}}}',
    );
  });

  test('a refused upgrade is X_SCRAPE_CDP_ATTACH_FAILED naming the 401, not "Connection closed"', async () => {
    const cdpUrl = browserEndpoint(true);
    const launcher: CdpLauncherLike = {
      connect: async (options) => {
        await firstAnswer(transportOf(options));
        return expect.unreachable('a refused upgrade answered');
      },
    };
    let thrown: { code?: string; cause?: string } = {};
    try {
      await remoteBrowser({ launcher, cdpUrl }).open(init());
    } catch (caught) {
      thrown = caught as typeof thrown;
    }
    expect(thrown.code).toBe('X_SCRAPE_CDP_ATTACH_FAILED');
    expect(thrown.cause).toContain('401');
    expect(JSON.stringify(thrown)).not.toContain(TOKEN);
  });
});

describe('unit · a launched browser is driven over its pipe', () => {
  test('launch() is asked for pipe: true', async () => {
    const fake = fakeCdpLauncher({ url: 'https://shop.test/', html: '<p>hi</p>' });
    const asked: Record<string, unknown>[] = [];
    const launcher: CdpLauncherLike = {
      launch: (options) => {
        asked.push(options);
        return Promise.resolve(fake.browser);
      },
    };
    const session = await localBrowser({ launcher }).open(init());
    await session.close();
    expect(asked[0]?.['pipe']).toBe(true);
  });
});

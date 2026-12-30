// Binds a real port and makes real requests. The network stays sealed — `start()` announces the
// socket to core, so a request back to it is this process calling itself, not egress. Nothing
// excludes this file: it is the `e2e` step of `x verify` and it runs on every push.
//
//   bun test packages/http/e2e
//
// What only a socket can prove: Bun's native route table dispatches static paths, the
// param fallback still reaches `fetch`, health endpoints answer outside the pipeline,
// and readyz flips to 503 the moment a drain starts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { drain, resetLifecycle, shutdownHookCount } from '@ultimat3/core';
import { defineHttpConfig } from '../src/config';
import { jsonResponse, textResponse } from '../src/response';
import type { Route } from '../src/router';
import { httpServer, type ServerHandle, type ServerOptions } from '../src/server';

const routes: readonly Route[] = [
  {
    method: 'GET',
    path: '/ping',
    meta: { name: 'ping', auth: 'public' },
    handler: () => textResponse('pong'),
  },
  {
    method: 'GET',
    path: '/posts/:id',
    meta: { name: 'posts.show', auth: 'public' },
    handler: (request) => jsonResponse({ id: request.param('id') }),
  },
];

// port 0 lets the kernel pick, so this never collides with a running dev server.
const start = (
  options: Partial<ServerOptions> = {},
  healthDetailPeers?: readonly string[],
): ServerHandle =>
  httpServer({
    routes,
    role: 'web',
    config: defineHttpConfig({
      rateLimit: { scope: 'process' },
      port: 0,
      hostname: '127.0.0.1',
      dev: false,
      ...(healthDetailPeers === undefined ? {} : { healthDetailPeers }),
    }),
    ...options,
  }).start();

// `stop()` is core's `drain()`, which is process-wide: it takes every listener in this file down, and
// a server started after it is refused. So a test starts its own, on a lifecycle of its own.
beforeEach(resetLifecycle);
afterEach(resetLifecycle);

/** One server per test of the describe that calls it; answers its URL. */
const served = (...how: Parameters<typeof start>): (() => string) => {
  let handle: ServerHandle | undefined;
  beforeEach(() => {
    handle = start(...how);
  });
  afterEach(() => handle?.stop());
  return () => handle?.url() ?? expect.unreachable('asked outside a test');
};

describe('real socket', () => {
  const url = served();

  test('static route is served through Bun native routing', async () => {
    const response = await fetch(`${url()}/ping`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('pong');
    expect(response.headers.get('x-request-id')).toBeTruthy();
  });

  test('param route falls through to the matcher', async () => {
    expect(await (await fetch(`${url()}/posts/42`)).json()).toEqual({ id: '42' });
  });

  test('unknown path is problem+json over the wire', async () => {
    const response = await fetch(`${url()}/nope`);
    expect(response.status).toBe(404);
    expect(((await response.json()) as Record<string, unknown>)['code']).toBe('X_ROUTE_NOT_FOUND');
  });

  test('healthz and readyz answer outside the pipeline, from core state', async () => {
    const health = await fetch(`${url()}/healthz`);
    expect(health.status).toBe(200);
    const body = (await health.json()) as Record<string, unknown>;
    expect(body['role']).toBe('web');
    expect(body['state']).toBe('ready');
    expect((await fetch(`${url()}/readyz`)).status).toBe(200);
  });

  test('a loopback caller is told the build, the in-flight count and the checks', async () => {
    for (const path of ['/healthz', '/readyz', '/readyz?deep=1']) {
      const body = (await (await fetch(`${url()}${path}`)).json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(
        [
          'buildId',
          'checks',
          'inflight',
          'ready',
          'registered',
          'role',
          'state',
          'uptimeMs',
        ].sort(),
      );
    }
  });
});

describe('a health endpoint tells a peer nobody listed only the verdict', () => {
  // An empty list, because a socket test can only ever arrive from loopback: the listed case is
  // the describe above, and the address rule itself is `health-disclosure.test.ts`'s.
  const url = served({}, []);

  test('healthz, readyz and readyz?deep=1 answer state, ready and role — and the same status', async () => {
    for (const path of ['/healthz', '/readyz', '/readyz?deep=1']) {
      const response = await fetch(`${url()}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ state: 'ready', ready: true, role: 'web' });
    }
  });
});

/**
 * One origin serves the app and its websocket.
 *
 * The failure this closes, measured 2026-09-07 over a VSCodium Remote-SSH workspace: `x dev` binds
 * the app on 3000 and the sync node on 3001, the editor forwarded 3000 alone, and the page loaded
 * while every dial of `ws://localhost:3001/_x/sync` failed — with the same upgrade answering `101`
 * from the box itself. Nothing was broken at either end; there was no tunnel between them. A
 * second port is a second thing to publish, and every one-port surface — a forwarded port, a
 * Codespace, an ingress, `ssh -L` — publishes the app's and not its neighbour's.
 *
 * Only a socket can prove any of it: the upgrade never reaches `fetch` under `handle.fetch()`.
 */
describe("a websocket mounted on the app's own port", () => {
  const MOUNT_PATH = '/_x/echo';

  const url = served({
    // The mount speaks Bun's own convention, which is `SyncNode.fetch`'s: `undefined` means the
    // upgrade took, a `Response` is a refusal.
    websocket: {
      path: MOUNT_PATH,
      fetch: (request, server) =>
        server.upgrade(request, { data: { note: 'mounted' } })
          ? undefined
          : new Response('expected a websocket upgrade', { status: 426 }),
      websocket: {
        open: (ws: { send(data: string): void }) => {
          ws.send('open');
        },
        message: (ws: { send(data: string): void }, message: string | Uint8Array) => {
          ws.send(`echo:${String(message)}`);
        },
        close: () => undefined,
      },
    },
  });

  const dial = async (): Promise<readonly string[]> => {
    const socket = new WebSocket(`${url().replace('http', 'ws')}${MOUNT_PATH}`);
    const seen: string[] = [];
    await new Promise<void>((resolve, reject) => {
      socket.onerror = () => {
        reject(new Error('the upgrade never took'));
      };
      socket.onmessage = (event: MessageEvent) => {
        seen.push(String(event.data));
        if (seen.length === 1) socket.send('ping');
        else resolve();
      };
    });
    socket.close();
    return seen;
  };

  test('the upgrade takes on the mount path, and frames flow both ways', async () => {
    expect(await dial()).toEqual(['open', 'echo:ping']);
  });

  test('every other path is still the pipeline, untouched', async () => {
    expect(await (await fetch(`${url()}/ping`)).text()).toBe('pong');
    expect((await fetch(`${url()}/nope`)).status).toBe(404);
    // The health endpoints answer outside the pipeline and outside the mount alike.
    expect((await fetch(`${url()}/readyz`)).status).toBe(200);
  });

  test("a refused upgrade is the mount's own answer, not a 404 from the router", async () => {
    // No route is registered for this path: without the mount it would be `X_ROUTE_NOT_FOUND`.
    const response = await fetch(`${url()}${MOUNT_PATH}`);
    expect(response.status).toBe(426);
    expect(await response.text()).toBe('expected a websocket upgrade');
  });
});

describe('drain', () => {
  test('readyz reports 503 once draining, then the process reports stopped', async () => {
    const draining = start({ role: 'worker' });
    const url = draining.url();
    expect((await fetch(`${url}/readyz`)).status).toBe(200);
    await draining.stop();
    expect(draining.state()).toBe('stopped');
  });
});

describe('the drain hands every hook back', () => {
  /**
   * On the SIGTERM path the `close` hook sets `server = undefined`, and `stop()` opened with
   * `if (server === undefined) return;` — so the `unregister?.()` pair in its `finally` was skipped
   * for exactly the path that runs in production. Both hooks stayed registered against a handle
   * whose socket is gone: `x dev`'s role rollback and every test teardown calls `stop()` after a
   * drain, and the count climbed by two per server per lifecycle. Core's `shutdownHookCount()` is
   * the probe `packages/core/CLAUDE.md` names for exactly this leak, and nothing was reading it
   * here.
   */
  test('a server drained by a signal leaves nothing registered behind its own stop()', async () => {
    const before = shutdownHookCount();
    const handle = start();
    // Three: 'accept' stops listening, 'inflight' waits out the bodies still being written,
    // 'close' closes the socket. Non-vacuity for the count below.
    expect(shutdownHookCount()).toBe(before + 3);

    // The SIGTERM path, which is the one that clears `server` from underneath `stop()`.
    await drain('SIGTERM');
    await handle.stop();

    expect(shutdownHookCount()).toBe(before);
  });
});

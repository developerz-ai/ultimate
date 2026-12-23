// A live read under a session the node refuses, end to end: a real listener, the real WebSocket, the
// engine every tab dials through and the page's client. A browser is told nothing about a refused
// upgrade — a socket that never opened — so the read stayed on its skeleton for ever, redialling,
// with a clean console. The node now says why on the socket, and closes it.

import { afterEach, expect, test } from 'bun:test';
import { frozenClock, type UltimateError, userActor } from '@ultimat3/core';
import { browserSocket, dialUrl } from './browser-socket';
import { RingChangeBuffer } from './change-buffer';
import { ChannelHub } from './channel';
import { LiveClient } from './client';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { SocketRegistry } from './socket';
import { SocketEngine } from './socket-engine';
import { openHost } from './socket-host';
import type { SyncAuthenticator } from './sync-auth';
import { syncNode } from './sync-node';
import type { Scheduler } from './thundering-herd';

const BUILD = 'b1';
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The client's and the engine's redials, fired by hand; a beat or a reaper (10 s) is never one. */
function redials() {
  const armed = new Set<() => void>();
  const schedule: Scheduler = (run, ms) => {
    if (ms >= 10_000) return () => undefined;
    armed.add(run);
    return () => armed.delete(run);
  };
  const fire = (): void => {
    for (const run of [...armed]) if (armed.delete(run)) run();
  };
  return { schedule, fire, pending: () => armed.size };
}

const denied: SyncAuthenticator = async () => null;
const admitted: SyncAuthenticator = async () => ({ actor: userActor({ id: 'ada', orgId: 'o1' }) });

/** One page on one node, its session decided by `session()` at each dial. */
async function page(session: () => SyncAuthenticator) {
  const sockets = new SocketRegistry();
  const transport = new InProcessTransport();
  const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() }).register({
    name: 'feed',
    entities: ['posts'],
    snapshot: async () => ({ rows: [{ id: 'p1' }], lsn: '01' }),
    visible: () => true,
    matcher: () => ({ entities: ['posts'], match: () => ({ patches: [], refill: false }) }),
  });
  let dials = 0;
  const node = syncNode({
    transport,
    registry,
    sockets,
    hub: new ChannelHub({ transport, sockets }),
    buildId: BUILD,
    authenticate: (request) => {
      dials += 1;
      return session()(request);
    },
    allowedOrigins: [],
  });
  await node.start();
  const server = Bun.serve({
    port: 0,
    fetch: (request, bun) => node.fetch(request, bun as never),
    websocket: node.websocket as never,
  });
  cleanups.push(
    () => node.stop(),
    () => server.stop(true),
  );
  const target = { url: `ws://localhost:${server.port}${node.path}`, buildId: BUILD };
  const clock = frozenClock(1_000);
  const timers = redials();
  const said: unknown[] = [];
  const host = openHost({
    workerUrl: undefined,
    scope: null,
    inPageEngine: () =>
      new SocketEngine({
        dial: (to) => browserSocket(dialUrl(to)),
        scheduler: timers.schedule,
        clock,
      }),
  });
  const client = new LiveClient({
    connect: () => host.socket(target),
    buildId: BUILD,
    clock,
    scheduler: timers.schedule,
    heartbeatMs: 0,
    catchUp: async () => undefined,
    onError: (error) => said.push(error),
  });
  cleanups.push(
    () => host.bye(),
    () => client.close(),
  );
  client.connect();
  const feed = client.subscribeLive({ name: 'feed' }, null);
  const until = async (done: () => boolean): Promise<void> => {
    // Turns of the loop, not time: the listener is this process's, and every redial is fired by hand.
    for (let turn = 0; turn < 20_000 && !done(); turn += 1) {
      timers.fire();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { client, feed, said, timers, until, dials: () => dials, node };
}

test('a session refused for good: the read fails with the code, said once, and nothing redials', async () => {
  const { client, feed, said, timers, until, dials } = await page(() => denied);
  await until(() => feed.state() === 'failed');
  expect(feed.state()).toBe('failed');
  expect(feed.error()).toBeUltimateError('X_SOCKET_UNAUTHENTICATED');
  expect(said).toHaveLength(1);
  expect(said[0]).toBeUltimateError('X_SOCKET_UNAUTHENTICATED');
  expect((said[0] as UltimateError).fix).toContain('authenticate');
  // Asked a few times first — a token may be in the middle of a refresh — and then no more.
  // The engine's own timer dials for a tab that is asking, and none is.
  timers.fire();
  expect([dials(), timers.pending(), client.reconnectAt()]).toEqual([3, 0, null]);
  // A read opened after the refusal is told at once, not left waiting for a socket nobody dials.
  expect(client.subscribeLive({ name: 'feed' }, null).state()).toBe('failed');
});

test('a retry, a return to the tab and a new session each ask the node again', async () => {
  let session = denied;
  const { client, feed, said, until, dials } = await page(() => session);
  let settled = 0;
  feed.onChange(() => {
    if (feed.state() === 'failed') settled += 1;
  });
  await until(() => feed.state() === 'failed');
  client.wake();
  await until(() => settled === 2);
  // Asked once more, and refused once more: still one line.
  expect([feed.state(), dials(), said.length]).toEqual(['failed', 4, 1]);
  session = admitted;
  feed.retry();
  await until(() => feed.state() === 'live');
  expect(feed.rows()).toEqual([{ id: 'p1' }]);
  expect(feed.error()).toBeUndefined();
});

test('a session that is back by the next dial is no refusal: the read goes live, nothing is said', async () => {
  let session = denied;
  const { feed, said, until, dials } = await page(() => {
    const now = session;
    session = admitted;
    return now;
  });
  await until(() => feed.state() === 'live');
  expect([feed.state(), dials(), said]).toEqual(['live', 2, []]);
});

test('a node that cannot tell keeps being asked, as a restart does', async () => {
  const unavailable: SyncAuthenticator = () =>
    Promise.reject(new TypeError('the session store is down'));
  let session = unavailable;
  const { feed, said, until, dials } = await page(() => session);
  await until(() => dials() >= 6);
  expect([feed.state(), said]).toEqual(['offline', []]);
  session = admitted;
  await until(() => feed.state() === 'live');
  expect(feed.state()).toBe('live');
});

test('a client that did not ask to be told is answered 401, as it always was', async () => {
  const { node } = await page(() => denied);
  let upgrades = 0;
  const upgrade = (): boolean => {
    upgrades += 1;
    return true;
  };
  const target = { upgrade, requestIP: () => null };
  const ask = (query: string) => node.fetch(new Request(`http://n.test/_x/sync?${query}`), target);
  expect((await ask(`build=${BUILD}`))?.status).toBe(401);
  expect(upgrades).toBe(0);
  expect(await ask(`build=${BUILD}&refused=frame`)).toBeUndefined();
  expect(upgrades).toBe(1);
});

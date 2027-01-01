// A client told "see the node log for the cause" needs a line in the node log. Every failure these
// surfaces answer for was handed to `reportError` alone, whose contract is that the caller has
// already logged it and whose default reporter is a no-op: with no monitor installed, a token
// service that was down refused every socket and left no trace anywhere.

import { afterEach, beforeEach, describe, expect, jest, type Mock, spyOn, test } from 'bun:test';
import { frozenClock, InternalError, logger, userActor } from '@ultimat3/core';
import { RingChangeBuffer } from './change-buffer';
import { ChannelHub } from './channel';
import { deviceAgent } from './device-agent';
import {
  deviceActor,
  fakeWs,
  manualScheduler,
  ORG_A,
  testClock,
  upgradeRequest,
  upgradeTarget,
} from './device-fixture';
import { DeviceHooks } from './device-hooks';
import { DeviceHost } from './device-host';
import { answerDeviceUpgrade, type DeviceUpgradeDeps } from './device-upgrade';
import { TransportUnavailableError } from './errors';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { PrincipalSockets } from './principal-sockets';
import { SocketRegistry } from './socket';
import { type SyncWs, syncNode, type WsData } from './sync-node';
import { handleUpgrade, type UpgradeDeps } from './sync-upgrade';
import { AcceptBudget } from './thundering-herd';

const CAUSE = 'the token service refused the connection';
const down = (): InternalError => new InternalError({ cause: CAUSE, fix: 'x doctor --json' });
const SECRET = 'tok-secret-9f2c';
const REAUTH_MS = 5_000;

let error: Mock<typeof logger.error>;
let info: Mock<typeof logger.info>;
beforeEach(() => {
  error = spyOn(logger, 'error').mockImplementation(() => undefined);
  info = spyOn(logger, 'info').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.useRealTimers();
  error.mockRestore();
  info.mockRestore();
});

/** Every error line written for `operation`, as an operator reads it. */
const linesOf = (operation: string) =>
  error.mock.calls.filter(([message]) => message === `${operation} failed`).map(([, at]) => at);

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
};

describe('a 503 that says "see the node log" has a line in the node log', () => {
  test('sync.authenticate: one line per cause with its code, and one when it works again', async () => {
    let answer: () => Promise<null> = () => Promise.reject(down());
    const deps: UpgradeDeps = {
      path: '/_x/sync',
      buildId: 'b1',
      maxConnections: 10,
      accept: new AcceptBudget({ perSecond: 100, burst: 100, clock: frozenClock(0) }),
      rng: () => 0.5,
      ready: () => true,
      socketCount: () => 0,
      newSocketId: () => 's1',
      healthDetailPeers: [],
      authenticate: () => answer(),
      onGranted: () => undefined,
      onUngranted: () => undefined,
    };
    const dial = async (): Promise<number | undefined> => {
      const headers = { cookie: `session=${SECRET}` };
      const request = new Request('http://node/_x/sync', { headers });
      const server = { upgrade: () => true, requestIP: () => null };
      // A fresh `deps` per dial, as the node builds one per request.
      return (await handleUpgrade({ ...deps }, request, server))?.status;
    };

    // A token service down under a reconnect herd is ONE fact, not a line per socket.
    expect([await dial(), await dial(), await dial()]).toEqual([503, 503, 503]);
    expect(linesOf('sync.authenticate')).toEqual([
      expect.objectContaining({ code: 'X_INTERNAL', cause: CAUSE }),
    ]);
    expect(JSON.stringify(error.mock.calls)).not.toContain(SECRET);

    answer = () => Promise.resolve(null);
    expect(await dial()).toBe(401);
    expect(info).toHaveBeenCalledWith('sync.authenticate recovered', { failures: 3 });

    // The next outage is said again.
    answer = () => Promise.reject(down());
    await dial();
    expect(linesOf('sync.authenticate')).toHaveLength(2);
  });

  test('device.resolve_token: the same, and never the token', async () => {
    const clock = testClock();
    let failing = true;
    const deps: DeviceUpgradeDeps = {
      path: '/link',
      allowedOrigins: [],
      resolveToken: () => {
        if (failing) throw down();
        return null;
      },
      accept: new AcceptBudget({ perSecond: 100, burst: 100, clock }),
      principals: new PrincipalSockets(2),
      rng: () => 0.5,
      clock,
      schedule: manualScheduler(clock).schedule,
      authDeadlineMs: 5_000,
      maxPendingUpgrades: 2,
      accepting: () => true,
      newSocketId: () => 's1',
      parked: { count: 0 },
    };
    const target = upgradeTarget({ open: () => undefined, close: () => undefined });
    const dial = () => answerDeviceUpgrade(deps, upgradeRequest('/link', SECRET), target);

    expect([(await dial())?.status, (await dial())?.status]).toEqual([503, 503]);
    expect(linesOf('device.resolve_token')).toEqual([
      expect.objectContaining({ code: 'X_INTERNAL', cause: CAUSE }),
    ]);
    expect(JSON.stringify(error.mock.calls)).not.toContain(SECRET);

    failing = false;
    expect((await dial())?.status).toBe(401);
    expect(info).toHaveBeenCalledWith('device.resolve_token recovered', { failures: 2 });
  });
});

describe('what a node reports, it logs', () => {
  test('sync.frame: a frame this node failed to answer', async () => {
    const sockets = new SocketRegistry();
    const transport = new InProcessTransport();
    const hub = new ChannelHub({ transport, sockets });
    const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
    const node = syncNode({ hub, registry, transport, buildId: 'b1', sockets });
    await node.start();
    const refused = spyOn(registry, 'subscribe').mockImplementation(() => Promise.reject(down()));
    const sent: string[] = [];
    const ws = {
      data: { socketId: 's1', clientBuildId: 'b1' } satisfies WsData,
      send: (raw: string) => sent.push(raw),
      close: () => undefined,
      subscribe: () => undefined,
      unsubscribe: () => undefined,
      getBufferedAmount: () => 0,
    } as unknown as SyncWs;
    node.websocket.open(ws);
    node.websocket.message(
      ws,
      JSON.stringify({
        type: 'subscribe',
        v: 3,
        op: 'add',
        sid: 'sid-1',
        target: { kind: 'query', qid: 'feed', input: {}, cursor: null },
      }),
    );
    for (let turn = 0; turn < 50 && sent.length === 0; turn += 1) await flush();

    expect(linesOf('sync.frame')).toEqual([
      expect.objectContaining({ code: 'X_INTERNAL', cause: CAUSE, socketId: 's1' }),
    ]);
    refused.mockRestore();
    await node.stop();
  });

  test('sync.reauthenticate: a refresh that fails is said once per cause, not once per socket', async () => {
    // The node re-authenticates on an interval: moved a pass at a time, never waited for.
    jest.useFakeTimers();
    const clock = frozenClock(1_000);
    const sockets = new SocketRegistry({ clock });
    const transport = new InProcessTransport();
    const hub = new ChannelHub({ transport, sockets });
    const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
    let failing = true;
    let refreshes = 0;
    let ids = 0;
    const node = syncNode({
      hub,
      registry,
      transport,
      buildId: 'b1',
      sockets,
      clock,
      reauthenticateIntervalMs: REAUTH_MS,
      authenticate: async () => ({
        actor: userActor({ id: `u${ids++}` }),
        expiresAt: 1_000,
        refresh: () => {
          refreshes += 1;
          return failing
            ? Promise.reject(down())
            : Promise.resolve({ actor: userActor({ id: 'u' }), expiresAt: 9_000_000 });
        },
      }),
    });
    await node.start();
    const server = {
      requestIP: () => null,
      upgrade: (_request: Request, options: { data: WsData }) => {
        node.websocket.open({
          data: options.data,
          send: () => 1,
          close: () => undefined,
          subscribe: () => undefined,
          unsubscribe: () => undefined,
          getBufferedAmount: () => 0,
        } as unknown as SyncWs);
        return true;
      },
    };
    for (let n = 0; n < 3; n += 1) await node.fetch(new Request('http://node/_x/sync'), server);
    const recovered = () =>
      info.mock.calls.filter(([message]) => message === 'sync.reauthenticate recovered');
    /** One re-authentication interval, and the refreshes it starts settled. */
    const pass = async (): Promise<void> => {
      jest.advanceTimersByTime(REAUTH_MS);
      await flush();
    };
    // Three passes over three sockets, every refresh refused.
    for (let n = 0; n < 3; n += 1) await pass();
    expect(refreshes).toBe(9);
    expect(linesOf('sync.reauthenticate')).toEqual([
      expect.objectContaining({ code: 'X_INTERNAL', cause: CAUSE }),
    ]);
    expect(recovered()).toEqual([]);
    failing = false;
    await pass();
    expect(recovered()).toHaveLength(1);
    await node.stop();
  });

  test('a device host: an onFrame that throws, its hooks, and a bus that is away — thinned', async () => {
    const clock = testClock();
    const away = new TransportUnavailableError({ transport: 'nats', reason: 'it is away' });
    const refuse = (): Promise<void> => Promise.reject(away);
    const host = new DeviceHost({
      path: '/link',
      heartbeatMs: 10_000,
      finishExpiredMs: 0,
      onFrame: () => Promise.reject(down()),
      bus: { register: refuse, refresh: refuse, unregister: refuse, reply: refuse } as never,
      principals: new PrincipalSockets(4),
      clock,
      rng: () => 0.5,
      schedule: manualScheduler(clock).schedule,
      hooks: new DeviceHooks({ onOpen: () => Promise.reject(down()), ledger: null }),
    });
    const ws = fakeWs({
      socketId: 's1',
      grant: { actor: deviceActor('owner'), deviceId: 'dev-1' },
      tenant: ORG_A,
    });
    host.open(ws);
    host.message(ws, JSON.stringify({ type: 'frame', frame: { pin: SECRET } }));
    await flush();
    const line = expect.objectContaining({ code: 'X_INTERNAL', cause: CAUSE });
    expect(linesOf('device.on_open')).toEqual([line]);
    expect(linesOf('device.on_frame')).toEqual([line]);
    expect(JSON.stringify(error.mock.calls)).not.toContain(SECRET);

    // One refused write per device per beat, for as long as the bus is away: 1, 2, 4, 8.
    for (let beat = 0; beat < 9; beat += 1) {
      host.sweep();
      await flush();
    }
    const outage = error.mock.calls.filter(([message]) => message === 'sync.bus_unavailable');
    expect(outage.map(([, at]) => at?.['failures'])).toEqual([1, 2, 4, 8]);
  });

  test('a device agent: a token it cannot fetch is said once, however often it redials', async () => {
    const clock = testClock();
    const timers = manualScheduler(clock);
    const agent = deviceAgent({
      url: 'ws://node.test/link',
      token: () => Promise.reject(down()),
      onRequest: () => null,
      schedule: timers.schedule,
      rng: () => 0.5,
    });
    for (let redial = 0; redial < 4; redial += 1) {
      await flush();
      timers.advance(60_000);
    }
    await flush();
    expect(linesOf('device.agent_dial')).toEqual([
      expect.objectContaining({ code: 'X_INTERNAL', cause: CAUSE }),
    ]);
    agent.close();
  });
});

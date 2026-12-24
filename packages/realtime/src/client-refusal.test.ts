// A session the node refuses, on a virtual clock and the REAL redial curve: how long a token has to
// come back before the page gives the news, and that the news is never the end of it. Each rule runs
// twice, over a socket of the client's own and through the shared engine every production tab uses.

import { describe, expect, test } from 'bun:test';
import type { Clock } from '@ultimat3/core';
import { LiveClient } from './client';
import type { ClientSocket } from './client-contract';
import { cursorsChannel, harness } from './client-harness-fixture';
import { makeCursor } from './cursor';
import { SocketEngine } from './socket-engine';
import { openHost } from './socket-host';
import type { PortLike } from './socket-port';
import { decode, encode, type Frame, PROTOCOL_VERSION } from './sync-protocol';
import { BROWSER_RECONNECT_MAX_MS, type Scheduler } from './thundering-herd';

const V = PROTOCOL_VERSION;
const HOUR = 3_600_000;

/** Time, and everything armed on it. `to(ms)` runs what falls due on the way, in order. */
function virtualTime() {
  let now = 0;
  let order = 0;
  const due: { at: number; order: number; run: () => void }[] = [];
  const schedule: Scheduler = (run, ms) => {
    order += 1;
    const entry = { at: now + ms, order, run };
    due.push(entry);
    return () => {
      const index = due.indexOf(entry);
      if (index >= 0) due.splice(index, 1);
    };
  };
  const clock: Clock = { now: () => new Date(now), monotonic: () => now };
  const to = (ms: number): void => {
    for (;;) {
      const [next] = due.sort((a, b) => a.at - b.at || a.order - b.order);
      if (next === undefined || next.at > ms) break;
      due.shift();
      now = next.at;
      next.run();
    }
    now = ms;
  };
  return { schedule, clock, to, now: () => now };
}

/**
 * A node 20 ms away: it refuses as `refusedAtOpen` does, 5 ms after the open, and admits as
 * `sync-frames.ts` does. `drop()` ends the connection it holds, as a restart or an expiry would.
 */
function node(time: ReturnType<typeof virtualTime>, valid: (now: number) => boolean) {
  const dials: number[] = [];
  let drop = (): void => undefined;
  const dial = (): ClientSocket => {
    dials.push(time.now());
    let open = (): void => undefined;
    let message = (_data: string): void => undefined;
    let closed = (_code: number): void => undefined;
    let live = true;
    const say = (frame: Frame): void => {
      if (live) message(encode(frame));
    };
    time.schedule(() => {
      if (!live) return;
      open();
      if (valid(time.now())) return;
      const error = { code: 'X_SOCKET_UNAUTHENTICATED', cause: 'nobody', fix: 'authenticate()' };
      time.schedule(() => {
        say({ type: 'ack', v: V, ref: 'socket', lsn: null, error });
        end();
      }, 5);
    }, 20);
    const end = (): void => {
      if (!live) return;
      live = false;
      closed(1008);
    };
    drop = end;
    return {
      send: (data) => {
        const frame = decode(data);
        time.schedule(() => {
          if (frame.type === 'hello')
            say({ type: 'hello', v: V, buildId: 'b1', sessionId: 's', actorId: 'ada' });
          if (frame.type !== 'subscribe' || frame.op !== 'add') return;
          if (frame.target.kind === 'channel') {
            const channel = cursorsChannel.topic({ orgId: 'o1' });
            say({ type: 'records', v: V, channel, epoch: 'e1', seq: 1 } as Frame);
            return;
          }
          const { sid, target } = frame;
          const cursor = makeCursor(target.qid, '1', [], time.now());
          say({ type: 'snapshot', v: V, sid, rows: [], cursor });
        }, 20);
      },
      close: () => {
        live = false;
      },
      onOpen: (handler) => {
        open = handler;
      },
      onMessage: (handler) => {
        message = handler;
      },
      onClose: (handler) => {
        closed = handler;
      },
    };
  };
  return { dial, dials, drop: () => drop() };
}

type Path = 'its own socket' | 'the shared engine';
const PATHS: readonly Path[] = ['its own socket', 'the shared engine'];

function page(path: Path, valid: (now: number) => boolean, rng: () => number = () => 0.5) {
  const time = virtualTime();
  const { dial, dials, drop } = node(time, valid);
  const said: unknown[] = [];
  const connected: boolean[] = [];
  let connect = dial;
  if (path === 'the shared engine') {
    const engine = new SocketEngine({ dial, scheduler: time.schedule, clock: time.clock, rng });
    const host = openHost({
      scope: 'ada',
      workerUrl: '/_x/sync-worker.js',
      sharedWorker: class {
        readonly port = enginePort(engine, time.schedule) as unknown as MessagePort;
      },
    });
    connect = () => host.socket({ url: 'ws://node.test/_x/sync', buildId: 'b1' });
  }
  const client = new LiveClient({
    connect,
    buildId: 'b1',
    rng,
    clock: time.clock,
    scheduler: time.schedule,
    catchUp: async () => undefined,
    onError: (error) => said.push(error),
  });
  client.onStatus(() => {
    if (client.connected !== (connected.at(-1) ?? false)) connected.push(client.connected);
  });
  const feed = client.subscribeLive({ name: 'feed' }, null);
  const room = client.holdChannel(cursorsChannel, { orgId: 'o1' });
  client.connect();
  return { client, feed, room, said, dials, connected, time, drop };
}

/** A tab's end of the port, each message a task of its own, as a `MessagePort` posts them. */
function enginePort(engine: SocketEngine, schedule: Scheduler): PortLike {
  const tab: PortLike = {
    onmessage: null,
    postMessage: (data) => {
      schedule(() => inside.onmessage?.({ data }), 0);
    },
  };
  const inside: PortLike = {
    onmessage: null,
    postMessage: (data) => {
      schedule(() => tab.onmessage?.({ data }), 0);
    },
  };
  engine.attach(inside);
  return tab;
}

/** One seeded stream of rolls for every run: a failure is the same failure next time. */
function rolls(): () => number {
  let state = 7;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

for (const path of PATHS) {
  describe(`a refused session, over ${path}`, () => {
    test('back after 3 s, it reconnects on its own in every one of 200 runs, and nothing was said', () => {
      const rng = rolls();
      const ended = Array.from({ length: 200 }, () => {
        const { client, feed, room, said, time } = page(path, (now) => now >= 3_000, rng);
        time.to(3_000 + BROWSER_RECONNECT_MAX_MS * 2);
        return [client.connected, feed.state(), room.state(), said.length].join(' ');
      });
      expect(new Set(ended)).toEqual(new Set(['true live live 0']));
    });

    test('a refusal leaves the backoff where it was: the dials spread out to the cap', () => {
      const { dials, time } = page(
        path,
        () => false,
        () => 1,
      );
      time.to(60_000);
      const waits = dials.slice(1).map((at, index) => at - (dials[index] ?? 0));
      // The curve's own 500, 1000, 2000, 4000, and the 25 ms the node takes to answer each.
      expect(waits.slice(0, 5)).toEqual([525, 1_025, 2_025, 4_025, 4_025]);
      expect(Math.min(...waits.slice(3))).toBe(4_025);
    });

    test('refused for half a minute, every read and channel is `failed` with the code, said once', () => {
      const { feed, room, said, time } = page(path, () => false);
      time.to(29_000);
      expect([feed.state(), room.state(), said.length]).toEqual(['offline', 'offline', 0]);
      time.to(40_000);
      expect([feed.state(), room.state(), said.length]).toEqual(['failed', 'failed', 1]);
      expect(feed.error()).toBeUltimateError('X_SOCKET_UNAUTHENTICATED');
      expect(room.error()).toBeUltimateError('X_SOCKET_UNAUTHENTICATED');
      expect(said[0]).toBeUltimateError('X_SOCKET_UNAUTHENTICATED');
      time.to(HOUR);
      expect(said).toHaveLength(1);
    });

    test('a session that comes back an hour later heals the page by itself, no tab switch', () => {
      const { client, feed, room, dials, time } = page(path, (now) => now >= HOUR);
      time.to(HOUR);
      const asked = dials.length;
      expect([feed.state(), room.state()]).toEqual(['failed', 'failed']);
      time.to(HOUR + BROWSER_RECONNECT_MAX_MS * 2);
      expect(dials.length - asked).toBeLessThanOrEqual(2);
      expect([client.connected, feed.state(), room.state()]).toEqual([true, 'live', 'live']);
      expect([feed.error(), room.error()]).toEqual([undefined, undefined]);
    });

    test('a live page whose session ends is no different, and is told again the next time', () => {
      let session = true;
      const { client, feed, dials, said, connected, time, drop } = page(path, () => session);
      time.to(10_000);
      expect(client.connected).toBe(true);
      for (const round of [1, 2]) {
        session = false;
        const [asked, moves, began] = [dials.length, connected.length, time.now()];
        drop();
        time.to(began + 60_000);
        expect([feed.state(), said.length]).toEqual(['failed', round]);
        // Down, and once more up and down for the first dial that was refused.
        expect([dials.length - asked < 25, connected.length - moves]).toEqual([true, 3]);
        session = true;
        time.to(began + 70_000);
        expect(client.connected).toBe(true);
        expect(client.subscribeLive({ name: 'feed' }, { round }).state()).toBe('loading');
        time.to(began + 71_000);
        expect(feed.state()).toBe('live');
      }
    });

    test('once let in the curve starts over: a drop after it is dialled at the base wait', () => {
      const { client, dials, time, drop } = page(
        path,
        (now) => now >= 20_000,
        () => 1,
      );
      time.to(40_000);
      expect(client.connected).toBe(true);
      const asked = dials.length;
      drop();
      time.to(41_000);
      expect(dials.slice(asked)).toEqual([40_500]);
    });

    test('opened after the refusal, a read and a channel read as the others do, and heal with them', () => {
      const { client, time } = page(path, (now) => now >= HOUR);
      time.to(HOUR / 2);
      const late = client.subscribeLive({ name: 'feed' }, { late: true });
      const lateRoom = client.holdChannel(cursorsChannel, { orgId: 'o2' });
      expect([late.state(), lateRoom.state()]).toEqual(['failed', 'failed']);
      expect(late.error()).toBeUltimateError('X_SOCKET_UNAUTHENTICATED');
      expect(lateRoom.error()).toBeUltimateError('X_SOCKET_UNAUTHENTICATED');
      time.to(HOUR + BROWSER_RECONNECT_MAX_MS * 2);
      expect(late.state()).toBe('live');
      expect(lateRoom.state()).not.toBe('failed');
      expect(lateRoom.error()).toBeUndefined();
    });

    test('while it lasts nothing flickers: one state each, and never `connected` again', () => {
      const { feed, room, connected, time } = page(path, () => false);
      time.to(40_000);
      const moves: string[] = [];
      feed.onChange(() => moves.push(`feed ${feed.state()}`));
      room.onChange(() => moves.push(`room ${room.state()}`));
      const before = connected.length;
      time.to(HOUR / 4);
      expect([moves, connected.length - before]).toEqual([[], 0]);
      // Each `connected` replays the outbox over HTTP: the first dial's open is all there may be.
      expect(connected.length).toBeLessThanOrEqual(2);
    });
  });
}

test('after a refusal an open socket is asked for nothing, a beat included, before the node speaks', () => {
  const { client, timers, sockets } = harness({ heartbeatMs: 1_000 });
  client.connect();
  sockets[0]?.open();
  const error = { code: 'X_SOCKET_UNAUTHENTICATED', cause: 'nobody', fix: 'authenticate()' };
  sockets[0]?.deliver({ type: 'ack', v: V, ref: 'socket', lsn: null, error });
  sockets[0]?.disconnect(1008);
  client.holdChannel(cursorsChannel, { orgId: 'o1' });
  timers.fire();
  const [, socket] = sockets;
  const sent = () => socket?.frames().map((frame) => frame.type);
  socket?.open();
  timers.fire();
  expect([client.connected, sent()]).toEqual([false, ['hello', 'hello']]);
  socket?.deliver({ type: 'hello', v: V, buildId: 'build-1', sessionId: 's', actorId: null });
  expect([client.connected, sent()]).toEqual([true, ['hello', 'hello', 'subscribe']]);
});

test('a retry and a return to the tab each dial now, not at the end of the wait', () => {
  const { client, feed, dials, time } = page('its own socket', () => false);
  time.to(HOUR);
  const asked = dials.length;
  client.wake();
  expect(dials.length - asked).toBe(1);
  time.to(HOUR + 50);
  feed.retry();
  expect([dials.length - asked, feed.state()]).toEqual([2, 'failed']);
});

test('two refusals an hour apart are not half a minute of them: a laptop that slept is asked again', () => {
  const { client, feed, time } = page('its own socket', () => false);
  time.to(100);
  expect(feed.state()).toBe('offline');
  // The timer the sleep held back fires late, as one jump of the clock.
  client.close();
  time.to(HOUR);
  client.connect();
  time.to(HOUR + 100);
  expect(feed.state()).toBe('offline');
});

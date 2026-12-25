// The socket engine under the in-page host — real `MessageChannel`s, a fake server socket — which
// is the same engine and the same protocol the SharedWorker runs, so this tests the worker's
// logic. Two tabs, one socket: wants are reference-counted, frames routed, a closed tab reaped.

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { LiveClient } from './client';
import type { LiveClientOptions } from './client-contract';
import { FakeSocket } from './hooks-fixture';
import { RecordStore } from './record-store';
import { type PortLike, REAP_AFTER_BEATS, SocketEngine } from './socket-engine';
import { openHost, type SocketHost } from './socket-host';
import type { PortMessage } from './socket-port';
import { encode, type Frame, PROTOCOL_VERSION, type SubscribeFrame } from './sync-protocol';
import type { Scheduler } from './thundering-herd';
import { turns } from './turns-fixture';

const target = { url: 'ws://node.test/_x/sync', buildId: 'b1' };
const orgFeed = {
  name: 'org-feed',
  catchUp: 'orgFeed',
  topic: (params: Readonly<Record<'orgId', string>>) => `org-feed.${params.orgId}`,
};

/** Every armed timer, fired by hand: the engine arms a beat, a reaper and a reconnect at once. */
function timers(): { schedule: Scheduler; fire: () => void } {
  let armed: { fn: () => void; live: boolean }[] = [];
  return {
    schedule: (fn) => {
      const entry = { fn, live: true };
      armed.push(entry);
      return () => {
        entry.live = false;
      };
    },
    fire: () => {
      const due = armed.filter((entry) => entry.live);
      armed = [];
      for (const entry of due) entry.fn();
    },
  };
}

/** A `MessageChannel` hop is one task (one turn): ten turns land a round trip and its replies. */
const settle = (): Promise<void> => turns(10);

interface Rig {
  readonly engine: SocketEngine;
  readonly servers: FakeSocket[];
  readonly clock: ReturnType<typeof frozenClock>;
  readonly engineTimers: ReturnType<typeof timers>;
  tab(catchUp?: LiveClientOptions['catchUp']): {
    client: LiveClient;
    store: RecordStore;
    host: SocketHost;
  };
}

const open: SocketHost[] = [];

function rig(): Rig {
  const servers: FakeSocket[] = [];
  const clock = frozenClock(1_000);
  const engineTimers = timers();
  const engine = new SocketEngine({
    dial: () => {
      const socket = new FakeSocket();
      servers.push(socket);
      return socket;
    },
    scheduler: engineTimers.schedule,
    clock,
    heartbeatMs: 1_000,
    rng: () => 0,
  });
  return {
    engine,
    servers,
    clock,
    engineTimers,
    tab: (catchUp = async () => undefined) => {
      const host = openHost({ scope: 'alice', inPageEngine: () => engine });
      open.push(host);
      const store = new RecordStore();
      const client = new LiveClient({
        connect: () => host.socket(target),
        buildId: 'b1',
        store,
        heartbeatMs: 0,
        scheduler: () => () => {},
        catchUp,
      });
      client.connect();
      return { client, store, host };
    },
  };
}

afterEach(() => {
  for (const host of open.splice(0)) host.bye();
});

function channelFrames(server: FakeSocket | undefined): SubscribeFrame[] {
  return (server?.frames() ?? []).filter(
    (frame): frame is SubscribeFrame =>
      frame.type === 'subscribe' && frame.target.kind === 'channel',
  );
}

async function upAndRunning(): Promise<
  Rig & { a: ReturnType<Rig['tab']>; b: ReturnType<Rig['tab']> }
> {
  const r = rig();
  const a = r.tab();
  const b = r.tab();
  await settle();
  r.servers[0]?.open();
  await settle();
  return { ...r, a, b };
}

/** A tab that opened, followed a channel, and closed without a word: nobody reads its port. */
function closedTab(engine: SocketEngine): { readonly told: readonly PortMessage[] } {
  const told: PortMessage[] = [];
  const port: PortLike = { postMessage: (message) => told.push(message), onmessage: null };
  engine.attach(port);
  const say = (data: PortMessage): void => port.onmessage?.({ data });
  say({ t: 'open', target });
  say({
    t: 'frame',
    data: encode({
      type: 'subscribe',
      v: PROTOCOL_VERSION,
      op: 'add',
      sid: 'topic:org-feed.o1',
      target: { kind: 'channel', channel: 'org-feed', params: { orgId: 'o1' } },
    }),
  });
  return { told };
}

describe('SocketEngine — one socket for every tab', () => {
  test('two tabs are one dial', async () => {
    const { servers, a, b } = await upAndRunning();
    expect(servers).toHaveLength(1);
    expect(a.client.connected).toBe(true);
    expect(b.client.connected).toBe(true);
  });

  // One membership: to the node the second tab's add is the seat it already holds, repeated — a
  // beat, with no `since` — and never a drop followed by an add.
  test('two tabs wanting one channel are ONE membership on the socket', async () => {
    const { servers, a, b } = await upAndRunning();
    a.client.holdChannel(orgFeed, { orgId: 'o1' });
    b.client.holdChannel(orgFeed, { orgId: 'o1' });
    await settle();
    const frames = channelFrames(servers[0]);
    expect(frames.map((frame) => frame.op)).toEqual(['add', 'add']);
    expect(new Set(frames.map((frame) => frame.sid)).size).toBe(1);
    expect(frames[1]?.target.kind === 'channel' && frames[1].target.since).toBeUndefined();
  });

  // An events-only channel is answered with nothing but its roster, and the node sends that to a
  // seat that asks. A second tab's add used to stop at the engine, so it read `joining` until the
  // next beat happened to re-roster.
  test('a second tab on an events-only channel is answered: it leaves `joining` at once', async () => {
    const { servers, a, b } = await upAndRunning();
    const typing = { ...orgFeed, name: 'typing', topic: () => 'typing.o1' };
    a.client.holdChannel(typing, { orgId: 'o1' });
    await settle();
    const roster: Frame = {
      type: 'events',
      v: PROTOCOL_VERSION,
      channel: 'typing.o1',
      event: { presence: 'sync', members: [], total: 0 },
    };
    servers[0]?.deliver(roster);
    await settle();

    const held = b.client.holdChannel(typing, { orgId: 'o1' });
    await settle();
    // The node answers an add it HEARS, the way it answers a beat: the roster. One per add after
    // the first — so an engine that swallowed tab b's add leaves it unanswered, and `joining`.
    const heard = channelFrames(servers[0]);
    for (const _add of heard.slice(1)) servers[0]?.deliver(roster);
    await settle();

    expect(held.state()).toBe('live');
    expect(heard.map((frame) => frame.op)).toEqual(['add', 'add']);
  });

  test('a bus outage on the node: every tab reads `joining`, the engine keeps asking, and its answer revives them all', async () => {
    const { servers, engineTimers, a, b } = await upAndRunning();
    const typing = { ...orgFeed, name: 'typing', topic: () => 'typing.o1' };
    const roster: Frame = {
      type: 'events',
      v: PROTOCOL_VERSION,
      channel: 'typing.o1',
      event: { presence: 'sync', members: [], total: 0 },
    };
    const held = [
      a.client.holdChannel(typing, { orgId: 'o1' }),
      b.client.holdChannel(typing, { orgId: 'o1' }),
    ];
    await settle();
    servers[0]?.deliver(roster);
    await settle();
    expect(held.map((membership) => membership.state())).toEqual(['live', 'live']);
    const asked = channelFrames(servers[0]).length;

    // The node's answer to the engine's beat while its bus is away, twice.
    for (let beat = 1; beat <= 2; beat += 1) {
      engineTimers.fire();
      servers[0]?.deliver({
        type: 'ack',
        v: PROTOCOL_VERSION,
        ref: 'channel:typing.o1',
        lsn: null,
        error: { code: 'X_TRANSPORT_UNAVAILABLE', cause: 'the bus is away', fix: 'x doctor' },
      });
      await settle();
      expect(held.map((membership) => membership.state())).toEqual(['joining', 'joining']);
      expect(channelFrames(servers[0])).toHaveLength(asked + beat);
    }

    engineTimers.fire();
    servers[0]?.deliver(roster);
    await settle();
    expect(held.map((membership) => membership.state())).toEqual(['live', 'live']);
  });

  test('a frame reaches only the tabs that want its channel — routed, never broadcast', async () => {
    const { servers, a, b } = await upAndRunning();
    a.client.holdChannel(orgFeed, { orgId: 'o1' });
    b.client.holdChannel(orgFeed, { orgId: 'o2' });
    await settle();
    servers[0]?.deliver({
      type: 'records',
      v: PROTOCOL_VERSION,
      channel: 'org-feed.o1',
      seq: 1,
      epoch: 'e1',
      adopt: { posts: { p1: { id: 'p1' } } },
    });
    await settle();
    expect(a.store.peek('posts', 'p1')).toEqual({ id: 'p1' });
    expect(b.store.peek('posts', 'p1')).toBeUndefined();
  });

  // The node answers a fresh seat with `replay-gap` so the tab re-reads from after it. A second
  // tab's add never reaches the node — the engine already holds the topic — so the engine gives
  // that tab the same verdict, or a commit between its seed read and its want reached nobody.
  test('a tab joining a channel another tab already holds is told to re-read', async () => {
    const r = rig();
    const reads: string[] = [];
    const a = r.tab();
    await settle();
    r.servers[0]?.open();
    await settle();
    a.client.holdChannel(orgFeed, { orgId: 'o1' });
    await settle();
    r.servers[0]?.deliver({
      type: 'replay-gap',
      v: PROTOCOL_VERSION,
      channel: 'org-feed.o1',
      epoch: 'e1',
    });
    await settle();
    const b = r.tab(async (query) => {
      reads.push(query);
    });
    await settle();
    b.client.holdChannel(orgFeed, { orgId: 'o1' });
    await settle();
    expect(reads).toEqual(['orgFeed']);
    // Its add reaches the node as a beat (the roster is the node's to answer); the re-read verdict
    // is the engine's, because a beat is never answered with a `replay-gap`.
    expect(channelFrames(r.servers[0]).map((frame) => frame.op)).toEqual(['add', 'add']);
  });

  test('one tab leaving keeps the channel; the last one leaving drops it', async () => {
    const { servers, a, b } = await upAndRunning();
    a.client.holdChannel(orgFeed, { orgId: 'o1' });
    b.client.holdChannel(orgFeed, { orgId: 'o1' });
    await settle();
    a.host.bye();
    await settle();
    // The second tab's join was a beat; one tab leaving sends nothing.
    expect(channelFrames(servers[0]).map((frame) => frame.op)).toEqual(['add', 'add']);
    b.host.bye();
    await settle();
    expect(channelFrames(servers[0]).map((frame) => frame.op)).toEqual(['add', 'add', 'drop']);
  });

  test('two tabs holding one live query get their own rows back, by their own sids', async () => {
    const { servers, a, b } = await upAndRunning();
    const left = a.client.subscribeLive({ name: 'feed' }, null);
    b.client.subscribeLive({ name: 'feed' }, null);
    await settle();
    const adds = (servers[0]?.frames() ?? []).filter(
      (frame): frame is SubscribeFrame =>
        frame.type === 'subscribe' && frame.target.kind === 'query',
    );
    expect(new Set(adds.map((frame) => frame.sid)).size).toBe(2);
    const first = adds[0]?.sid ?? '';
    servers[0]?.deliver({
      type: 'snapshot',
      v: PROTOCOL_VERSION,
      sid: first,
      entity: 'posts',
      rows: [{ id: 'p1' }],
      cursor: { qid: 'feed', lsn: '0', ids: ['p1'], at: 0 },
    });
    await settle();
    expect(left.state()).toBe('live');
    expect(left.rows()).toEqual([{ id: 'p1' }]);
  });

  // was: "a tab silent for three beats is reaped, and its wants released"
  test('a tab silent for three beats is asked, then reaped, and its wants released', async () => {
    const { servers, a, b, clock, engineTimers, engine } = await upAndRunning();
    const { told } = closedTab(engine);
    expect(engine.ports).toBe(3);
    const beat = async (): Promise<void> => {
      clock.advance(1_000);
      // Tab b beats. Tab a says nothing either, but it is there: it answers when it is asked.
      b.client.connect();
      // The node answers the engine's own beat, so the real socket stays up throughout.
      servers[0]?.deliver({
        type: 'hello',
        v: PROTOCOL_VERSION,
        buildId: 'b1',
        sessionId: 's1',
        actorId: null,
      });
      await settle();
      engineTimers.fire();
      await settle();
    };
    for (let beats = 0; beats <= REAP_AFTER_BEATS; beats += 1) await beat();
    expect(told.map((one) => one.t)).toEqual(['open', 'ping']);
    expect(engine.ports).toBe(3);
    await beat();
    expect(engine.ports).toBe(2);
    // It may only have been frozen: it is TOLD, so it does not hold a dead port as a live socket.
    expect(told.map((one) => one.t)).toEqual(['open', 'ping', 'close', 'bye']);
    expect([a.client.connected, b.client.connected]).toEqual([true, true]);
    // Between the join and the drop the engine's beats repeat the membership (presence).
    const ops = channelFrames(servers[0]).map((frame) => frame.op);
    expect(ops.at(-1)).toBe('drop');
    expect(ops.filter((op) => op === 'drop')).toHaveLength(1);
    expect(servers).toHaveLength(1);
  });

  // The node names the beat; a tab that follows it beats SLOWER than the engine's own option when
  // the node's ttl is long. Reaping on the option's figure closed every healthy tab of that app.
  // was: "a tab is reaped on the beat the node named, never on a shorter one"
  test('a tab is asked on the beat the node named, never on a shorter one', async () => {
    const { servers, b, clock, engineTimers, engine } = await upAndRunning();
    const { told } = closedTab(engine);
    servers[0]?.deliver({
      type: 'hello',
      v: PROTOCOL_VERSION,
      buildId: 'b1',
      sessionId: 's1',
      actorId: null,
      heartbeatMs: 5_000,
    });
    await settle();
    // It says nothing for four of the engine's own 1 s beats — inside ONE of the node's.
    for (let beat = 0; beat <= REAP_AFTER_BEATS; beat += 1) {
      clock.advance(1_000);
      b.client.connect();
      await settle();
      engineTimers.fire();
    }
    expect(told.map((one) => one.t)).toEqual(['open']);
    // …and three of the node's beats later it is asked, and then gone.
    clock.advance(REAP_AFTER_BEATS * 5_000);
    b.client.connect();
    // The node is still answering: this is about a silent TAB, not a silent socket.
    servers[0]?.deliver({
      type: 'hello',
      v: PROTOCOL_VERSION,
      buildId: 'b1',
      sessionId: 's1',
      actorId: null,
      heartbeatMs: 5_000,
    });
    await settle();
    engineTimers.fire();
    expect(told.map((one) => one.t)).toEqual(['open', 'ping']);
    await settle();
    engineTimers.fire();
    expect(engine.ports).toBe(2);
  });

  test('a lost socket closes every tab; each resubscribes from its OWN cursor on the new one', async () => {
    const { servers, a, engineTimers } = await upAndRunning();
    a.client.holdChannel(orgFeed, { orgId: 'o1' });
    await settle();
    servers[0]?.deliver({
      type: 'records',
      v: PROTOCOL_VERSION,
      channel: 'org-feed.o1',
      seq: 4,
      epoch: 'e1',
      adopt: { posts: { p1: { id: 'p1' } } },
    });
    await settle();
    servers[0]?.close(1006);
    await settle();
    expect(a.client.connected).toBe(false);

    a.client.connect(); // the tab's own reconnect timer, fired by hand
    await settle();
    engineTimers.fire(); // the engine's redial
    servers[1]?.open();
    await settle();
    expect(channelFrames(servers[1]).at(-1)?.target).toEqual({
      kind: 'channel',
      channel: 'org-feed',
      params: { orgId: 'o1' },
      since: { epoch: 'e1', seq: 4 },
    });
  });
});

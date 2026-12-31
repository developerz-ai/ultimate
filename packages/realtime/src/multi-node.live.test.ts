// Multi-node realtime over a real nats-server: two `sync` nodes, each on its own bus connection and
// its own port, the WAL replicator on a third, and pages on real websockets. Proves what one node
// over the in-process bus cannot: a publish on one node is delivered by another, in order; a page
// whose node dies resumes on a survivor from its CURSOR (a delta replay, no snapshot) with nothing
// lost and nothing twice; a restarted node serves it a snapshot; and a node that misses changes on
// the bus detects the gap and re-serves its pages. Loss and duplication are read off the frames
// the page received (`failover-audit-fixture.ts`), never off its state.
//
// Skips unless a JetStream-enabled server is configured:
//
//   TEST_NATS_URL=nats://localhost:4222 bun test ./packages/realtime/src/multi-node.live.test.ts
//
// The fleet rig lives below the imports, in this file: this suite is its one reader, and a
// `-fixture.ts` only a live suite loads counts against unit coverage it can never earn.

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { frozenClock, logger } from '@ultimat3/core';
import { browserSocket, dialUrl } from './browser-socket';
import { RingChangeBuffer } from './change-buffer';
import type { ChangeEvent } from './changefeed';
import { ChannelHub } from './channel';
import { channel } from './channel-decl';
import { clearChannels } from './channel-registry';
import { LiveClient, type LiveHandle } from './client';
import type { ClientSocket } from './client-contract';
import { askedFrom, audit, type Carried, eachOf, feedQuery, Table } from './failover-audit-fixture';
import type { LiveRow } from './json';
import type { LiveQueryDefinition } from './live-contract';
import { LiveQueryRegistry } from './live-query';
import { parseNatsUrl } from './nats-client';
import { relayTo, throughRelay } from './nats-relay-fixture';
import { NatsTransport } from './nats-transport';
import { OPEN_POLICY } from './policy-fake-fixture';
import { changeFeedReplicator } from './replicator';
import { gatedFeed, stubLock } from './replicator-rig-fixture';
import { SocketRegistry } from './socket';
import { type SyncNode, syncNode } from './sync-node';
import { decode } from './sync-protocol';

const BUILD = 'build-multi-node';
/** The bus's KV bucket for this suite; never the default an app uses. */
const BUCKET = 'xmultinode';
/** Zero wait: the library redials once `lastConnect + wait <= Date.now()`, and the preload freezes it. */
const NO_WAIT = { base: 0, max: 0, factor: 1, jitter: 'none' } as const;

/** Real timers: the preload freezes `Date.now()`, never `setTimeout`. */
const waitFor = async (done: () => boolean, polls = 400): Promise<void> => {
  // real-clock: a real nats-server and a real socket answer on their own time
  for (let poll = 0; poll < polls && !done(); poll += 1) await Bun.sleep(10);
};

interface FleetNode {
  /** The websocket URL a page dials. */
  readonly url: string;
  readonly node: SyncNode;
  readonly hub: ChannelHub;
  readonly transport: NatsTransport;
  /** Gone at once: sockets ended with no `reconnect` frame, no drain, the bus connection dropped. */
  kill(): Promise<void>;
}

/** A `sync` node of its own: bus connection, socket table, change buffer, listener. */
async function startNode(busUrl: string, query: LiveQueryDefinition): Promise<FleetNode> {
  const transport = new NatsTransport({ url: busUrl, bucket: BUCKET, backoff: NO_WAIT });
  await transport.connect();
  const clock = frozenClock(Date.now());
  const sockets = new SocketRegistry({ clock });
  const hub = new ChannelHub({ transport, sockets });
  const registry = new LiveQueryRegistry({ source: new RingChangeBuffer(), clock }).register(query);
  const node = syncNode({ hub, registry, transport, buildId: BUILD, sockets, clock });
  await node.start();
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: node.fetch,
    websocket: node.websocket,
  });
  return {
    url: `ws://127.0.0.1:${server.port}${node.path}`,
    node,
    hub,
    transport,
    kill: async () => {
      // `true`: every open socket is ended now — what a SIGKILL leaves the client to find.
      server.stop(true);
      await node.stop();
      await transport.close();
    },
  };
}

/** The WAL replicator on its own bus connection, fed by hand through the gated feed. */
async function startReplicator(busUrl: string) {
  const transport = new NatsTransport({ url: busUrl, bucket: BUCKET, backoff: NO_WAIT });
  await transport.connect();
  const feed = gatedFeed();
  const replicator = changeFeedReplicator({ feed, lock: stubLock(), transport });
  await replicator.start();
  return {
    /** Publishes one committed change, as the pump does — awaited, so the bus has it. */
    publish: (change: ChangeEvent): Promise<void> => feed.deliver(change),
    stop: async (): Promise<void> => {
      await replicator.stop();
      await transport.close();
    },
  };
}

/** A page: one `LiveClient`, dialling whichever node `target()` names, every frame recorded. */
function openPage(target: () => string, query: string) {
  const frames: Carried[] = [];
  const sent: Carried[] = [];
  const errors: unknown[] = [];
  let dials = 0;
  const tap = (socket: ClientSocket, dial: number): ClientSocket => ({
    ...socket,
    send: (data) => {
      sent.push({ dial, frame: decode(data) });
      socket.send(data);
    },
    close: (code, reason) => socket.close(code, reason),
    onOpen: (handler) => socket.onOpen(handler),
    onClose: (handler) => socket.onClose(handler),
    onMessage: (handler) =>
      socket.onMessage((data) => {
        frames.push({ dial, frame: decode(data) });
        handler(data);
      }),
  });
  const client = new LiveClient({
    connect: () => {
      dials += 1;
      return tap(browserSocket(dialUrl({ url: target(), buildId: BUILD })), dials);
    },
    buildId: BUILD,
    heartbeatMs: 0,
    catchUp: async () => undefined,
    backoff: { base: 10, max: 50, factor: 2, jitter: 'none' },
    onError: (error) => errors.push(error),
  });
  client.connect();
  const live: LiveHandle = client.subscribeLive({ name: query }, {});
  return {
    client,
    live,
    frames,
    sent,
    errors,
    dials: (): number => dials,
    close: (): void => client.close(),
  };
}

type Page = ReturnType<typeof openPage>;

const url = Bun.env['TEST_NATS_URL'];
/** This evaluation's own names: the server is shared, and another run's traffic is not ours. */
const RUN = crypto.randomUUID().slice(0, 8);

const cleanup: (() => Promise<void> | void)[] = [];
afterAll(async () => {
  for (const step of cleanup.reverse()) await step();
  clearChannels();
});

/** The page shows exactly what the table holds, row for row. */
const shows = (page: Page, table: Table): boolean => {
  const rows = page.live.rows().map((row) => row as LiveRow);
  return Bun.deepEquals(
    rows.sort((a, b) => a.id.localeCompare(b.id)),
    table.at(table.position),
  );
};

const busUrl = (): string => url ?? '';

async function fleet(name: string) {
  const table = new Table(`mn_${name}_${RUN}`);
  const query = feedQuery(table, `multiNode_${name}_${RUN}`);
  const replicator = await startReplicator(busUrl());
  cleanup.push(replicator.stop);
  const node = async (bus = busUrl()): Promise<FleetNode> => {
    const started = await startNode(bus, query);
    cleanup.push(started.kill);
    return started;
  };
  /** Commits and publishes in order; each publish awaited, as the pump awaits it. */
  const write = async (from: number, to: number, id?: string): Promise<void> => {
    for (let n = from; n <= to; n += 1) {
      // Every node's `start()` awaited its bus subscribe, flushed, before `node()` returned.
      // bus-order: a test writes only once its pages read `live` on a started node
      await replicator.publish(table.write(n, id));
    }
  };
  const page = (target: () => string): Page => {
    const opened = openPage(target, query.name);
    cleanup.push(opened.close);
    return opened;
  };
  return { table, node, write, page };
}

describe.skipIf(url === undefined)('two sync nodes over a real bus', () => {
  test('an event published on one node reaches a member on the other, in publish order', async () => {
    const f = await fleet('events');
    const a = await f.node();
    const b = await f.node();
    const room = channel(`mn-room-${RUN}`, {
      params: ['orgId'],
      catchUp: { name: `mnRoomRead${RUN}` },
      policy: OPEN_POLICY,
      events: true,
    });
    const member = f.page(() => b.url);
    const events: unknown[] = [];
    const membership = member.client.holdChannel(
      room,
      { orgId: 'o1' },
      { onEvent: (event) => events.push(event['n']) },
    );
    await waitFor(() => membership.state() === 'live');
    expect(membership.state()).toBe('live');

    // Published through node A's hub: A holds no member, so only the bus can carry them to B.
    // B's hub awaited the room's bridge subscribe, flushed, before it acked the member.
    // bus-order: `live` above is that ack
    for (let n = 1; n <= 50; n += 1) await a.hub.publishEvent(room, { orgId: 'o1' }, { n });
    await waitFor(() => events.length === 50);

    expect(events).toEqual(Array.from({ length: 50 }, (_, at) => at + 1));
    expect(member.errors).toEqual([]);
  }, 30_000);

  test('a change the replicator publishes reaches pages on both nodes, each in lsn order', async () => {
    const f = await fleet('fanout');
    const a = await f.node();
    const b = await f.node();
    const onA = f.page(() => a.url);
    const onB = f.page(() => b.url);
    await waitFor(() => onA.live.state() === 'live' && onB.live.state() === 'live');

    await f.write(1, 40);
    await waitFor(() => shows(onA, f.table) && shows(onB, f.table));

    for (const page of [onA, onB]) {
      expect(shows(page, f.table)).toBe(true);
      // One snapshot at subscribe, then every one of the 40 commits as a patch, none twice.
      expect(audit(page.frames, f.table)).toEqual({
        told: ['1 snapshot 0', ...eachOf(1, 1, 40)],
        again: [],
        wrong: [],
      });
      expect(page.errors).toEqual([]);
    }
  }, 30_000);

  test('a node killed mid-stream: its page resumes on the survivor from its cursor, nothing lost and nothing twice', async () => {
    const target = parseNatsUrl(busUrl());
    const relay = await relayTo(target.host, target.port);
    cleanup.push(() => relay.stop());
    const f = await fleet('kill');
    // A's bus goes through the relay, so the test says which changes A never heard.
    const a = await f.node(throughRelay(busUrl(), relay.port));
    const b = await f.node();
    let dial = a.url;
    const moving = f.page(() => dial);
    // B serves the same query to a page of its own, so B's change buffer holds the window.
    const staying = f.page(() => b.url);
    await waitFor(() => moving.live.state() === 'live' && staying.live.state() === 'live');
    await f.write(1, 24);
    // The last the page hears of A is of a row nobody writes to again: were it told that one once more,
    // no later change of the row would stand in its place.
    await f.write(25, 25, 'once');
    await waitFor(() => shows(moving, f.table) && shows(staying, f.table), 2_000);
    expect(shows(moving, f.table)).toBe(true);

    // Mid-stream: twenty changes that B has and A does not, and then A dies with no goodbye. The page
    // is told nothing; it finds its socket gone and redials — onto B, the load balancer's answer.
    relay.hold();
    await f.write(26, 45);
    await waitFor(() => shows(staying, f.table), 2_000);
    expect(shows(staying, f.table)).toBe(true);
    expect(audit(moving.frames, f.table).told).toHaveLength(26);
    dial = b.url;
    const dialled = moving.dials();
    const dying = a.kill();
    relay.cut();
    await dying;
    await waitFor(() => moving.dials() > dialled && shows(moving, f.table), 2_000);
    await f.write(46, 60);
    await waitFor(() => shows(moving, f.table), 2_000);

    expect(moving.dials()).toBe(dialled + 1);
    expect(shows(moving, f.table)).toBe(true);
    // It went on from the last commit it had been told of.
    expect(askedFrom(moving.sent)).toEqual([null, 25]);
    // The cursor was inside B's retained window: the twenty it missed come as one frame of patches,
    // never a snapshot, and B's own next commit follows them.
    expect(audit(moving.frames, f.table)).toEqual({
      told: ['1 snapshot 0', ...eachOf(1, 1, 25), '2 patch 45', ...eachOf(2, 46, 60)],
      again: [],
      wrong: [],
    });
    expect(moving.errors).toEqual([]);
  }, 60_000);

  test('a node restarted empty serves a returning page one snapshot, and the stream goes on from it', async () => {
    const f = await fleet('restart');
    let a = await f.node();
    let dial = a.url;
    const page = f.page(() => dial);
    await waitFor(() => page.live.state() === 'live');
    await f.write(1, 15);
    await waitFor(() => shows(page, f.table));
    const dialled = page.dials();

    // Killed, written past while it is down, and started again on a new port: no window, no
    // buffer, no bus history. The page's cursor names a window this node never held.
    await a.kill();
    await f.write(16, 30);
    a = await f.node();
    dial = a.url;
    await waitFor(() => page.dials() > dialled && shows(page, f.table), 2_000);
    await f.write(31, 45);
    await waitFor(() => shows(page, f.table), 2_000);

    expect(shows(page, f.table)).toBe(true);
    // 1–15 before the kill and 31–45 after the restart, as patches. Between them the restarted node's
    // answer to the cursor: one snapshot holding 16–30.
    const last = page.dials();
    expect(audit(page.frames, f.table)).toEqual({
      told: [
        '1 snapshot 0',
        ...eachOf(1, 1, 15),
        `${String(last)} snapshot 30`,
        ...eachOf(last, 31, 45),
      ],
      again: [],
      wrong: [],
    });
    expect(page.errors).toEqual([]);
  }, 60_000);

  test('a node that misses changes on the bus detects it and re-serves its page with no later write', async () => {
    const warn = spyOn(logger, 'warn');
    const target = parseNatsUrl(busUrl());
    const relay = await relayTo(target.host, target.port);
    cleanup.push(() => relay.stop());
    const f = await fleet('gap');
    // Only this node's bus goes through the relay: the rest of the fleet never sees the outage.
    const cut = await f.node(throughRelay(busUrl(), relay.port));
    const page = f.page(() => cut.url);
    await waitFor(() => page.live.state() === 'live');
    await f.write(1, 10);
    await waitFor(() => shows(page, f.table));
    expect(shows(page, f.table)).toBe(true);
    const reconnected = (): boolean =>
      warn.mock.calls.some(([message]) => message === 'live.bus_reconnected');

    try {
      relay.cut();
      // Published while the node is off the bus: core NATS keeps none of them for it. Then
      // nothing more: the query is quiet, so no later change is there to notice the hole by.
      await f.write(11, 30);
      await waitFor(reconnected, 2_000);
      await waitFor(() => shows(page, f.table), 2_000);

      expect(reconnected()).toBe(true);
      expect(shows(page, f.table)).toBe(true);
      const seen = audit(page.frames, f.table);
      expect([...seen.again, ...seen.wrong]).toEqual([]);
      // The repair is a snapshot: the changes the node never heard are replayable from nowhere.
      expect(seen.told.filter((frame) => frame.includes('snapshot'))).toHaveLength(2);
      expect(page.errors).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  }, 30_000);
});

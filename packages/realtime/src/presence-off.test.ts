// A channel declared `events: true, presence: false`: its pages go live and hear its events, nobody is
// kept as being there, and the bus is not touched for it. Counted, never timed. Whoever asks such a
// channel for its roster is refused: an empty one reads as a room with nobody in it.

import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { frozenClock, userActor } from '@ultimat3/core';
import { ChannelHub } from './channel';
import { type Channel, channel } from './channel-decl';
import { describeChannels } from './channel-describe';
import { channelRef } from './channel-ref';
import { clearChannels } from './channel-registry';
import { InProcessTransport } from './fanout';
import { pageHarness, resetPage } from './hooks-fixture';
import { OPEN_POLICY } from './policy-fake-fixture';
import { SocketRegistry, SyncSocket } from './socket';
import { outageRig, waitFor } from './sync-outage-rig-fixture';
import { useChannel, usePresence } from './use-channel';

const quiet = channel('quiet-room', {
  params: ['orgId'],
  policy: OPEN_POLICY,
  events: true,
  presence: false,
});
const shown = channel('shown-room', { params: ['orgId'], policy: OPEN_POLICY, events: true });

afterAll(() => clearChannels());

/** A page that joins, beats twice, leaves and comes back, and what its node asked of the bus meanwhile. */
async function visit(room: Channel<'orgId'>) {
  const clock = frozenClock(1_700_000_000_000);
  const transport = new InProcessTransport({ clock });
  const spies = {
    publish: spyOn(transport, 'publish'),
    put: spyOn(transport.shared, 'put'),
    touch: spyOn(transport.shared, 'touch'),
    drop: spyOn(transport.shared, 'drop'),
    entries: spyOn(transport.shared, 'entries'),
  };
  const page = await outageRig({ transport, publisher: transport, clock, room });
  await waitFor(() => page.membership.state() === 'live');
  const joined = page.membership.state();
  await page.beat();
  await page.beat();
  const beaten = page.membership.state();
  const answers = page.answers();
  await page.presence.sweepAll();
  const calls = () =>
    Object.fromEntries(Object.entries(spies).map(([name, spy]) => [name, spy.mock.calls.length]));
  const seated = calls();
  await page.publish({ changed: 'rows' });
  await waitFor(() => page.events.length > 0);
  const heard = calls();
  await page.leaveAndReturn();
  const left = calls();
  await page.stop();
  return { joined, beaten, answers, seated, heard, left, events: page.events };
}

describe('a channel with events and no presence', () => {
  test('goes live, stays live and hears events, and asks the bus for nothing', async () => {
    const { joined, beaten, answers, seated, heard, left, events } = await visit(quiet);
    expect([joined, beaten]).toEqual(['live', 'live']);
    // The join and each beat were answered, or `live` would be the join's word alone.
    expect(answers).toEqual([[], [], []]);
    expect(seated).toEqual({ publish: 0, put: 0, touch: 0, drop: 0, entries: 0 });
    expect(events).toEqual([{ changed: 'rows' }]);
    // The event itself went over the bus; leaving and coming back add nothing to it.
    expect(left).toEqual(heard);
  });

  test('is a choice: without it a join, a beat and a leave are as they were', async () => {
    const { joined, answers, seated, heard, left } = await visit(shown);
    expect(joined).toBe('live');
    expect(answers).toEqual([['sock-1'], ['sock-1'], ['sock-1']]);
    expect(seated).toMatchObject({ publish: 1, touch: 2, drop: 0 });
    expect(seated['put']).toBeGreaterThanOrEqual(1);
    expect(seated['entries']).toBeGreaterThanOrEqual(3);
    expect(left['drop']).toBe((heard['drop'] ?? 0) + 1);
  });

  test('a seat that is held and let in again, or dropped, moves in no room', async () => {
    let says: 'yes' | 'failed' = 'yes';
    for (const presence of [true, false]) {
      let moved = 0;
      const told: number[] = [];
      const room = channel(`held-room-${String(presence)}`, {
        params: ['orgId'],
        policy: OPEN_POLICY,
        events: true,
        presence,
        row: async () => (says === 'failed' ? JSON.parse('{') : {}),
      });
      const sockets = new SocketRegistry();
      const hub = new ChannelHub({ transport: new InProcessTransport(), sockets });
      hub.seatMoved = () => {
        moved += 1;
      };
      const ada = userActor({ id: 'ada', orgId: 'o1', roles: ['member'] });
      const socket = new SyncSocket({
        ws: {
          send: () => 1,
          close() {},
          subscribe() {},
          unsubscribe() {},
          getBufferedAmount: () => 0,
        },
        clientBuildId: 'b',
        serverBuildId: 'b',
        actor: ada,
      });
      sockets.add(socket);
      const target = { channel: room.name, params: { orgId: 'o1' } };
      const name = await hub.subscribeChannel(socket, { kind: 'channel', ...target });
      const other = userActor({ id: 'ada', orgId: 'o1', roles: ['admin'] });
      says = 'failed';
      await hub.onActorChange(socket, other);
      expect(socket.topics.has(name)).toBe(false);
      told.push(moved);
      says = 'yes';
      await hub.onActorChange(socket, other);
      expect(socket.topics.has(name)).toBe(true);
      told.push(moved);
      hub.unsubscribe(socket, name);
      told.push(moved);
      // Once as it is held, once as it is let in again, once as it is gone.
      expect([presence, told]).toEqual([presence, presence ? [1, 2, 3] : [0, 0, 0]]);
    }
  });
});

test('the manifest names the channels that keep no roster, and adds nothing to any other', () => {
  const rows = new Map(describeChannels().map((row) => [row.name, row]));
  expect(rows.get('quiet-room')).toMatchObject({ events: true, presence: false });
  expect(Object.hasOwn(rows.get('shown-room') ?? {}, 'presence')).toBe(false);
});

describe('asking it who is there', () => {
  const ref = channelRef('quiet-page', { params: ['orgId'], presence: false });
  const params = { orgId: 'o1' };
  const refused = expect.objectContaining({ code: 'X_CHANNEL_DECLARATION_INVALID' });

  afterEach(() => resetPage());

  test('is refused by both hooks, and nothing is subscribed', () => {
    const { socket } = pageHarness();
    socket.open();
    const before = socket.frames().length;
    expect(() => usePresence(ref, params)).toThrow(refused);
    expect(() => usePresence(ref, params)).toThrow(/"quiet-page".*presence: false.*usePresence/);
    expect(() => useChannel(ref, params, { onPresence: () => undefined })).toThrow(refused);
    expect(socket.frames().length).toBe(before);
    const feed = useChannel(ref, params, { onEvent: () => undefined });
    expect(socket.frames().length).toBe(before + 1);
    feed.release();
  });

  test('is refused on a server render too, which would print the empty room', () => {
    resetPage();
    expect(() => usePresence(ref, params)).toThrow(refused);
  });

  test('the server half takes it from the ref, and is refused where it alone says so', () => {
    expect(channel(ref, { policy: OPEN_POLICY, events: true }).presence).toBe(false);
    expect(shown.presence).toBe(true);
    const half = channelRef('half-said', { params: ['orgId'] });
    for (const presence of [true, false]) {
      const init = { policy: OPEN_POLICY, events: true, presence };
      const fix = expect.stringContaining(
        `move presence: ${String(presence)} from the channel() call`,
      );
      expect(() => channel(half, init)).toThrow(expect.objectContaining({ fix }));
    }
  });

  test('a channel with no events has no roster to do without, so it may not say so', () => {
    const init = { params: ['orgId'], policy: OPEN_POLICY, presence: false } as const;
    expect(() => channel('no-events', init)).toThrow(/no-events.*declares no events/);
  });
});

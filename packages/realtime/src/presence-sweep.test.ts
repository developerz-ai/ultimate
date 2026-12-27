// The sweep beside the seats of its own node. It says who left by what the bus holds, and never of one whose
// join it did not know of as it read; a seat nobody holds any more is kept no longer than its entry lives.

import { expect, test } from 'bun:test';
import { frozenClock, userActor } from '@ultimat3/core';
import { type ChannelHub, topic } from './channel';
import { readPresence } from './channel-presence';
import { TransportUnavailableError } from './errors';
import { InProcessTransport } from './fanout';
import type { JsonObject } from './json';
import { PresenceRegistry } from './presence';
import { SocketRegistry, SyncSocket } from './socket';
import { microtasks } from './turns-fixture';

const TTL_MS = 30_000;
const ROOM = topic('presence-sweep', 'r1');
const away = (): TransportUnavailableError =>
  new TransportUnavailableError({ transport: 'memory', reason: 'away' });

/** One node, one open page of ada's, and what the room was told, in its order. */
function node() {
  const clock = frozenClock(0);
  const transport = new InProcessTransport({ clock });
  const sockets = new SocketRegistry({ clock });
  const told: string[] = [];
  const hub = {
    emit: async (_name: string, event: JsonObject) => {
      const said = readPresence(event);
      for (const { id, actorId } of said?.members ?? [])
        told.push(`${said?.presence} ${said?.presence === 'leave' ? id : actorId}`);
    },
  };
  const presence = new PresenceRegistry({
    transport,
    hub: hub as unknown as ChannelHub,
    clock,
    ttlMs: TTL_MS,
  });
  const actorOf = (id: string) => userActor({ id, orgId: 'o1', roles: ['member'] });
  const socket = new SyncSocket({
    ws: {
      send: (data) => data.length,
      close: () => undefined,
      subscribe: () => undefined,
      unsubscribe: () => undefined,
      getBufferedAmount: () => 0,
    },
    id: 's-1',
    clientBuildId: 'b',
    serverBuildId: 'b',
    actor: actorOf('ada'),
    clock,
  });
  sockets.add(socket);
  return {
    hub,
    presence,
    shared: transport.shared,
    told: () => told.splice(0),
    later: (ms: number) => clock.advance(ms),
    signIn: (id: string) => {
      socket.actor = actorOf(id);
    },
    take: (name = ROOM) => {
      sockets.joinTopic(socket, name);
      return presence.seats.settle(socket, name);
    },
    give: (name = ROOM) => {
      sockets.leaveTopic(socket, name);
      return presence.seats.settle(socket, name);
    },
    beat: () => presence.seats.settle(socket, ROOM, { beat: true }),
  };
}

test('one whose join was heard and is not confirmed yet is not said to leave', async () => {
  const at = node();
  const { emit } = at.hub;
  const confirmed = Promise.withResolvers<void>();
  at.hub.emit = async (name, event) => {
    await emit(name, event);
    if (readPresence(event)?.presence === 'join') await confirmed.promise;
  };
  const entering = at.take();
  await microtasks();
  expect(at.told()).toEqual(['join ada']);
  expect(await at.presence.sweep(ROOM)).toEqual([]);
  confirmed.resolve();
  await entering;
  expect(at.told()).toEqual([]);
  expect((await at.presence.roster(ROOM)).total).toBe(1);
});

test('one who came back while the sweep was reading is not said to leave', async () => {
  const at = node();
  await at.take();
  at.told();
  await at.shared.drop(`presence.${ROOM}`, 's-1');
  const { entries } = at.shared;
  const read = Promise.withResolvers<void>();
  at.shared.entries = async (key) => {
    at.shared.entries = entries;
    const found = await entries.call(at.shared, key);
    await read.promise;
    return found;
  };
  const sweeping = at.presence.sweep(ROOM);
  await at.beat();
  expect(at.told()).toEqual(['join ada']);
  read.resolve();
  expect(await sweeping).toEqual([]);
  expect(at.told()).toEqual([]);
});

test('a page that goes through rooms on a bus that drops nobody keeps none of them', async () => {
  const at = node();
  const { drop } = at.shared;
  const rooms = Array.from({ length: 20 }, (_, nr) => topic('presence-sweep', `cycle-${nr}`));
  at.shared.drop = async () => {
    throw away();
  };
  for (const name of rooms) {
    await at.take(name);
    await expect(at.give(name)).rejects.toBeUltimateError('X_TRANSPORT_UNAVAILABLE');
  }
  at.told();
  await at.presence.sweepAll();
  // Their entries are on the bus: what is known of them is what takes the seat up again.
  expect([at.presence.seats.size, at.told()]).toEqual([20, []]);
  at.shared.drop = drop;
  at.later(TTL_MS);
  await at.presence.sweepAll();
  expect([at.presence.seats.size, at.presence.rooms]).toEqual([0, 0]);
  expect(at.told()).toEqual(rooms.map(() => 'leave s-1'));
});

test('a page that takes the seat again before that goes on from what is known', async () => {
  const at = node();
  const { drop } = at.shared;
  await at.take();
  at.shared.drop = async () => {
    throw away();
  };
  await expect(at.give()).rejects.toBeUltimateError('X_TRANSPORT_UNAVAILABLE');
  at.shared.drop = drop;
  at.later(TTL_MS - 1);
  await at.presence.sweepAll();
  at.signIn('bob');
  at.told();
  await at.take();
  expect(at.told()).toEqual(['leave s-1', 'join bob']);
  // It is a seat that is held from here on, however long ago it was given up on.
  at.later(TTL_MS - 1);
  await at.beat();
  await at.presence.sweepAll();
  expect(at.presence.seats.size).toBe(1);
});

test('a seat that is being taken again as its time is up is not forgotten under the step', async () => {
  const at = node();
  const { drop, put } = at.shared;
  await at.take();
  at.shared.drop = async () => {
    throw away();
  };
  await expect(at.give()).rejects.toBeUltimateError('X_TRANSPORT_UNAVAILABLE');
  at.shared.drop = drop;
  at.later(TTL_MS);
  const stored = Promise.withResolvers<void>();
  at.shared.put = async (...args) => {
    await stored.promise;
    await put.apply(at.shared, args);
  };
  const taking = at.take();
  at.presence.seats.prune();
  expect(at.presence.seats.size).toBe(1);
  stored.resolve();
  await taking;
  at.shared.put = put;
  await at.give();
  expect([at.presence.seats.size, at.told().at(-1)]).toEqual([0, 'leave s-1']);
});

test('one the sweep said to be gone is said to come as the page takes the seat again', async () => {
  const at = node();
  const { drop } = at.shared;
  await at.take();
  // The entry goes, and the node is told that it does not.
  at.shared.drop = async (...args) => {
    await drop.apply(at.shared, args);
    throw away();
  };
  await expect(at.give()).rejects.toBeUltimateError('X_TRANSPORT_UNAVAILABLE');
  at.shared.drop = drop;
  await at.presence.sweepAll();
  expect(at.told()).toEqual(['join ada', 'leave s-1']);
  await at.take();
  expect(at.told()).toEqual(['join ada']);
});

test('a leave of more members than one frame carries is said in one go, before who comes back', async () => {
  const at = node();
  const { emit } = at.hub;
  const said: string[] = [];
  const first = Promise.withResolvers<void>();
  at.hub.emit = async (name, event) => {
    await emit(name, event);
    const { presence, members } = readPresence(event) ?? {};
    said.push(`${presence} ${members?.length}`);
    if (presence === 'leave') await first.promise;
  };
  const ids = Array.from({ length: 4_097 }, (_, nr) => `m-${nr}`);
  const value = JSON.stringify({ actorId: 'ada', meta: {}, updatedAt: 0 });
  for (const id of ids) await at.shared.put(`presence.${ROOM}`, id, value, TTL_MS);
  await at.presence.sweep(ROOM);
  at.later(TTL_MS);
  const sweeping = at.presence.sweep(ROOM);
  await microtasks();
  await at.presence.join(ROOM, { id: 'm-4096', actorId: 'm-4096' });
  first.resolve();
  await sweeping;
  expect(said).toEqual(['leave 4096', 'leave 1', 'join 1']);
});

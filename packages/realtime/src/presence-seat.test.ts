// Seats, rooms and the bus walked at random: sockets come, beat, leave and close, their actors change, the
// policy says yes, no or nothing, and every step of the bus may fail before or after it did what it does.
// At rest the bus, the room and what each page shows are the seats, and nobody was ever announced who was
// not let in.

import { afterAll, expect, test } from 'bun:test';
import { type Actor, frozenClock, installLogSink, userActor } from '@ultimat3/core';
import { RingChangeBuffer } from './change-buffer';
import { ChannelHub } from './channel';
import { channel } from './channel-decl';
import { readPresence } from './channel-presence';
import { clearChannels } from './channel-registry';
import { ChannelSids } from './channel-sids';
import { TransportUnavailableError } from './errors';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { PresenceRegistry } from './presence';
import { SocketRegistry, SyncSocket } from './socket';
import { actorChangeHandler } from './sync-actor-change';
import { frameRouter } from './sync-frames';
import { decode, type Frame, PROTOCOL_VERSION } from './sync-protocol';
import { microtasks } from './turns-fixture';

const TTL_MS = 30_000;
const NAMES = ['ada', 'bob', 'cleo'] as const;

/** The policy of the walk under way: a room's guard has nothing of a test's but what is about it. */
let policy: () => Promise<boolean> = async () => true;
const room = channel('seat-walk', {
  params: [],
  events: true,
  policy: {
    kind: 'allow',
    label: 'room:read',
    permissions: [],
    children: [],
    run: ({ row }) =>
      row === true ? { allowed: true } : { allowed: false, code: 'X_FORBIDDEN', reason: 'no' },
  },
  row: () => policy(),
});
const ROOM = room.topic({});
afterAll(() => clearChannels());

/** Numbers of a seed, the same ones each time (mulberry32). */
function numbersOf(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

interface Page {
  readonly socket: SyncSocket;
  /** Who the page shows, by the frames it was sent. */
  readonly shown: Map<string, string | null>;
}

const away = (reason: string): TransportUnavailableError =>
  new TransportUnavailableError({ transport: 'memory', reason });

/** One walk. `faults`: of a hundred steps of the bus, how many fail. What is wrong at its end. */
async function walk(seed: number, faults: number): Promise<readonly string[]> {
  const pick = numbersOf(seed);
  const wrong: string[] = [];
  let failing = faults;
  let settled = false;
  const clock = frozenClock(0);
  const transport = new InProcessTransport({ clock });
  const pause = (): Promise<void> => microtasks(pick(6));
  /** Every step of the bus takes its time, and some fail, half of them once it was done. */
  const shaky =
    <A extends readonly unknown[], R>(call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      await pause();
      const fails = pick(100) < failing;
      if (fails && pick(2) === 0) throw away('refused');
      const answer = await call(...args);
      await pause();
      if (fails) throw away('stored, and refused');
      return answer;
    };
  const { shared } = transport;
  /** Per member, the removals refused one after the other. Three, and it is left to expire. */
  const refused = new Map<string, number>();
  const drop = shaky(shared.drop.bind(shared));
  shared.put = shaky(shared.put.bind(shared));
  shared.touch = shaky(shared.touch.bind(shared));
  shared.drop = async (key, id) => {
    refused.set(id, (refused.get(id) ?? 0) + 1);
    await drop(key, id);
    refused.delete(id);
  };
  /** Who the others were told is there, whether the sender knows that they were or not. */
  const heard = new Map<string, string | null>();
  const publish = transport.publish.bind(transport);
  transport.publish = shaky(async (subject, payload) => {
    const frame = decode(payload);
    const told = frame.type === 'events' ? readPresence(frame.event) : null;
    for (const { id, actorId } of told?.members ?? []) {
      if (told?.presence === 'leave') heard.delete(id);
      else heard.set(id, actorId);
    }
    await publish(subject, payload);
  });
  policy = async () => {
    await pause();
    const verdict = settled ? 0 : pick(6);
    if (verdict === 1) throw away('the policy could not be asked');
    return verdict !== 2;
  };

  const sockets = new SocketRegistry({ clock });
  const hub = new ChannelHub({ transport, sockets, channels: [room] });
  const presence = new PresenceRegistry({ transport, hub, clock, ttlMs: TTL_MS });
  const elsewhere = new PresenceRegistry({ transport, clock, ttlMs: TTL_MS });
  /** Per socket, whether the last look at its seat ended well. */
  const ended = new Map<string, boolean>();
  const settle = presence.seats.settle.bind(presence.seats);
  presence.seats.settle = (socket, ...rest) => {
    const work = settle(socket, ...rest);
    work.then(
      () => ended.set(socket.id, true),
      () => ended.set(socket.id, false),
    );
    return work;
  };
  const channelSids = new ChannelSids();
  const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
  const route = frameRouter({ hub, registry, buildId: 'b', presence, channelSids });
  const askAgain = (): void => undefined;
  const deps = { sockets, hub, registry, channelSids, presence, askAgain };
  const changed = actorChangeHandler(deps);
  const emit = hub.emit.bind(hub);
  const announced = new Set<string>();
  hub.emit = async (name, event) => {
    const told = readPresence(event);
    for (const { id, actorId } of told?.members ?? []) {
      const socket = sockets.get(id);
      const isIn = socket?.topics.has(ROOM) === true && socket.actorId === actorId;
      if (told?.presence === 'join' && !isIn) wrong.push(`${actorId} announced, and not let in`);
      if (told?.presence === 'join') announced.add(id);
      else if (!announced.has(id)) wrong.push(`${id} said to leave, and never announced`);
    }
    await emit(name, event);
  };

  let opened = 0;
  const all: SyncSocket[] = [];
  const member = (): Actor =>
    userActor({ id: NAMES[pick(NAMES.length)] ?? 'ada', orgId: 'o1', roles: [`r${pick(2)}`] });
  const open = (): Page => {
    const shown = new Map<string, string | null>();
    opened += 1;
    const socket = new SyncSocket({
      ws: {
        send: (data) => {
          const frame = decode(data);
          const told = frame.type === 'events' ? readPresence(frame.event) : null;
          if (told?.presence === 'sync') shown.clear();
          for (const { id, actorId } of told?.members ?? []) {
            if (told?.presence === 'leave') shown.delete(id);
            else shown.set(id, actorId);
          }
          return data.length;
        },
        close: () => undefined,
        subscribe: () => undefined,
        unsubscribe: () => undefined,
        getBufferedAmount: () => 0,
      },
      id: `s-${opened}`,
      clientBuildId: 'b',
      serverBuildId: 'b',
      actor: member(),
      clock,
    });
    sockets.add(socket);
    all.push(socket);
    return { socket, shown };
  };
  const target = { kind: 'channel', channel: room.name, params: {} } as const;
  const ask = (page: Page, op: 'add' | 'drop'): Promise<void> => {
    const frame: Frame = { type: 'subscribe', v: PROTOCOL_VERSION, op, sid: 'c-1', target };
    return route(page.socket, frame);
  };
  const pages = Array.from({ length: 4 }, open);
  const going: Promise<unknown>[] = [];
  const close = (at: number, page: Page): void => {
    page.socket.close(1000, 'gone');
    hub.unsubscribe(page.socket, ROOM);
    sockets.remove(page.socket.id);
    going.push(...presence.seats.close(page.socket));
    pages[at] = open();
  };
  for (let step = 0; step < 24; step += 1) {
    const at = pick(pages.length);
    const page = pages[at];
    if (page === undefined) return expect.unreachable('a page');
    const what = pick(10);
    if (what < 4) going.push(ask(page, 'add'));
    else if (what < 5) going.push(ask(page, 'drop'));
    else if (what < 9) going.push(changed(page.socket.id, member()));
    else close(at, page);
    await pause();
  }

  // Nothing fails any more, and the policy answers. What is under way ends as it does.
  failing = 0;
  settled = true;
  await Promise.allSettled(going);
  await microtasks(60);
  const beats = async (): Promise<void> => {
    for (const page of pages) if (hub.topicsOf(page.socket).includes(ROOM)) await ask(page, 'add');
    await microtasks(20);
  };
  const wanted = (socket: SyncSocket): string | null | undefined =>
    !socket.closed && socket.topics.has(ROOM) ? socket.actorId : undefined;
  const onBus = async () => {
    const kept = new Map<string, string | null>();
    for (const { id, actorId } of await elsewhere.list(ROOM)) kept.set(id, actorId);
    return kept;
  };
  // A look that ended well left the bus and the room right, with no beat and no expiry to thank for it.
  const kept = await onBus();
  for (const socket of all) {
    if (ended.get(socket.id) !== true) continue;
    const [want, bus, others] = [wanted(socket), kept.get(socket.id), heard.get(socket.id)];
    if (bus !== want) wrong.push(`${socket.id} settled: the bus has ${bus}, not ${want}`);
    if (others !== want) wrong.push(`${socket.id} settled: the room heard ${others}, not ${want}`);
  }
  if (faults === 0 && [...ended.values()].includes(false)) wrong.push('failed with no fault');

  const compare = async (when: string): Promise<void> => {
    const text = (of: Iterable<readonly [string, string | null]>): string =>
      [...of]
        .map(([id, actorId]) => `${id}:${actorId}`)
        .sort()
        .join(' ');
    const seats = pages.filter(({ socket }) => socket.topics.has(ROOM));
    const truth = text(seats.map(({ socket }) => [socket.id, socket.actorId]));
    // Beside them the bus has whom it refused to let go of three times, and nobody else.
    const isSeated = (id: string): boolean => seats.some(({ socket }) => socket.id === id);
    const left = [...(await onBus())].filter(([id]) => isSeated(id) || (refused.get(id) ?? 0) < 3);
    const roster = (await presence.list(ROOM)).map(({ id, actorId }) => [id, actorId] as const);
    const seen: (readonly [string, string])[] = [
      ['the bus', text(left)],
      ['the roster', text(roster)],
      ...seats.map(({ socket, shown }) => [socket.id, text(shown)] as const),
    ];
    for (const [who, has] of seen)
      if (has !== truth) wrong.push(`${when}, ${who}: ${has} not ${truth}`);
  };
  // One beat of each page that has a seat, and all of it is right.
  await beats();
  await compare('after a beat');
  for (const [at, page] of pages.entries()) close(at, page);
  await microtasks(60);
  await compare('all gone');
  // Whom the bus kept expires, and the room is told.
  clock.advance(TTL_MS + 1);
  await presence.sweepAll();
  await microtasks(20);
  if ((await onBus()).size > 0) wrong.push('somebody is on the bus for ever');
  if (heard.size > 0) wrong.push(`the room still shows ${[...heard.values()].join()}`);
  return wrong;
}

test.each([
  ['a bus that holds', 0],
  ['one that fails now and then', 12],
  ['one that is mostly away', 60],
])('at rest everybody sees the seats, over %s', async (_bus, faults) => {
  const release = installLogSink(() => undefined);
  try {
    for (let seed = 1; seed <= 150; seed += 1) {
      const wrong = await walk(seed, faults);
      expect({ seed, wrong }).toEqual({ seed, wrong: [] });
    }
  } finally {
    release();
  }
});

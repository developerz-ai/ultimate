// Seats, rooms and the bus walked at random, on two nodes: sockets come to rooms, beat, leave and close,
// their actors change, the policy says yes, no or nothing, both nodes sweep, time goes by, and every step of
// the bus may fail before or after it did what it does. At rest all of it shows the seats.

import { afterAll, expect, test } from 'bun:test';
import { type Actor, frozenClock, installLogSink, userActor } from '@ultimat3/core';
import { RingChangeBuffer } from './change-buffer';
import { ChannelHub, type Topic } from './channel';
import { channel } from './channel-decl';
import { readPresence } from './channel-presence';
import { clearChannels } from './channel-registry';
import { ChannelSids } from './channel-sids';
import { TransportUnavailableError } from './errors';
import { InProcessTransport, type Transport } from './fanout';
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
  params: ['nr'],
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
const NUMBERS = ['1', '2', '3'] as const;
const ROOMS = NUMBERS.map((nr) => room.topic({ nr }));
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

type Roster = Map<string, string | null>;
interface Page {
  readonly socket: SyncSocket;
  /** Whom the page shows in each room, by the frames it was sent. */
  readonly shown: Map<string, Roster>;
}

const away = (reason: string): TransportUnavailableError =>
  new TransportUnavailableError({ transport: 'memory', reason });
const rosterOf = (of: Map<string, Roster>, name: string): Roster => {
  const roster = of.get(name) ?? new Map<string, string | null>();
  of.set(name, roster);
  return roster;
};
const textOf = (of: Iterable<readonly [string, string | null]>): string =>
  [...of]
    .map(([id, actorId]) => `${id}:${actorId}`)
    .sort()
    .join(' ');

/** One walk. `faults`: of a hundred steps of the bus, how many fail. What is wrong at its end. */
async function walk(seed: number, faults: number): Promise<readonly string[]> {
  const pick = numbersOf(seed);
  const wrong: string[] = [];
  let failing = faults;
  let settled = false;
  const clock = frozenClock(0);
  const now = (): number => clock.now().getTime();
  const bus = new InProcessTransport({ clock });
  const pause = (): Promise<void> => microtasks(pick(6));
  /** Every step of the bus takes its time, and some fail, half of them once it was done. */
  const shaky =
    <A extends readonly unknown[], R>(
      call: (...args: A) => Promise<R>,
      lost?: (...args: A) => void,
    ) =>
    async (...args: A): Promise<R> => {
      await pause();
      const fails = pick(100) < failing;
      if (fails && pick(2) === 0) {
        lost?.(...args);
        throw away('refused');
      }
      const answer = await call(...args);
      await pause();
      if (fails) throw away('stored, and refused');
      return answer;
    };
  policy = async () => {
    await pause();
    const verdict = settled ? 0 : pick(6);
    if (verdict === 1) throw away('the policy could not be asked');
    return verdict !== 2;
  };

  /** What the bus has of a seat, `key member`: until when, and since which step without a break. */
  const stored = new Map<string, { until: number; readonly since: number }>();
  let steps = 0;
  const has = (seat: string): boolean => (stored.get(seat)?.until ?? 0) > now();
  /** Per seat, the removals refused one after the other. Three, and it is left to expire. */
  const refused = new Map<string, number>();
  /** Whom the rooms were told of, as a peer hears it. */
  const heard = new Map<string, Roster>();
  /** Every member a peer was told of, or may have been. */
  const known = new Set<string>();
  /** Seats whose end another node's sweep said last: it may have read before they came back. */
  const endedElsewhere = new Set<string>();

  const nodeOf = (nr: number) => {
    const sockets = new SocketRegistry({ clock });
    /** Since which step each sweep of this node that is under way reads. */
    const sweeps = new Set<number>();
    const isIn = (name: string, id: string, actorId: string | null): boolean => {
      const socket = sockets.get(id);
      return socket?.topics.has(name) === true && socket.actorId === actorId;
    };
    /** The words of one frame, as a peer receives it or as the bus loses it. */
    const word = (payload: string, isLost: boolean): void => {
      const frame = decode(payload);
      const told = frame.type === 'events' ? readPresence(frame.event) : null;
      if (frame.type !== 'events' || told === null) return;
      const roster = rosterOf(heard, frame.channel);
      for (const { id, actorId } of told.members) {
        const seat = `${frame.channel} ${id}`;
        if (told.presence === 'join') known.add(`${seat} ${actorId}`);
        if (isLost) continue;
        if (told.presence === 'join') {
          roster.set(id, actorId);
          endedElsewhere.delete(seat);
          continue;
        }
        // A seat's own word names the actor, a sweep's does not.
        const shown = roster.get(id);
        if (actorId !== null && !known.has(`${seat} ${actorId}`))
          wrong.push(`${seat}: ${actorId} said to leave, and never announced`);
        if (actorId !== null && shown !== undefined && shown !== actorId)
          wrong.push(`${seat}: ${actorId} said to leave, and ${shown} is there`);
        roster.delete(id);
        if (actorId === null && !id.startsWith(`${nr}-`)) endedElsewhere.add(seat);
      }
    };
    const send = shaky(
      async (subject: string, payload: string) => {
        word(payload, false);
        await bus.publish(subject, payload);
      },
      (_subject, payload) => word(payload, true),
    );
    let line: Promise<unknown> = Promise.resolve();
    const { shared } = bus;
    const drop = shaky(async (key: string, id: string) => {
      stored.delete(`${key} ${id}`);
      await shared.drop(key, id);
    });
    const transport: Transport = {
      name: 'walk',
      // One connection keeps the order of what it is given.
      publish: (subject, payload) => {
        const frame = decode(payload);
        const told = frame.type === 'events' ? readPresence(frame.event) : null;
        const name = frame.type === 'events' ? frame.channel : '';
        for (const { id, actorId } of told?.members ?? []) {
          if (told?.presence === 'join' && !isIn(name, id, actorId))
            wrong.push(`${name} ${id}: ${actorId} announced, and not let in`);
          const seat = `presence.${name} ${id}`;
          const since = has(seat) ? (stored.get(seat)?.since ?? 0) : steps;
          if (told?.presence === 'leave' && actorId === null && since < Math.min(...sweeps))
            wrong.push(`${name} ${id}: said to be gone, and on the bus all the while`);
        }
        const sent = line.then(() => send(subject, payload));
        line = sent.catch(() => undefined);
        return sent;
      },
      subscribe: (subject, handler) => bus.subscribe(subject, handler),
      shared: {
        put: shaky(async (key, id, value, ttlMs) => {
          const seat = `${key} ${id}`;
          steps += 1;
          const since = has(seat) ? (stored.get(seat)?.since ?? steps) : steps;
          stored.set(seat, { until: now() + ttlMs, since });
          await shared.put(key, id, value, ttlMs);
        }),
        touch: shaky(async (key, id, ttlMs) => {
          const entry = stored.get(`${key} ${id}`);
          if (entry !== undefined && has(`${key} ${id}`)) entry.until = now() + ttlMs;
          return await shared.touch(key, id, ttlMs);
        }),
        drop: async (key, id) => {
          const seat = `${key} ${id}`;
          refused.set(seat, (refused.get(seat) ?? 0) + 1);
          await drop(key, id);
          refused.delete(seat);
        },
        entries: shaky((key) => shared.entries(key)),
      },
      onReconnect: () => () => undefined,
      close: async () => undefined,
    };
    const hub = new ChannelHub({ transport, sockets, channels: [room] });
    const presence = new PresenceRegistry({
      transport,
      hub,
      clock,
      ttlMs: TTL_MS,
      nodeId: `n-${(nr + seed) % 2}`,
    });
    /** Per seat, whether the last look at it ended well. */
    const ended = new Map<string, boolean>();
    const settle = presence.seats.settle.bind(presence.seats);
    presence.seats.settle = (socket, name, options) => {
      const work = settle(socket, name, options);
      const seat = `${name} ${socket.id}`;
      work.then(
        () => ended.set(seat, true),
        () => ended.set(seat, false),
      );
      return work;
    };
    const channelSids = new ChannelSids();
    const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
    const askAgain = (): void => undefined;
    return {
      nr,
      sockets,
      hub,
      presence,
      ended,
      route: frameRouter({ hub, registry, buildId: 'b', presence, channelSids }),
      changed: actorChangeHandler({ sockets, hub, registry, channelSids, presence, askAgain }),
      sweep: async (): Promise<void> => {
        steps += 1;
        const began = steps;
        sweeps.add(began);
        try {
          await presence.sweepAll();
        } finally {
          sweeps.delete(began);
        }
      },
      pages: [] as Page[],
      /** Every socket there was. */
      all: [] as SyncSocket[],
    };
  };
  type Node = ReturnType<typeof nodeOf>;
  const nodes = [nodeOf(0), nodeOf(1)] as const;
  const elsewhere = new PresenceRegistry({ transport: bus, clock, ttlMs: TTL_MS });

  const member = (): Actor =>
    userActor({ id: NAMES[pick(NAMES.length)] ?? 'ada', orgId: 'o1', roles: [`r${pick(2)}`] });
  const open = (node: Node): Page => {
    const shown = new Map<string, Roster>();
    const socket = new SyncSocket({
      ws: {
        send: (data) => {
          const frame = decode(data);
          const told = frame.type === 'events' ? readPresence(frame.event) : null;
          if (frame.type !== 'events' || told === null) return data.length;
          const roster = rosterOf(shown, frame.channel);
          if (told.presence === 'sync') roster.clear();
          for (const { id, actorId } of told.members) {
            if (told.presence === 'leave') roster.delete(id);
            else roster.set(id, actorId);
          }
          return data.length;
        },
        close: () => undefined,
        subscribe: () => undefined,
        unsubscribe: () => undefined,
        getBufferedAmount: () => 0,
      },
      id: `${node.nr}-${node.all.length}`,
      clientBuildId: 'b',
      serverBuildId: 'b',
      actor: member(),
      clock,
    });
    node.sockets.add(socket);
    node.all.push(socket);
    return { socket, shown };
  };
  const ask = (node: Node, { socket }: Page, op: 'add' | 'drop', nr: string): Promise<void> => {
    const target = { kind: 'channel', channel: room.name, params: { nr } } as const;
    const frame: Frame = { type: 'subscribe', v: PROTOCOL_VERSION, op, sid: `c-${nr}`, target };
    return node.route(socket, frame);
  };
  const going: Promise<unknown>[] = [];
  const close = (node: Node, { socket }: Page): void => {
    socket.close(1000, 'gone');
    for (const name of node.hub.topicsOf(socket)) node.hub.unsubscribe(socket, name);
    node.sockets.remove(socket.id);
    going.push(...node.presence.seats.close(socket));
  };
  for (const node of nodes) node.pages.push(open(node), open(node));
  for (let step = 0; step < 32; step += 1) {
    const node = nodes[pick(2)] ?? nodes[0];
    const at = pick(2);
    const page = node.pages[at];
    if (page === undefined) return expect.unreachable('a page');
    const nr = NUMBERS[pick(NUMBERS.length)] ?? '1';
    const what = pick(16);
    if (what < 5) going.push(ask(node, page, 'add', nr));
    else if (what < 8) going.push(ask(node, page, 'drop', nr));
    else if (what < 11) going.push(node.changed(page.socket.id, member()));
    else if (what < 14) going.push(node.sweep());
    else if (what < 15) clock.advance(TTL_MS / 2);
    else {
      close(node, page);
      node.pages[at] = open(node);
    }
    await pause();
  }

  // Nothing fails any more, and the policy answers. What is under way ends as it does.
  failing = 0;
  settled = true;
  await Promise.allSettled(going);
  await microtasks(80);
  const wanted = (socket: SyncSocket, name: string): string | null | undefined =>
    !socket.closed && socket.topics.has(name) ? socket.actorId : undefined;
  const onBus = async (name: Topic): Promise<Roster> =>
    new Map((await elsewhere.list(name)).map(({ id, actorId }) => [id, actorId]));
  // A look that ended well left the bus and the room right, with no beat and no expiry to thank for it.
  for (const name of ROOMS) {
    const kept = await onBus(name);
    for (const { ended, all } of nodes)
      for (const socket of all) {
        const seat = `${name} ${socket.id}`;
        const isExpired = stored.has(`presence.${seat}`) && !has(`presence.${seat}`);
        if (ended.get(seat) !== true || isExpired) continue;
        const want = wanted(socket, name);
        const [has_, others] = [kept.get(socket.id), rosterOf(heard, name).get(socket.id)];
        if (has_ !== want) wrong.push(`${seat} settled: the bus has ${has_}, not ${want}`);
        // The next beat of a page is what puts another node's word right.
        if (others !== want && !(others === undefined && endedElsewhere.has(seat)))
          wrong.push(`${seat} settled: the room heard ${others}, not ${want}`);
      }
  }
  if (faults === 0 && nodes.some(({ ended }) => [...ended.values()].includes(false)))
    wrong.push('failed with no fault');

  const beats = async (): Promise<void> => {
    // Twice: whom a page is sent is who beat before it.
    for (const node of [...nodes, ...nodes])
      for (const page of node.pages)
        for (const [at, name] of ROOMS.entries())
          if (node.hub.topicsOf(page.socket).includes(name))
            await ask(node, page, 'add', NUMBERS[at] ?? '1');
    await microtasks(40);
  };
  const compare = async (when: string): Promise<void> => {
    for (const name of ROOMS) {
      const seats = nodes.flatMap(({ nr, pages }) =>
        pages.filter(({ socket }) => socket.topics.has(name)).map((page) => ({ nr, ...page })),
      );
      const truth = seats.map(({ socket }) => [socket.id, socket.actorId] as const);
      const isSeated = (id: string): boolean => seats.some(({ socket }) => socket.id === id);
      // Beside them the bus has whom it refused to let go of three times, and nobody else.
      const bus = [...(await onBus(name))];
      const left = bus.filter(([id]) => !isSeated(id));
      for (const [id] of left)
        if ((refused.get(`presence.${name} ${id}`) ?? 0) < 3) wrong.push(`${when}: ${id} is left`);
      const same = (who: string, of: Iterable<readonly [string, string | null]>, nr?: number) => {
        // Those are shown by the other node alone, until they expire.
        const others = left.filter(([id]) => nr === undefined || !id.startsWith(`${nr}-`));
        const [shown, want] = [textOf(of), textOf([...truth, ...others])];
        if (shown !== want) wrong.push(`${when}, ${name}, ${who}: ${shown} not ${want}`);
      };
      same('the bus', bus);
      for (const { nr, presence } of nodes) {
        const { members } = await presence.roster(name);
        same(
          `the roster of ${nr}`,
          members.map(({ id, actorId }) => [id, actorId] as const),
          nr,
        );
      }
      for (const { nr, socket, shown } of seats) same(socket.id, rosterOf(shown, name), nr);
    }
  };
  const sweeps = async (): Promise<void> => {
    // The one that leads tells the other in its next pass whom it saw.
    for (const node of [...nodes, ...nodes, ...nodes]) await node.sweep();
    await microtasks(40);
  };
  // One beat of each page that has a seat, and all of it is right.
  await beats();
  await compare('after a beat');
  // Whom the bus kept expires, the pages open as they are, and their nodes know of nobody but the seats.
  clock.advance(TTL_MS);
  await sweeps();
  await beats();
  await compare('after the expiry');
  for (const { nr, presence, pages } of nodes) {
    const held = pages.reduce((sum, { socket }) => sum + socket.topics.size, 0);
    if (presence.seats.size !== held)
      wrong.push(`node ${nr} keeps ${presence.seats.size} seats, and has ${held}`);
  }
  for (const node of nodes) for (const page of node.pages.splice(0)) close(node, page);
  await microtasks(80);
  await compare('all gone');
  clock.advance(TTL_MS);
  await sweeps();
  for (const { nr, presence } of nodes)
    if (presence.seats.size + presence.rooms > 0) wrong.push(`node ${nr} keeps something for ever`);
  for (const [name, roster] of heard)
    if (roster.size > 0) wrong.push(`${name} still shows ${textOf(roster)}`);
  for (const name of ROOMS)
    for (const id of (await onBus(name)).keys()) wrong.push(`the bus keeps ${id} in ${name}`);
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

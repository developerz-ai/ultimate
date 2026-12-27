// A socket whose actor changed, and the channel seats it holds. One that is told from the last by
// nothing a policy may ask goes on as before. Any other hears nothing on a seat until its policy has
// answered for them; then what was missed, in order, or the gap a page knows from any other loss.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { type Actor, type ActorFactMap, userActor, withFacts } from '@ultimat3/core';
import { clearRegistry, entity, text, uuid } from '@ultimat3/entity';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, formatLsn } from './changefeed';
import { ChannelHub } from './channel';
import { channel } from './channel-decl';
import { clearChannels } from './channel-registry';
import { ChannelSids } from './channel-sids';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { PresenceRegistry } from './presence';
import { SocketRegistry, SyncSocket, type WsLike } from './socket';
import { actorChangeHandler } from './sync-actor-change';
import { frameRouter } from './sync-frames';
import { decode, type Frame, PROTOCOL_VERSION } from './sync-protocol';
import { turns } from './turns-fixture';

const messages = entity('channel_hold_messages', {
  columns: { id: uuid().primaryKey(), roomId: text(), body: text() },
});
type Verdict = 'yes' | 'no' | 'failed';
let says: Verdict = 'yes';
/** The questions the policy store was asked and has not answered. */
let asked: (() => void)[] = [];
let slow = false;

const room = channel('hold-room', {
  params: ['roomId'],
  catchUp: { name: 'holdRoom' },
  records: [messages],
  events: true,
  policy: {
    kind: 'allow',
    label: 'room:read',
    permissions: [],
    children: [],
    run: () =>
      says === 'yes'
        ? { allowed: true }
        : { allowed: false, code: 'X_FORBIDDEN', reason: 'not in the room' },
  },
  row: async () => {
    if (slow) await new Promise<void>((resolve) => asked.push(resolve));
    if (says === 'failed') void JSON.parse('{');
    return { roomId: 'r1' };
  },
});

beforeEach(() => {
  says = 'yes';
  asked = [];
  slow = false;
});
afterAll(() => {
  clearRegistry();
  clearChannels();
});

const member = (id: string, roles: readonly string[] = ['member']): Actor =>
  userActor({ id, orgId: 'o1', roles });
/** The oldest question answered, or the newest. */
const answer = async (verdict: Verdict, which: 'oldest' | 'newest' = 'oldest'): Promise<void> => {
  await turns(1);
  says = verdict;
  (which === 'oldest' ? asked.shift() : asked.pop())?.();
  await turns(1);
};

let position = 0;
const wrote = (body: string): ChangeEvent => {
  position += 1;
  const id = `00000000-0000-4000-8000-${String(position).padStart(12, '0')}`;
  const facts = { txid: String(position), orgId: null, at: 1_000, write: null, before: null };
  const after = { id, roomId: 'r1', body };
  return {
    ...facts,
    table: 'channel_hold_messages',
    op: 'insert',
    after,
    lsn: formatLsn(position),
  };
};

const TARGET = { kind: 'channel', channel: 'hold-room', params: { roomId: 'r1' } } as const;

/** One node and one page of `who`, seated on the room unless told not to be. */
async function world({ ringSize = 8, seated = true, who = member('ada') } = {}) {
  const sockets = new SocketRegistry();
  const hub = new ChannelHub({ transport: new InProcessTransport(), sockets, ringSize });
  const frames: Frame[] = [];
  let buffered = 0;
  const ws: WsLike = {
    send: (data) => {
      frames.push(decode(data));
      return data.length;
    },
    close: () => undefined,
    subscribe: () => undefined,
    unsubscribe: () => undefined,
    getBufferedAmount: () => buffered,
  };
  const socket = new SyncSocket({
    ws,
    id: 's-1',
    clientBuildId: 'b',
    serverBuildId: 'b',
    actor: who,
  });
  sockets.add(socket);
  // Another member keeps the room open, whatever becomes of the page.
  const other = new SyncSocket({
    ws: { ...ws, send: (data) => data.length, getBufferedAmount: () => 0 },
    id: 's-2',
    clientBuildId: 'b',
    serverBuildId: 'b',
    actor: member('eve'),
  });
  sockets.add(other);
  await hub.subscribeChannel(other, TARGET);
  if (seated) await hub.subscribeChannel(socket, TARGET);
  frames.length = 0;
  slow = true;
  /** What the page was told, as it reads it: bodies of rows, events, gaps. */
  const heard = (): readonly string[] =>
    frames.flatMap((frame) => {
      if (frame.type === 'replay-gap') return ['gap'];
      if (frame.type === 'events') return ['event'];
      if (frame.type !== 'records') return [frame.type];
      return Object.values(frame.adopt ?? {}).flatMap((rows) =>
        Object.values(rows).map((row) => String(row['body'])),
      );
    });
  return {
    hub,
    sockets,
    socket,
    heard,
    write: (...bodies: string[]) => {
      for (const body of bodies) hub.deliverChange(wrote(body));
    },
    say: () => hub.publishEvent(room, { roomId: 'r1' }, { typing: true }),
    /** The page's socket takes nothing more, until it has drained. */
    fill: () => {
      buffered = Number.MAX_SAFE_INTEGER;
    },
    drain: () => {
      buffered = 0;
      sockets.gapRepairs.repairAll(socket);
    },
  };
}

describe('a renewed grant that changes nothing', () => {
  test('holds nothing and announces nothing, while the policy is asked again', async () => {
    const at = await world();
    const deciding = at.hub.onActorChange(at.socket, member('ada'));
    at.write('one');
    await at.say();
    expect(at.heard()).toEqual(['one', 'event']);
    await answer('yes');
    expect(await deciding).toEqual([]);
    at.write('two');
    expect(at.heard()).toEqual(['one', 'event', 'two']);
  });
});

describe('an actor who may be another to a policy', () => {
  const facts = { mayRead: () => true } as unknown as ActorFactMap;
  test.each([
    ['somebody else', member('ada'), member('bob')],
    ['one with other roles', member('ada'), member('ada', [])],
    [
      'one nobody can tell from the last',
      withFacts(member('ada'), facts),
      withFacts(member('ada'), facts),
    ],
  ])('hears nothing before the yes, and then all of it in order: %s', async (_who, was, is) => {
    const at = await world({ who: was });
    at.write('before');
    const deciding = at.hub.onActorChange(at.socket, is);
    at.write('one', 'two');
    await at.say();
    at.write('three');
    expect(at.heard()).toEqual(['before']);
    await answer('yes');
    expect(await deciding).toEqual([]);
    at.write('four');
    expect(at.heard()).toEqual(['before', 'one', 'two', 'three', 'four']);
  });

  test('is told of the gap where more was missed than the node keeps', async () => {
    const at = await world({ ringSize: 2 });
    const deciding = at.hub.onActorChange(at.socket, member('bob'));
    at.write('one', 'two', 'three');
    await answer('yes');
    await deciding;
    at.write('four');
    expect(at.heard()).toEqual(['gap', 'four']);
  });

  test('is told of the gap a full socket left before them, whenever it drains', async () => {
    for (const drained of ['before', 'after'] as const) {
      const at = await world();
      at.write('one');
      at.fill();
      at.write('two');
      const deciding = at.hub.onActorChange(at.socket, member('bob'));
      if (drained === 'before') at.drain();
      await answer('yes');
      await deciding;
      if (drained === 'after') at.drain();
      at.write('three');
      expect(at.heard()).toEqual(['one', 'gap', 'three']);
      slow = false;
    }
  });

  test('is decided on every seat, also where the pass before them is still going', async () => {
    const at = await world();
    slow = false;
    await at.hub.subscribeChannel(at.socket, { ...TARGET, params: { roomId: 'r2' } });
    slow = true;
    const first = at.hub.onActorChange(at.socket, member('bob'));
    await turns(1);
    const second = at.hub.onActorChange(at.socket, member('cleo'));
    // Cleo's pass is at the second seat when Bob's comes to it.
    await answer('yes', 'newest');
    await answer('yes', 'oldest');
    await answer('yes');
    await answer('yes');
    await Promise.all([first, second]);
    expect([...at.socket.topics]).toEqual(['hold-room.r1', 'hold-room.r2']);
  });

  test('refused, is told none of it, and the seat is gone', async () => {
    const at = await world();
    const deciding = at.hub.onActorChange(at.socket, member('bob'));
    at.write('one');
    await answer('no');
    expect(await deciding).toEqual([room.topic({ roomId: 'r1' })]);
    at.write('two');
    expect(at.heard()).toEqual([]);
    expect(at.hub.topicsOf(at.socket)).toEqual([]);
  });

  const both = ['one', 'two'];
  test.each([
    ['Bob in, then Cleo in', 'oldest', 'yes', 'yes', [], both],
    ['Bob in, then Cleo refused', 'oldest', 'yes', 'no', [], []],
    ['Cleo in, then Bob refused', 'newest', 'yes', 'no', both, both],
    ['Cleo refused, then Bob in', 'newest', 'no', 'yes', [], []],
  ] as const)(
    'is decided on the last of two changes: %s',
    async (_name, which, one, other, then, end) => {
      const at = await world();
      const first = at.hub.onActorChange(at.socket, member('bob'));
      at.write('one');
      await turns(1);
      const second = at.hub.onActorChange(at.socket, member('cleo'));
      at.write('two');
      await turns(1);
      expect(asked).toHaveLength(2);
      await answer(one, which);
      expect(at.heard()).toEqual([...then]);
      await answer(other);
      await Promise.all([first, second]);
      expect(at.heard()).toEqual([...end]);
    },
  );

  test('is still waited for when their own grant is renewed meanwhile', async () => {
    const at = await world();
    const first = at.hub.onActorChange(at.socket, member('bob'));
    await turns(1);
    const second = at.hub.onActorChange(at.socket, member('bob'));
    at.write('one');
    expect(at.heard()).toEqual([]);
    await answer('yes', 'newest');
    await second;
    expect(at.heard()).toEqual(['one']);
    await answer('no');
    await first;
    at.write('two');
    expect(at.heard()).toEqual(['one', 'two']);
  });

  test('who came while the page was subscribing is the one it is decided for', async () => {
    const at = await world({ seated: false });
    const subscribing = at.hub.subscribeChannel(at.socket, TARGET);
    await turns(1);
    await at.hub.onActorChange(at.socket, member('bob'));
    await answer('yes');
    // Ada was let in, and is gone: nothing of the room is Bob's yet.
    at.write('one');
    expect(at.heard()).toEqual([]);
    await answer('yes');
    await subscribing;
    at.write('two');
    expect(at.heard()).toEqual(['gap', 'two']);
  });
});

test('a policy that could not be asked holds the seat, and the node asks again', async () => {
  const at = await world();
  const again: string[] = [];
  const changed = actorChangeHandler({
    sockets: at.sockets,
    hub: at.hub,
    registry: new LiveQueryRegistry({ source: new RingChangeBuffer() }),
    channelSids: new ChannelSids(),
    presence: undefined,
    askAgain: (socketId) => again.push(socketId),
  });
  const bob = member('bob');
  const failing = changed('s-1', bob);
  at.write('one');
  await answer('failed');
  await failing;
  expect({ again, heard: at.heard() }).toEqual({ again: ['s-1'], heard: [] });
  const asking = changed('s-1', bob);
  await answer('yes');
  await asking;
  expect({ again, heard: at.heard() }).toEqual({ again: ['s-1'], heard: ['one'] });
});

describe('what else hangs on the seat', () => {
  const add: Frame = {
    type: 'subscribe',
    v: PROTOCOL_VERSION,
    op: 'add',
    sid: 'c-1',
    target: TARGET,
  };
  /** A node with rosters, which are read when `read` is called. */
  const lobby = async () => {
    const at = await world({ seated: false });
    slow = false;
    const transport = new InProcessTransport();
    const presence = new PresenceRegistry({ transport, hub: at.hub });
    const { promise, resolve: read } = Promise.withResolvers<void>();
    const join = presence.join.bind(presence);
    presence.join = async (...who) => {
      await promise;
      return await join(...who);
    };
    const told: unknown[] = [];
    const emit = at.hub.emit.bind(at.hub);
    at.hub.emit = async (name, event) => {
      told.push(event);
      await emit(name, event);
    };
    const channelSids = new ChannelSids();
    const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
    const { hub, sockets } = at;
    const route = frameRouter({ hub, registry, buildId: 'b', presence, channelSids });
    const deps = { sockets, hub, registry, channelSids, presence, askAgain: () => undefined };
    const changed = actorChangeHandler(deps);
    const inside = async () =>
      (await presence.roster(room.topic({ roomId: 'r1' }))).members.map((each) => each.actorId);
    return { ...at, route, changed, read, inside, presence, transport, told };
  };

  test('a roster that was being read is not sent to one nobody has decided on', async () => {
    const at = await lobby();
    const entering = at.route(at.socket, add);
    await turns(1);
    slow = true;
    const changing = at.changed('s-1', member('bob'));
    at.read();
    await entering;
    expect(at.heard()).toEqual(['gap']);
    expect(await at.inside()).toEqual([]);
    await answer('yes');
    await changing;
    await turns(1);
    expect(await at.inside()).toEqual(['bob']);
  });

  test('one refused while it was being read is not in the room', async () => {
    const at = await lobby();
    const entering = at.route(at.socket, add);
    await turns(1);
    says = 'no';
    await at.changed('s-1', member('bob'));
    at.read();
    await entering;
    await turns(1);
    expect(await at.inside()).toEqual([]);
    expect(at.heard()).toEqual(['gap', 'ack']);
  });

  test('one who comes while a beat is out is not in the room before the yes', async () => {
    const at = await lobby();
    at.read();
    await at.route(at.socket, add);
    // Ada's member has expired, and her beat finds that out as Bob signs in.
    await at.presence.leave(room.topic({ roomId: 'r1' }), 's-1');
    const { promise, resolve: beaten } = Promise.withResolvers<void>();
    const heartbeat = at.presence.heartbeat.bind(at.presence);
    at.presence.heartbeat = async (...who) => {
      const alive = await heartbeat(...who);
      await promise;
      return alive;
    };
    const beating = at.route(at.socket, add);
    await turns(1);
    slow = true;
    const changing = at.changed('s-1', member('bob'));
    await turns(1);
    at.told.length = 0;
    beaten();
    await beating;
    expect(await at.inside()).toEqual([]);
    expect(JSON.stringify(at.told)).not.toContain('bob');
    await answer('yes');
    await changing;
    await turns(1);
    expect(await at.inside()).toEqual(['bob']);
  });

  test('one the node lets in after a question that failed is in the room at once', async () => {
    const at = await lobby();
    at.read();
    await at.route(at.socket, add);
    says = 'failed';
    await at.changed('s-1', member('bob'));
    await turns(1);
    expect(await at.inside()).toEqual([]);
    says = 'yes';
    await at.changed('s-1', member('bob'));
    await turns(1);
    expect(await at.inside()).toEqual(['bob']);
  });

  test('one let in while the member before them is being taken out is in the room', async () => {
    const at = await lobby();
    at.read();
    await at.route(at.socket, add);
    const { promise, resolve: dropped } = Promise.withResolvers<void>();
    const drop = at.transport.shared.drop.bind(at.transport.shared);
    let late = true;
    at.transport.shared.drop = async (key, id) => {
      if (late) await promise;
      late = false;
      await drop(key, id);
    };
    says = 'failed';
    await at.changed('s-1', member('bob'));
    await turns(1);
    says = 'yes';
    await at.changed('s-1', member('bob'));
    dropped();
    await turns(2);
    expect(await at.inside()).toEqual(['bob']);
  });

  test('the room shows who is there now, and nobody while that is not decided', async () => {
    const at = await lobby();
    at.read();
    await at.route(at.socket, add);
    expect(await at.inside()).toEqual(['ada']);
    says = 'failed';
    await at.changed('s-1', member('bob'));
    await turns(1);
    expect(await at.inside()).toEqual([]);
    says = 'yes';
    await at.route(at.socket, add);
    expect(await at.inside()).toEqual(['bob']);
  });

  test('a seat held as it was taken is refused by its name', async () => {
    const at = await lobby();
    at.read();
    slow = true;
    const entering = at.route(at.socket, add);
    await turns(1);
    const bob = member('bob');
    await at.changed('s-1', bob);
    await answer('yes');
    await answer('failed');
    await entering;
    expect(at.heard()).toEqual([]);
    const changing = at.changed('s-1', bob);
    await answer('no');
    await changing;
    expect(at.heard()).toEqual(['ack']);
  });
});

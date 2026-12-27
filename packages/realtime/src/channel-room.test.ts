// What a room shows of a seat: whoever holds it while the policy lets them in, and nobody from the moment
// it is held, not once every verdict is in. One whom nobody was told of leaves without a word.

import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { type Actor, userActor } from '@ultimat3/core';
import { RingChangeBuffer } from './change-buffer';
import { ChannelHub } from './channel';
import { channel } from './channel-decl';
import { readPresence } from './channel-presence';
import { clearChannels } from './channel-registry';
import { ChannelSids } from './channel-sids';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { PresenceRegistry } from './presence';
import { SocketRegistry, SyncSocket } from './socket';
import { actorChangeHandler } from './sync-actor-change';
import { frameRouter } from './sync-frames';
import { decode, type Frame, PROTOCOL_VERSION } from './sync-protocol';
import { turns } from './turns-fixture';

type Verdict = 'yes' | 'no' | 'failed';
let says: Verdict = 'yes';
/** The questions the policy store was asked and has not answered. */
let asked: (() => void)[] = [];
let slow = false;

const room = channel('room-seat', {
  params: ['roomId'],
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
    return {};
  },
});
const ROOM = room.topic({ roomId: 'r1' });
const TARGET = { kind: 'channel', channel: 'room-seat', params: { roomId: 'r1' } } as const;

beforeEach(() => {
  says = 'yes';
  asked = [];
  slow = false;
});
afterAll(() => clearChannels());

const member = (id: string): Actor => userActor({ id, orgId: 'o1', roles: ['member'] });
/** The oldest question answered. */
const answer = async (verdict: Verdict): Promise<void> => {
  await turns(1);
  says = verdict;
  asked.shift()?.();
  await turns(2);
};
/** The next `call` waits: `reached` as it is made, and `go` lets it on. `install` puts it in its place. */
function gate<A extends readonly unknown[], R>(
  call: (...args: A) => Promise<R>,
  install: (next: (...args: A) => Promise<R>) => void,
): { readonly reached: Promise<void>; readonly go: () => void } {
  const reached = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  install(async (...args) => {
    install(call);
    reached.resolve();
    await go.promise;
    return await call(...args);
  });
  return { reached: reached.promise, go: go.resolve };
}

/** One node, a page of ada's, and eve, who is in the room and hears what it is told. Another node looks on. */
async function lobby() {
  const transport = new InProcessTransport();
  const sockets = new SocketRegistry();
  const hub = new ChannelHub({ transport, sockets, channels: [room] });
  const seat = (id: string, who: Actor, heard: Frame[]): SyncSocket => {
    const socket = new SyncSocket({
      ws: {
        send: (data) => {
          heard.push(decode(data));
          return data.length;
        },
        close: () => undefined,
        subscribe: () => undefined,
        unsubscribe: () => undefined,
        getBufferedAmount: () => 0,
      },
      id,
      clientBuildId: 'b',
      serverBuildId: 'b',
      actor: who,
    });
    sockets.add(socket);
    return socket;
  };
  const frames: Frame[] = [];
  const overheard: Frame[] = [];
  const socket = seat('s-1', member('ada'), frames);
  await hub.subscribeChannel(seat('s-2', member('eve'), overheard), TARGET);
  const presence = new PresenceRegistry({ transport, hub });
  const elsewhere = new PresenceRegistry({ transport });
  const channelSids = new ChannelSids();
  const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
  const route = frameRouter({ hub, registry, buildId: 'b', presence, channelSids });
  const askAgain = () => undefined;
  const change = { sockets, hub, registry, channelSids, presence, askAgain };
  const add = (roomId: string, eventPosition?: string): Frame => ({
    type: 'subscribe',
    v: PROTOCOL_VERSION,
    op: 'add',
    sid: `c-${roomId}`,
    target: {
      ...TARGET,
      params: { roomId },
      ...(eventPosition === undefined ? {} : { eventPosition }),
    },
  });
  const actorsOf = async (of: PresenceRegistry) =>
    (await of.roster(ROOM)).members.map((each) => each.actorId);
  return {
    socket,
    hub,
    presence,
    shared: transport.shared,
    changed: actorChangeHandler(change),
    /** The page's subscribe, or its beat. */
    enter: (roomId = 'r1', eventPosition?: string) => route(socket, add(roomId, eventPosition)),
    /** What the bus has, as another node reads it, and what this one shows. */
    inside: () => actorsOf(elsewhere),
    shown: () => actorsOf(presence),
    close: () => {
      socket.close(1000, 'gone');
      hub.unsubscribe(socket, ROOM);
      return Promise.allSettled(presence.seats.close(socket));
    },
    heard: () => frames.map((frame) => frame.type),
    /** What the room was told since it was last asked. */
    told: async () => {
      await turns(2);
      return overheard.splice(0).flatMap((frame) => {
        const event = frame.type === 'events' ? readPresence(frame.event) : null;
        return (event?.members ?? []).map((who) => `${event?.presence} ${who.actorId}`);
      });
    },
  };
}

test('one whose seat is held is out of the room while the policy is still asked', async () => {
  const at = await lobby();
  await at.enter();
  expect(await at.told()).toEqual(['join ada']);
  slow = true;
  const changing = at.changed('s-1', member('bob'));
  expect(await at.told()).toEqual(['leave ada']);
  expect(await at.inside()).toEqual([]);
  await answer('yes');
  await changing;
  expect(await at.told()).toEqual(['join bob']);
  expect(await at.inside()).toEqual(['bob']);
});

test('one is shown as their own seat is decided, whatever else the socket waits for', async () => {
  const at = await lobby();
  await at.enter();
  await at.enter('r2');
  slow = true;
  const changing = at.changed('s-1', member('bob'));
  expect(await at.told()).toEqual(['join ada', 'leave ada']);
  await answer('yes');
  // The other room's policy has not answered, and is waited for.
  expect(asked).toHaveLength(1);
  expect(await at.told()).toEqual(['join bob']);
  await answer('yes');
  await changing;
  expect(await at.told()).toEqual([]);
});

test('a renewal that could not be decided takes them out, and the next that is brings them back', async () => {
  const at = await lobby();
  await at.enter();
  await at.told();
  says = 'failed';
  await at.changed('s-1', member('ada'));
  expect(await at.told()).toEqual(['leave ada']);
  says = 'yes';
  await at.changed('s-1', member('ada'));
  expect(await at.told()).toEqual(['join ada']);
  await at.changed('s-1', member('ada'));
  expect(await at.told()).toEqual([]);
});

test.each(['held', 'refused', 'closed'] as const)(
  'one whose seat is %s as their first write is out is never spoken of',
  async (what) => {
    const at = await lobby();
    const write = gate(at.shared.put.bind(at.shared), (next) => {
      at.shared.put = next;
    });
    const entering = at.enter();
    await write.reached;
    slow = what === 'held';
    if (what === 'refused') says = 'no';
    const changing =
      what === 'held' || what === 'refused' ? at.changed('s-1', member('bob')) : null;
    if (what === 'closed') at.socket.close(1000, 'gone');
    await turns(1);
    write.go();
    await entering;
    expect(await at.told()).toEqual([]);
    expect(await at.inside()).toEqual([]);
    expect(at.heard()).not.toContain('events');
    if (what === 'held') await answer('yes');
    await changing;
    expect(await at.told()).toEqual(what === 'held' ? ['join bob'] : []);
  },
);

test('what a bus that failed halfway kept of one is taken out as they go', async () => {
  const at = await lobby();
  const put = at.shared.put.bind(at.shared);
  at.shared.put = async (...args) => {
    await put(...args);
    at.shared.put = put;
    void JSON.parse('{');
  };
  await expect(at.enter()).rejects.toThrow(SyntaxError);
  expect(await at.inside()).toEqual(['ada']);
  says = 'failed';
  await at.changed('s-1', member('bob'));
  await turns(1);
  expect(await at.inside()).toEqual([]);
});

/** The next `call` does what it does, and then is refused. */
function storedThenRefused<A extends readonly unknown[], R>(
  call: (...args: A) => Promise<R>,
  install: (next: (...args: A) => Promise<R>) => void,
  times = 1,
): void {
  let left = times;
  install(async (...args) => {
    left -= 1;
    if (left === 0) install(call);
    await call(...args);
    return JSON.parse('{');
  });
}

test('a write that was stored and then refused is taken out where the socket closed meanwhile', async () => {
  const at = await lobby();
  const write = gate(at.shared.put.bind(at.shared), (next) => {
    at.shared.put = next;
  });
  storedThenRefused(at.shared.put, (next) => {
    at.shared.put = next;
  });
  const entering = at.enter().catch(() => undefined);
  await write.reached;
  const closing = at.close();
  write.go();
  await Promise.all([entering, closing]);
  expect(await at.inside()).toEqual([]);
  expect(await at.told()).toEqual([]);
});

test('a member that could not be taken out goes with the next look at the seat', async () => {
  const at = await lobby();
  await at.enter();
  const drop = at.shared.drop.bind(at.shared);
  let refuses = true;
  at.shared.drop = async (...args) => {
    if (refuses) return JSON.parse('{');
    await drop(...args);
  };
  await at.changed('s-1', member('bob'));
  await turns(2);
  // Ada's entry is there, and nobody on this node is shown it. A beat of Bob's does not renew it.
  expect([await at.inside(), await at.shown()]).toEqual([['ada'], []]);
  await expect(at.enter()).rejects.toThrow(SyntaxError);
  refuses = false;
  await at.enter();
  expect([await at.inside(), await at.shown()]).toEqual([['bob'], ['bob']]);
  expect(await at.told()).toEqual(['join ada', 'leave ada', 'join bob']);
});

test('one who was taken out by a step that was refused, and is let in again, is there', async () => {
  const at = await lobby();
  await at.enter();
  await at.told();
  storedThenRefused(
    at.shared.drop.bind(at.shared),
    (next) => {
      at.shared.drop = next;
    },
    3,
  );
  slow = true;
  const away = at.changed('s-1', member('bob'));
  await turns(2);
  // Her entry is gone, and three times the node was told that it is not. Then it is Ada again.
  expect(await at.inside()).toEqual([]);
  slow = false;
  await at.changed('s-1', member('ada'));
  await answer('yes');
  await away;
  expect([await at.inside(), await at.shown()]).toEqual([['ada'], ['ada']]);
  // Said again, for a sweep may have told of her end meanwhile.
  expect(await at.told()).toEqual(['join ada']);
});

test('and is shown again to a room that was told of their end by a word that was refused', async () => {
  const at = await lobby();
  await at.enter();
  await at.told();
  const { hub } = at;
  storedThenRefused(
    hub.emit.bind(hub),
    (next) => {
      hub.emit = next;
    },
    3,
  );
  slow = true;
  const away = at.changed('s-1', member('bob'));
  expect(await at.told()).toEqual(['leave ada', 'leave ada', 'leave ada']);
  slow = false;
  await at.changed('s-1', member('ada'));
  await answer('yes');
  await away;
  expect(await at.told()).toEqual(['join ada']);
  expect(await at.shown()).toEqual(['ada']);
});

test('a word of one that is on its way as their seat is held is followed by the word of their end', async () => {
  const at = await lobby();
  const word = gate(at.hub.emit.bind(at.hub), (next) => {
    at.hub.emit = next;
  });
  const entering = at.enter();
  await word.reached;
  slow = true;
  const changing = at.changed('s-1', member('bob'));
  expect([await at.told(), await at.shown()]).toEqual([[], []]);
  word.go();
  await entering;
  expect(await at.told()).toEqual(['join ada', 'leave ada']);
  await answer('yes');
  await changing;
  expect(await at.told()).toEqual(['join bob']);
});

test('one whose join was refused before anybody heard it is still said to leave, by their name', async () => {
  const at = await lobby();
  const { hub } = at;
  const emit = hub.emit.bind(hub);
  hub.emit = async () => {
    hub.emit = emit;
    return JSON.parse('{');
  };
  await expect(at.enter()).rejects.toThrow(SyntaxError);
  expect([await at.told(), await at.shown()]).toEqual([[], []]);
  // The node cannot know that nobody did. It is not said of Bob, whom they are told of next.
  await at.changed('s-1', member('bob'));
  expect(await at.told()).toEqual(['leave ada', 'join bob']);
});

test('a member that was written and not announced is not on this node’s roster', async () => {
  const at = await lobby();
  const put = at.shared.put.bind(at.shared);
  const stored = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  at.shared.put = async (...args) => {
    await put(...args);
    stored.resolve();
    await answered.promise;
  };
  const entering = at.enter();
  await stored.promise;
  slow = true;
  const changing = at.changed('s-1', member('bob'));
  await turns(1);
  expect(await at.shown()).toEqual([]);
  answered.resolve();
  await entering;
  expect([await at.inside(), await at.told()]).toEqual([[], []]);
  await answer('yes');
  await changing;
  expect(await at.shown()).toEqual(['bob']);
});

test('one let in while a first position is compared goes with the seat when that fails', async () => {
  const at = await lobby();
  const compared = Promise.withResolvers<never>();
  const entries = at.shared.entries.bind(at.shared);
  at.shared.entries = (key) =>
    key.startsWith('channel-position') ? compared.promise : entries(key);
  const entering = at.enter('r1', 'read-at');
  await turns(1);
  await at.changed('s-1', member('bob'));
  expect(await at.told()).toEqual(['join bob']);
  compared.reject(new TypeError('the store did not answer'));
  await expect(entering).rejects.toThrow('the store did not answer');
  expect(await at.told()).toEqual(['leave bob']);
  expect(await at.inside()).toEqual([]);
});

test('a room is not read to take one out of it, nor to let the next one in', async () => {
  const at = await lobby();
  await at.enter();
  using read = spyOn(at.shared, 'entries');
  await at.changed('s-1', member('bob'));
  expect(await at.told()).toEqual(['join ada', 'leave ada', 'join bob']);
  expect(read).not.toHaveBeenCalled();
});

test('one who comes while a beat is out is not in the room before the yes', async () => {
  const at = await lobby();
  await at.enter();
  // Ada's member has expired, and her beat finds that out as Bob signs in.
  await at.shared.drop(`presence.${ROOM}`, 's-1');
  await at.presence.leave(ROOM, 's-1');
  await at.told();
  const beat = gate(at.presence.heartbeat.bind(at.presence), (next) => {
    at.presence.heartbeat = next;
  });
  const beating = at.enter();
  await beat.reached;
  slow = true;
  const changing = at.changed('s-1', member('bob'));
  await turns(1);
  beat.go();
  await beating;
  expect(await at.inside()).toEqual([]);
  expect((await at.told()).join()).not.toContain('bob');
  await answer('yes');
  await changing;
  await turns(1);
  expect(await at.inside()).toEqual(['bob']);
});

test('one let in while the member before them is being taken out is in the room', async () => {
  const at = await lobby();
  await at.enter();
  const drop = gate(at.shared.drop.bind(at.shared), (next) => {
    at.shared.drop = next;
  });
  says = 'failed';
  await at.changed('s-1', member('bob'));
  await drop.reached;
  says = 'yes';
  await at.changed('s-1', member('bob'));
  drop.go();
  await turns(2);
  expect(await at.inside()).toEqual(['bob']);
});

test('one whose beat is let in after a question that failed is in the room at once', async () => {
  const at = await lobby();
  await at.enter();
  says = 'failed';
  await at.changed('s-1', member('bob'));
  await turns(1);
  expect(await at.inside()).toEqual([]);
  says = 'yes';
  await at.enter();
  expect(await at.inside()).toEqual(['bob']);
});

test('a seat held as it was taken is refused by its name', async () => {
  const at = await lobby();
  slow = true;
  const entering = at.enter();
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
  expect(await at.told()).toEqual([]);
});

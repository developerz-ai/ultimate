// What a room shows of a seat: whoever holds it while the policy lets them in, and nobody from the moment
// it is held, not once every verdict is in. One whom nobody was told of leaves without a word.

import { afterAll, beforeEach, expect, test } from 'bun:test';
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

/** One node, a page of ada's, and eve, who is in the room and hears what it is told. */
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
  const channelSids = new ChannelSids();
  const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
  const route = frameRouter({ hub, registry, buildId: 'b', presence, channelSids });
  const askAgain = () => undefined;
  const change = { sockets, hub, registry, channelSids, presence, askAgain };
  const add: Frame = {
    type: 'subscribe',
    v: PROTOCOL_VERSION,
    op: 'add',
    sid: 'c-1',
    target: TARGET,
  };
  return {
    socket,
    presence,
    shared: transport.shared,
    changed: actorChangeHandler(change),
    /** The page's subscribe, or its beat. */
    enter: () => route(socket, add),
    inside: async () => (await presence.roster(ROOM)).members.map((each) => each.actorId),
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
  slow = true;
  const changing = at.changed('s-1', member('bob'));
  await at.told();
  // A second change is asked about while the first is out: the newest question decides.
  const again = at.changed('s-1', member('bob'));
  await turns(1);
  await answer('yes');
  expect(await at.told()).toEqual([]);
  await answer('yes');
  expect(await at.told()).toEqual(['join bob']);
  await Promise.all([changing, again]);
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

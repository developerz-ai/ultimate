// What the hub owes when two sockets reach one topic at once (a guard that could not decide is
// `channel-reauth.test.ts`). It was read-then-act across an await: the bridge was looked up before the
// transport subscription and written after it, so one topic opened two — the first orphaned, every
// message on it delivered twice, and unreachable by `#release`, `close()` or a socket dying.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { type Actor, userActor } from '@ultimat3/core';
import { ChannelHub, type Topic } from './channel';
import { channel } from './channel-decl';
import { clearChannels } from './channel-registry';
import { TransportUnavailableError } from './errors';
import {
  InProcessTransport,
  type Transport,
  type TransportHandler,
  type TransportSubscription,
} from './fanout';
import { SocketRegistry, SyncSocket, type WsLike } from './socket';
import { decode, type Frame } from './sync-protocol';

class FakeWs implements WsLike {
  readonly frames: Frame[] = [];
  readonly topics = new Set<string>();
  send(data: string): number {
    this.frames.push(decode(data));
    return data.length;
  }
  close(): void {}
  subscribe(name: string): void {
    this.topics.add(name);
  }
  unsubscribe(name: string): void {
    this.topics.delete(name);
  }
  getBufferedAmount(): number {
    return 0;
  }
}

/** A promise this test resolves by hand. Never a sleep: a race is not a duration. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/**
 * The real transport with one seam: `subscribe` does not resolve until the test says so, and every
 * subscription it hands out is counted. A bridge opened twice is two `created` and one `live`.
 */
class SlowTransport implements Transport {
  readonly name = 'slow';
  readonly shared: Transport['shared'];
  readonly retained: Transport['shared'];
  created = 0;
  live = 0;
  readonly gate = deferred();
  readonly #inner = new InProcessTransport();

  constructor() {
    this.shared = this.#inner.shared;
    this.retained = this.#inner.retained;
  }

  async publish(subject: string, payload: string): Promise<void> {
    await this.#inner.publish(subject, payload);
  }

  async subscribe(subject: string, handler: TransportHandler): Promise<TransportSubscription> {
    this.created += 1;
    await this.gate.promise;
    const inner = await this.#inner.subscribe(subject, handler);
    this.live += 1;
    return {
      subject,
      unsubscribe: () => {
        this.live -= 1;
        inner.unsubscribe();
      },
    };
  }

  onReconnect(): () => void {
    return this.#inner.onReconnect();
  }

  async close(): Promise<void> {
    await this.#inner.close();
  }
}

const actor = (id: string): Actor => userActor({ id, orgId: 'o1' });

/**
 * What each test's subscribe policy answers — `org.<orgId>.<leaf>` is one declared channel whose
 * policy asks this, so a test that used to install a guard now sets `decide`.
 */
let decide: (who: Actor | null) => boolean = () => true;
beforeEach(() => {
  decide = () => true;
});
afterAll(() => {
  clearChannels();
});

const org = channel('conc', {
  params: ['orgId', 'leaf'],
  catchUp: { name: 'orgRead' },
  events: true,
  policy: {
    kind: 'allow',
    label: 'test-guard',
    permissions: [],
    children: [],
    run: ({ actor: who }) =>
      decide(who) ? { allowed: true } : { allowed: false, reason: 'denied', code: 'X_FORBIDDEN' },
  },
});

const topic = (orgId: string, leaf: string): Topic => org.topic({ orgId, leaf });
const paramsOf = (name: Topic) => {
  const [, orgId = '', leaf = ''] = name.split('.');
  return { orgId, leaf };
};
const subscribe = (hub: ChannelHub, socket: SyncSocket, name: Topic): Promise<Topic> =>
  hub.subscribeChannel(socket, { kind: 'channel', channel: 'conc', params: paramsOf(name) });
const publish = (hub: ChannelHub, name: Topic, event: { x: number; y: number }): Promise<void> =>
  hub.publishEvent(org, paramsOf(name), event);

function connect(sockets: SocketRegistry, who: Actor): { socket: SyncSocket; ws: FakeWs } {
  const ws = new FakeWs();
  const socket = new SyncSocket({ ws, clientBuildId: 'b', serverBuildId: 'b', actor: who });
  sockets.add(socket);
  return { socket, ws };
}

describe('one topic is one transport subscription, however many sockets arrive at once', () => {
  test('two concurrent subscribes to one topic open one bridge, not two', async () => {
    const transport = new SlowTransport();
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets });
    const name = topic('o1', 'cursors');
    const alice = connect(sockets, actor('alice'));
    const bob = connect(sockets, actor('bob'));

    const both = Promise.all([
      subscribe(hub, alice.socket, name),
      subscribe(hub, bob.socket, name),
    ]);
    transport.gate.resolve();
    await both;

    expect(transport.created).toBe(1);
    expect(hub.topicCount).toBe(1);

    // The orphan's real cost: it is a second live handler on the same subject, so every message
    // is delivered twice to every socket on this node — for the life of the process.
    await publish(hub, name, { x: 1, y: 1 });
    expect(alice.ws.frames).toHaveLength(1);
    expect(bob.ws.frames).toHaveLength(1);
  });

  test('one socket asking twice for one topic holds one reference, not two', async () => {
    const transport = new SlowTransport();
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets });
    const name = topic('o1', 'cursors');
    const alice = connect(sockets, actor('alice'));

    const twice = Promise.all([
      subscribe(hub, alice.socket, name),
      subscribe(hub, alice.socket, name),
    ]);
    transport.gate.resolve();
    await twice;
    // The socket's one membership is what its close will give back, so a second reference taken
    // here is a bridge nothing will ever release.
    hub.unsubscribe(alice.socket, name);

    expect(hub.topicCount).toBe(0);
    await Promise.resolve();
    expect(transport.live).toBe(0);
  });

  test('the last unsubscribe releases everything the topic opened', async () => {
    const transport = new SlowTransport();
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets });
    const name = topic('o1', 'cursors');
    const alice = connect(sockets, actor('alice'));
    const bob = connect(sockets, actor('bob'));

    const both = Promise.all([
      subscribe(hub, alice.socket, name),
      subscribe(hub, bob.socket, name),
    ]);
    transport.gate.resolve();
    await both;
    hub.unsubscribe(alice.socket, name);
    hub.unsubscribe(bob.socket, name);
    // `close()` iterates the bridge table, so a subscription that never reached it survives both.
    await hub.close();

    expect(transport.live).toBe(0);
    expect(hub.topicCount).toBe(0);
  });

  test('close() reaches a bridge whose transport subscription is still opening', async () => {
    const transport = new SlowTransport();
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets });
    const name = topic('o1', 'cursors');
    const alice = connect(sockets, actor('alice'));

    // Not awaited: `#reserve` has run, so the topic holds a slot, but `sub` is still `null` and the
    // guard has not answered. That is the one state `close()` cannot see into.
    const subscribing = subscribe(hub, alice.socket, name);
    expect(hub.topicCount).toBe(1);
    await hub.close();
    transport.gate.resolve();
    await subscribing.catch(() => undefined);
    await Promise.resolve();

    // The open landed on a bridge `#bridges.clear()` had already dropped, so nothing could name it:
    // `#release` looks the topic up, misses and returns, and the handler keeps delivering into a
    // hub that is gone for the life of the process.
    expect(transport.live).toBe(0);
    await publish(hub, name, { x: 1, y: 1 });
    expect(alice.ws.frames).toHaveLength(0);
  });

  test('a subscribe landing after close() joins nothing, and tells the client so', async () => {
    const transport = new SlowTransport();
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets });
    const name = topic('o1', 'cursors');
    const alice = connect(sockets, actor('alice'));

    const subscribing = subscribe(hub, alice.socket, name);
    await hub.close();
    transport.gate.resolve();

    // `#open` closed its own subscription and dropped the entry, then RETURNED — so `subscribe`
    // fell through to `joinTopic` and the socket became a member of a topic nothing on this node
    // is subscribed to: no message for the life of the connection, no error on either side, and
    // no reason for the client to redial. Reachable between `hub.close()` inside `node.drain()`
    // and the last in-flight subscribe.
    const thrown = await subscribing.then(
      () => null,
      (error: unknown) => error,
    );
    expect((thrown as { code?: string } | null)?.code).toBe('X_TRANSPORT_UNAVAILABLE');
    expect(alice.socket.topics.has(name)).toBe(false);
    expect(sockets.subscriberCount(name)).toBe(0);
    expect(hub.topicCount).toBe(0);
  });

  test('and the refusal it answers with carries a fix that is a COMMAND, not advice', async () => {
    const transport = new SlowTransport();
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets });
    const name = topic('o1', 'cursors');
    const alice = connect(sockets, actor('alice'));

    const subscribing = subscribe(hub, alice.socket, name);
    await hub.close();
    transport.gate.resolve();
    const thrown = await subscribing.then(
      () => null,
      (error: unknown) => error,
    );

    // Axiom 4 is "stable code + cause + exact fix command". The reader of THIS refusal is a
    // browser websocket client that cannot run a CLI, so the shape is `http/src/error-map.ts`'s:
    // a command that ships first, the human instruction as a trailing comment. Prose alone left
    // an agent reading the error with nothing to execute.
    const fix = (thrown as { fix?: string } | null)?.fix ?? '';
    expect(fix).toStartWith('x errors explain X_TRANSPORT_UNAVAILABLE --json');
    expect(fix).toContain('#');
    expect(fix).toContain('reconnect and resubscribe');
  });

  test('a guard that denies one of two concurrent subscribers leaves the bridge to the other', async () => {
    const transport = new SlowTransport();
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets });
    decide = (who) => who?.id === 'alice';
    const name = topic('o1', 'cursors');
    const alice = connect(sockets, actor('alice'));
    const mallory = connect(sockets, actor('mallory'));

    const both = Promise.allSettled([
      subscribe(hub, alice.socket, name),
      subscribe(hub, mallory.socket, name),
    ]);
    transport.gate.resolve();
    const settled = await both;

    expect(settled[0]?.status).toBe('fulfilled');
    expect(settled[1]?.status).toBe('rejected');
    expect(hub.topicCount).toBe(1);
    await publish(hub, name, { x: 1, y: 1 });
    expect(alice.ws.frames).toHaveLength(1);
    expect(mallory.ws.frames).toHaveLength(0);

    // And the refused subscriber released the slot it took: the topic goes when alice does.
    hub.unsubscribe(alice.socket, name);
    expect(hub.topicCount).toBe(0);
    // One turn: the transport hands its handle back through a promise, so a bridge released while
    // that promise is in flight can only be closed when it lands.
    await Promise.resolve();
    expect(transport.live).toBe(0);
  });
});

describe('a batch of topic subscribes cannot outrun a cap', () => {
  test('the per-socket topic cap counts the subscribes still in flight', async () => {
    const transport = new SlowTransport();
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets, maxTopicsPerSocket: 2 });
    const alice = connect(sockets, actor('alice'));

    const batch = Promise.allSettled(
      ['a', 'b', 'c', 'd'].map((leaf) => subscribe(hub, alice.socket, topic('o1', leaf))),
    );
    transport.gate.resolve();
    const settled = await batch;

    expect(settled.filter((one) => one.status === 'fulfilled')).toHaveLength(2);
    for (const one of settled.filter((each) => each.status === 'rejected')) {
      expect(one.reason).toMatchObject({ code: 'X_SUBSCRIPTION_LIMIT' });
    }
    expect(alice.socket.topics.size).toBe(2);
  });

  test('the per-node topic cap counts them too', async () => {
    const transport = new SlowTransport();
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets, maxTopicsPerNode: 2 });
    const alice = connect(sockets, actor('alice'));
    const bob = connect(sockets, actor('bob'));

    const batch = Promise.allSettled([
      subscribe(hub, alice.socket, topic('o1', 'a')),
      subscribe(hub, bob.socket, topic('o1', 'b')),
      subscribe(hub, alice.socket, topic('o1', 'c')),
      subscribe(hub, bob.socket, topic('o1', 'd')),
    ]);
    transport.gate.resolve();
    const settled = await batch;

    // Each distinct topic is one live transport subscription — the thing the node cap bounds.
    expect(settled.filter((one) => one.status === 'fulfilled')).toHaveLength(2);
    expect(hub.topicCount).toBe(2);
    expect(transport.created).toBe(2);
  });
});

describe('a socket that closes while its subscribe is parked', () => {
  test('is never seated: no member, no bridge left pinned', async () => {
    const transport = new SlowTransport();
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets });
    const alice = connect(sockets, actor('alice'));
    const name = topic('o1', 'cursors');

    const pending = subscribe(hub, alice.socket, name);
    // The node's teardown: it walks the topics the socket holds NOW, which is none yet.
    alice.socket.close(1000, 'gone');
    for (const held of hub.topicsOf(alice.socket)) hub.unsubscribe(alice.socket, held);
    transport.gate.resolve();
    await pending;

    expect(alice.socket.topics.size).toBe(0);
    expect(hub.subscriberCount(name)).toBe(0);
    expect(hub.topicCount).toBe(0);
  });
});

/** A bus that refuses every subscribe while `down`, then answers like the real one. */
class FlakyTransport extends SlowTransport {
  down = true;
  asked = 0;
  override async subscribe(
    subject: string,
    handler: TransportHandler,
  ): Promise<TransportSubscription> {
    this.asked += 1;
    if (this.down) throw new TransportUnavailableError({ transport: 'flaky', reason: 'bus down' });
    this.gate.resolve();
    return await super.subscribe(subject, handler);
  }
}

describe('a bus subscribe that rejected', () => {
  test('is asked again by the next subscriber once the bus is back', async () => {
    // alice's row read is slow, so her reservation keeps the bridge alive across bob's failure:
    // the state in which a cached rejection used to answer every later subscriber.
    const slowRead = deferred();
    channel('conc-flaky', {
      params: ['orgId', 'leaf'],
      catchUp: { name: 'orgRead' },
      events: true,
      row: async ({ ctx }) => {
        if (ctx.actor?.id === 'alice') await slowRead.promise;
        return { id: 1 };
      },
      policy: {
        kind: 'allow',
        label: 'g',
        permissions: [],
        children: [],
        run: () => ({ allowed: true }),
      },
    });
    const transport = new FlakyTransport();
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets });
    const join = (who: string) =>
      hub
        .subscribeChannel(connect(sockets, actor(who)).socket, {
          kind: 'channel',
          channel: 'conc-flaky',
          params: { orgId: 'o1', leaf: 'x' },
        })
        .then(
          () => 'ok',
          (error: unknown) => (error instanceof TransportUnavailableError ? 'bus down' : 'other'),
        );

    const alice = join('alice');
    expect(await join('bob')).toBe('bus down');
    transport.down = false;
    expect(await join('carol')).toBe('ok');
    slowRead.resolve();
    expect(await alice).toBe('ok');
    expect(transport.asked).toBe(2);
  });
});

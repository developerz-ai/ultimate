// One caller's share of a node's channel topics. The node's 10,000 were one pool with a cap per
// SOCKET only, so two anonymous networks took them all and every other tenant's next join was
// refused. A caller is an actor, or the network of an address with nobody signed in, as for a live
// query — and what counts is distinct topics, which is what the node's pool is made of.

import { describe, expect, test } from 'bun:test';
import { type Actor, isUltimateError, userActor } from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { RingChangeBuffer } from './change-buffer';
import { ChannelHub } from './channel';
import { channel } from './channel-decl';
import { DEFAULT_MAX_TOPICS_PER_ACTOR } from './channel-principal-topics';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { DEFAULT_MAX_SOCKETS_PER_ACTOR } from './principal-sockets';
import { SocketRegistry, SyncSocket, type WsLike } from './socket';
import { type SyncWs, syncNode } from './sync-node';

const ws: WsLike = {
  send: (data) => data.length,
  close: () => undefined,
  subscribe: () => undefined,
  unsubscribe: () => undefined,
  getBufferedAmount: () => 0,
};

const room = channel('cap-room', { params: ['slug'], events: true, policy: allow('public') });

function rig(options: { maxTopicsPerActor?: number; maxTopicsPerNode?: number } = {}) {
  const sockets = new SocketRegistry();
  const transport = new InProcessTransport();
  const hub = new ChannelHub({ transport, sockets, channels: [room], ...options });
  let opened = 0;
  const socket = (who: { actor?: Actor | null; address?: string | null }): SyncSocket => {
    opened += 1;
    const made = new SyncSocket({
      ws,
      id: `s-${opened}`,
      clientBuildId: 'b',
      serverBuildId: 'b',
      actor: who.actor ?? null,
      clientAddress: who.address ?? null,
    });
    sockets.add(made);
    return made;
  };
  const join = (on: SyncSocket, slug: string) =>
    hub.subscribeChannel(on, { kind: 'channel', channel: room.name, params: { slug } });
  const refusal = async (on: SyncSocket, slug: string): Promise<string> => {
    try {
      await join(on, slug);
    } catch (error) {
      if (isUltimateError(error)) return `${error.code} ${String(error.cause)} | ${error.fix}`;
    }
    return 'joined';
  };
  /** The browser is gone: what a node does when Bun tells it so. */
  const hangUp = (gone: SyncSocket): void => {
    const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
    const node = syncNode({ hub, registry, transport, buildId: 'b', sockets });
    node.websocket.close({ data: { socketId: gone.id, clientBuildId: 'b' } } as SyncWs);
  };
  return { hub, socket, join, refusal, hangUp };
}

const alice = userActor({ id: 'alice', orgId: 'o1' });
const bob = userActor({ id: 'bob', orgId: 'o2' });

describe('distinct channel topics one caller may hold on a node', () => {
  test('an actor at its cap is refused across every socket it opens; nobody else is', async () => {
    const { socket, join, refusal } = rig({ maxTopicsPerActor: 3 });
    const [first, second] = [socket({ actor: alice }), socket({ actor: alice })];
    await join(first, 'a');
    await join(first, 'b');
    await join(second, 'c');
    const said = await refusal(second, 'd');
    expect(said).toStartWith('X_SUBSCRIPTION_LIMIT actor actor:alice reached');
    expect(said).toContain('{ maxTopicsPerActor: 6 }');
    expect(said).not.toContain('maxSubscriptionsPerActor');
    expect(await refusal(socket({ actor: bob }), 'd')).toBe('joined');
  });

  test('one topic held by many sockets of an actor counts once', async () => {
    const { socket, join } = rig({ maxTopicsPerActor: 1 });
    for (let kiosk = 0; kiosk < 20; kiosk += 1) await join(socket({ actor: alice }), 'board');
  });

  test('nobody signed in: the network is the caller, an IPv6 one by its /64', async () => {
    const { socket, join, refusal } = rig({ maxTopicsPerActor: 2 });
    await join(socket({ address: '203.0.113.2' }), 'a');
    await join(socket({ address: '203.0.113.2' }), 'b');
    expect(await refusal(socket({ address: '203.0.113.2' }), 'c')).toContain('address:203.0.113.2');
    expect(await refusal(socket({ address: '203.0.113.3' }), 'c')).toBe('joined');

    await join(socket({ address: '2001:db8:1:2::1' }), 'd');
    await join(socket({ address: '2001:db8:1:2::2' }), 'e');
    expect(await refusal(socket({ address: '2001:db8:1:2:ffff::3' }), 'f')).toContain(
      'X_SUBSCRIPTION_LIMIT',
    );
  });

  test('a burst in one write is decided one by one, before anything is awaited', async () => {
    const { hub, socket, refusal } = rig({ maxTopicsPerActor: 2 });
    const on = socket({ actor: alice });
    const answers = await Promise.all(['a', 'b', 'c', 'd'].map((slug) => refusal(on, slug)));
    expect(answers.filter((one) => one === 'joined')).toHaveLength(2);
    expect(hub.topicCount).toBe(2);
  });

  test('room comes back with a release, a refused join and a closed socket', async () => {
    const { hub, socket, join, refusal, hangUp } = rig({
      maxTopicsPerActor: 1,
      maxTopicsPerNode: 1,
    });
    const on = socket({ actor: alice });
    const topic = await join(on, 'a');
    hub.unsubscribe(on, topic);
    // Refused by the NODE's cap: the caller's own count must not keep what it never got.
    const other = socket({ actor: bob });
    const held = await join(other, 'taken');
    expect(await refusal(on, 'b')).toContain('maxTopicsPerNode');
    hub.unsubscribe(other, held);
    expect(await refusal(on, 'b')).toBe('joined');
    const next = socket({ actor: alice });
    expect(await refusal(next, 'c')).toContain('X_SUBSCRIPTION_LIMIT');
    hangUp(on);
    expect(await refusal(next, 'c')).toBe('joined');
  });

  test('a socket that held several topics gives back every one', async () => {
    const { hub, socket, join, refusal } = rig({ maxTopicsPerActor: 2 });
    const on = socket({ actor: alice });
    for (const topic of [await join(on, 'a'), await join(on, 'b')]) hub.unsubscribe(on, topic);
    const next = socket({ actor: alice });
    expect(await refusal(next, 'c')).toBe('joined');
    expect(await refusal(next, 'd')).toBe('joined');
  });

  test('a session that changes on an open socket gives its topics back to who took them', async () => {
    const { hub, socket, join, refusal } = rig({ maxTopicsPerActor: 1 });
    const on = socket({ address: '203.0.113.2' });
    const topic = await join(on, 'a');
    await hub.onActorChange(on, alice);
    // Still the network's until it is released, so signing in is no way to a second budget.
    expect(await refusal(socket({ address: '203.0.113.2' }), 'b')).toContain('X_SUBSCRIPTION');
    hub.unsubscribe(on, topic);
    expect(await refusal(socket({ address: '203.0.113.2' }), 'b')).toBe('joined');
    expect(await refusal(socket({ actor: alice }), 'c')).toBe('joined');
  });

  test('the default is out of reach of a signed-in actor, and two networks cannot fill a node', async () => {
    expect(DEFAULT_MAX_TOPICS_PER_ACTOR).toBeGreaterThanOrEqual(DEFAULT_MAX_SOCKETS_PER_ACTOR * 64);
    const { hub, socket, join, refusal } = rig();
    for (const address of ['203.0.113.2', '198.51.100.7']) {
      fill: for (let open = 0; open < 128; open += 1) {
        const on = socket({ address });
        for (let n = 0; n < 64; n += 1) {
          if ((await refusal(on, `${open}-${n}-${address.length}`)) !== 'joined') break fill;
        }
      }
    }
    expect(hub.topicCount).toBe(2 * DEFAULT_MAX_TOPICS_PER_ACTOR);
    await join(socket({ actor: bob }), 'their-first-room');
  });

  test('a cap that is no number is refused where it is written', () => {
    expect(() => rig({ maxTopicsPerActor: Number.NaN })).toThrow('maxTopicsPerActor');
  });
});

// Two apps on ONE NATS account: neither hears the other's change feed, channel events, cache
// invalidations or presence. And the rollout window: a node from before the namespace and a node
// after it, of the SAME app, still hear each other — exactly once — while `legacySubjects` is on.

import { describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { BUS_APP_HEADER, scopedSubject } from './bus-subject';
import { TransportUnavailableError } from './errors';
import type { NatsClient, NatsConnect, NatsMessage } from './nats-client';
import { FakeNatsBroker, fakeNatsConnect } from './nats-fake';
import { NatsTransport, type NatsTransportOptions } from './nats-transport';
import { parseEnvelope } from './replicator-envelope';
import { turns } from './turns-fixture';

const settle = (): Promise<void> => turns(3);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bus(defaults: Partial<NatsTransportOptions> = {}) {
  const clock = frozenClock(1_700_000_000_000);
  const broker = new FakeNatsBroker({ clock });
  const opened: NatsTransport[] = [];
  const node = (app: string, overrides: Partial<NatsTransportOptions> = {}): NatsTransport => {
    const transport = new NatsTransport({
      url: 'nats://bus.test:4222',
      bucket: 'x_presence',
      clock,
      app,
      connect: fakeNatsConnect(broker),
      onError: () => undefined,
      ...defaults,
      ...overrides,
    });
    opened.push(transport);
    return transport;
  };
  /** A node from before the namespace: the bare subjects, no header. */
  const legacy = (): NatsClient => broker.client();
  return { broker, node, legacy, close: () => Promise.all(opened.map((t) => t.close())) };
}

const heard = (into: string[]) => (payload: string, subject: string) => {
  into.push(`${subject}=${payload}`);
};

describe('two apps on one bus', () => {
  for (const subject of [
    'x.change.posts.org-1',
    'x.channel.room.lobby',
    'x.cache.invalidate',
    'x.change.-handover',
  ]) {
    test(`${subject}: only the publishing app's nodes hear it`, async () => {
      const { node, close } = bus();
      const one = node('one');
      const two = node('two');
      const seenByOne: string[] = [];
      const seenByTwo: string[] = [];
      const pattern = `${subject.split('.').slice(0, 2).join('.')}.>`;
      await one.subscribe(pattern, heard(seenByOne));
      await two.subscribe(pattern, heard(seenByTwo));

      await one.publish(subject, 'from-one');
      await settle();

      // Handed back as the caller wrote it: fanout parses `x.change.<table>.<org>`.
      expect(seenByOne).toEqual([`${subject}=from-one`]);
      expect(seenByTwo).toEqual([]);
      await close();
    });
  }

  test('names one escape apart are two apps: `shop.eu` never hears `shop_eu`', async () => {
    const { node, close } = bus({ legacySubjects: false });
    const dotted = node('shop.eu');
    const underscored = node('shop_eu');
    const seen: string[] = [];
    await dotted.subscribe('x.change.>', heard(seen));
    await underscored.publish('x.change.posts.org-1', '{}');
    await underscored.shared.put('presence.room', 'bob', '{}', 30_000);
    await settle();

    expect(seen).toEqual([]);
    expect(await dotted.shared.entries('presence.room')).toEqual([]);
    await close();
  });

  test('the wire carries the scoped subject', async () => {
    const { node, broker, close } = bus();
    const wire: string[] = [];
    broker.client().subscribe('x.app.>', (message) => wire.push(message.subject));

    await node('shop').publish('x.change.posts.org-1', '{}');
    await settle();

    expect(wire).toEqual([scopedSubject('shop', 'x.change.posts.org-1')]);
    await close();
  });

  test('presence: one room name in one bucket lists each app its own members', async () => {
    const { node, close } = bus();
    const one = node('one');
    const two = node('two');
    await one.shared.put('presence.room', 'alice', '{}', 30_000);
    await two.shared.put('presence.room', 'bob', '{}', 30_000);

    expect((await one.shared.entries('presence.room')).map((e) => e.member)).toEqual(['alice']);
    expect((await two.shared.entries('presence.room')).map((e) => e.member)).toEqual(['bob']);
    await close();
  });
});

describe('the rollout window (legacySubjects, on by default)', () => {
  test('a new node hears an old node of its app, which can only speak the bare subject', async () => {
    const { node, legacy, close } = bus();
    const seen: string[] = [];
    await node('shop').subscribe('x.change.>', heard(seen));

    legacy().publish('x.change.posts.org-1', encoder.encode('from-old'));
    await settle();

    expect(seen).toEqual(['x.change.posts.org-1=from-old']);
    await close();
  });

  test('an old node hears a new one: the bare copy, once, naming its app in a header', async () => {
    const { node, legacy, close } = bus();
    const old: NatsMessage[] = [];
    legacy().subscribe('x.change.>', (message) => old.push(message));

    await node('shop').publish('x.change.posts.org-1', '["from-new"]');
    await settle();

    expect(old.map((m) => [m.subject, decoder.decode(m.payload)])).toEqual([
      ['x.change.posts.org-1', '["from-new",{"x-ultimate-app":"shop"}]'],
    ]);
    expect(old[0]?.header(BUS_APP_HEADER)).toBe('shop');
    await close();
  });

  test('two new nodes hear each other exactly once, and another app not at all', async () => {
    const { node, close } = bus();
    const seenBySame: string[] = [];
    const seenByOther: string[] = [];
    await node('shop').subscribe('x.change.>', heard(seenBySame));
    await node('blog').subscribe('x.change.>', heard(seenByOther));

    await node('shop').publish('x.change.posts.org-1', 'p');
    await settle();

    expect(seenBySame).toEqual(['x.change.posts.org-1=p']);
    // The bare copy reached `blog`'s legacy binding too, and was dropped for its header.
    expect(seenByOther).toEqual([]);
    await close();
  });

  test('off: no bare copy is published, and a bare message is not heard', async () => {
    const { node, legacy, close } = bus();
    const old: string[] = [];
    legacy().subscribe('x.change.>', (message) => old.push(message.subject));
    const seen: string[] = [];
    const strict = node('shop', { legacySubjects: false });
    await strict.subscribe('x.change.>', heard(seen));

    await strict.publish('x.change.posts.org-1', 'p');
    legacy().publish('x.change.posts.org-1', encoder.encode('another-app-old-node'));
    await settle();

    expect(old).toEqual(['x.change.posts.org-1']);
    expect(seen).toEqual(['x.change.posts.org-1=p']);
    await close();
  });

  test('a wildcard over the whole bus hears its own app once and never another app', async () => {
    const { node, close } = bus();
    const seen: string[] = [];
    const shop = node('shop');
    await shop.subscribe('>', heard(seen));

    await shop.publish('x.change.posts.org-1', '{}');
    await node('blog').publish('x.change.posts.org-1', '{}');
    await settle();

    // `>` matches `x.app.<any>.…` too: the bare binding must leave the scoped tree alone.
    expect(seen).toEqual(['x.change.posts.org-1={}']);
    await close();
  });

  test('unsubscribe releases the bare binding with the scoped one', async () => {
    const { node, legacy, close } = bus();
    const seen: string[] = [];
    const subscription = await node('shop').subscribe('x.change.>', heard(seen));
    subscription.unsubscribe();

    legacy().publish('x.change.posts.org-1', encoder.encode('late'));
    await node('shop').publish('x.change.posts.org-1', 'late');
    await settle();

    expect(seen).toEqual([]);
    await close();
  });
});

// The bridge is what keeps a shared account UNISOLATED, so a boot must be able to say it is on.
describe('legacySubjects, as a boot reads it', () => {
  test('on by default, off only when asked', async () => {
    const { node, close } = bus();
    expect(node('shop').legacySubjects).toBe(true);
    expect(node('shop', { legacySubjects: true }).legacySubjects).toBe(true);
    expect(node('shop', { legacySubjects: false }).legacySubjects).toBe(false);
    await close();
  });
});

/** A client written against 32.0's port: `publish(subject, payload)`, so `headers` never leave. */
const dropping =
  (broker: FakeNatsBroker, refuse?: (subject: string) => boolean): NatsConnect =>
  async (options) => {
    const client = broker.client(options);
    return new Proxy(client, {
      get(target, key) {
        if (key !== 'publish') {
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return (subject: string, payload: Uint8Array): void => {
          if (refuse?.(subject) === true) {
            throw new TransportUnavailableError({
              transport: 'nats',
              reason: `HPUB on ${subject}`,
            });
          }
          target.publish(subject, payload);
        };
      },
    });
  };

describe('the bridge, when the client drops headers', () => {
  test('a node of the same app hears one copy, not the scoped one and the bare one', async () => {
    const { node, broker, close } = bus();
    const seen: string[] = [];
    const sub = node('shop', { connect: dropping(broker) });
    await sub.subscribe('x.change.>', heard(seen));

    await node('shop', { connect: dropping(broker) }).publish('x.change.posts.org-1', '{"a":1}');
    await settle();

    expect(seen).toEqual(['x.change.posts.org-1={"a":1}']);
    await close();
  });

  test('a payload the mark cannot ride is never bridged: no unmarked bare copy goes out', async () => {
    const { node, legacy, broker, close } = bus();
    const old: string[] = [];
    legacy().subscribe('x.change.>', (message) => old.push(decoder.decode(message.payload)));
    const seenBySame: string[] = [];
    const seenByOther: string[] = [];
    await node('shop', { connect: dropping(broker) }).subscribe('x.change.>', heard(seenBySame));
    await node('blog', { connect: dropping(broker) }).subscribe('x.change.>', heard(seenByOther));

    await node('shop', { connect: dropping(broker) }).publish('x.change.posts.org-1', 'plain');
    await settle();

    expect(seenBySame).toEqual(['x.change.posts.org-1=plain']);
    expect(seenByOther).toEqual([]);
    expect(old).toEqual([]);
    await close();
  });

  test('an old node still reads the bare copy: the mark is one more key it never asks for', async () => {
    const { node, legacy, broker, close } = bus();
    const old: string[] = [];
    legacy().subscribe('x.change.>', (message) => old.push(decoder.decode(message.payload)));
    const envelope = '{"table":"posts","op":"insert","lsn":"0/1","after":{"id":"p1"}}';

    await node('shop', { connect: dropping(broker) }).publish('x.change.posts.org-1', envelope);
    await settle();

    expect(old).toHaveLength(1);
    expect(old[0]?.startsWith(envelope.slice(0, -1))).toBe(true);
    expect(parseEnvelope(old[0] ?? '')?.change).toEqual(parseEnvelope(envelope)?.change);
    await close();
  });

  test('a bare copy the server refuses is reported, never a rejected publish', async () => {
    const { node, broker, close } = bus();
    const seen: string[] = [];
    const faults: string[] = [];
    await node('shop').subscribe('x.change.>', heard(seen));
    const publisher = node('shop', {
      connect: dropping(broker, (subject) => !subject.startsWith('x.app.')),
      onError: (_error, subject) => faults.push(subject),
    });

    await publisher.publish('x.change.posts.org-1', '{}');
    await settle();

    expect(seen).toEqual(['x.change.posts.org-1={}']);
    expect(faults).toEqual(['x.change.posts.org-1']);
    await close();
  });
});

// The replicator cuts an envelope to `maxPayloadBytes`; the bridge's bare copy is longer than what
// it was handed by the mark and the header, so the limit it announces leaves them room.
describe('the payload limit a transport announces', () => {
  const LIMIT = 1_024;
  /** A server's `max_payload` counts the header block with the payload. */
  const wireBytes = (message: NatsMessage): number => {
    const app = message.header(BUS_APP_HEADER);
    const header = app === undefined ? 0 : `NATS/1.0\r\n${BUS_APP_HEADER}: ${app}\r\n\r\n`.length;
    return header + message.payload.byteLength;
  };
  const limited =
    (broker: FakeNatsBroker): NatsConnect =>
    async (options) =>
      new Proxy(await fakeNatsConnect(broker)(options), {
        get: (client, key) => {
          if (key === 'maxPayload') return LIMIT;
          const value: unknown = Reflect.get(client, key, client);
          return typeof value === 'function' ? value.bind(client) : value;
        },
      });

  test('a payload of exactly that size fits the server twice: scoped, and marked for an old node', async () => {
    const { node, legacy, broker, close } = bus();
    const wire: NatsMessage[] = [];
    legacy().subscribe('>', (message) => wire.push(message));
    const publisher = node('shop', { connect: limited(broker) });
    expect(publisher.maxPayloadBytes).toBeUndefined();
    await publisher.connect();
    const room = publisher.maxPayloadBytes ?? 0;
    expect(room).toBeGreaterThan(LIMIT / 2);

    await publisher.publish('x.change.posts.org-1', `["${'a'.repeat(room - 4)}"]`);
    await settle();

    expect(wire.map((message) => message.subject).sort()).toEqual([
      scopedSubject('shop', 'x.change.posts.org-1'),
      'x.change.posts.org-1',
    ]);
    expect(wire.filter((message) => wireBytes(message) > LIMIT)).toEqual([]);
    await close();
  });

  test('without the bridge there is one copy, and the whole of the server`s limit', async () => {
    const { node, broker, close } = bus({ legacySubjects: false });
    const publisher = node('shop', { connect: limited(broker) });
    await publisher.connect();
    expect(publisher.maxPayloadBytes).toBe(LIMIT);
    await close();
  });
});

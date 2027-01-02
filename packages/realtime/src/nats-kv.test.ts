// Tests for the JetStream KV layer: the bucket guards, the direct reads, and `TransportSet` on top
// of them. Everything runs against the in-memory broker, so expiry is driven by a frozen clock the
// broker and the set share — the same clock the real server would be keeping on its own.

import { describe, expect, spyOn, test } from 'bun:test';
import { frozenClock, isUltimateError, serviceResource } from '@ultimat3/core';
import { busNamespace } from './bus-subject';
import { topic } from './channel';
import { InProcessTransport } from './fanout';
import type { NatsClient } from './nats-client';
import { FakeNatsBroker } from './nats-fake';
import {
  assertBucket,
  assertServerVersion,
  ensureKvBucket,
  jsCall,
  kvGet,
  kvLast,
  kvWrite,
} from './nats-jetstream';
import { decodeToken, encodeToken, NatsKvSet } from './nats-kv';
import { STREAM_ANSWER_MS } from './nats-recent';
import { PresenceRegistry } from './presence';

const BUCKET = 'x-test';

const codeOf = (value: unknown): string =>
  isUltimateError(value) ? value.code : `not an UltimateError: ${String(value)}`;

const caught = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

const thrown = (fn: () => unknown): unknown => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error;
  }
};

interface Harness {
  readonly set: NatsKvSet;
  readonly broker: FakeNatsBroker;
  readonly client: NatsClient;
  readonly tick: (ms: number) => void;
}

async function harness(options: { version?: string; ttlMs?: number } = {}): Promise<Harness> {
  const clock = frozenClock(1_700_000_000_000);
  const broker = new FakeNatsBroker({ clock, ...options });
  const client = broker.client();
  await ensureKvBucket(client, BUCKET, options.ttlMs ?? 30_000);
  const set = new NatsKvSet({
    client: async () => client,
    bucket: BUCKET,
    clock,
    namespace: () => 'app',
  });
  return { set, broker, client, tick: (ms) => clock.advance(ms) };
}

test('refresh reads current stream age exactly once per live member', async () => {
  const { set, client, tick } = await harness({ ttlMs: 90_000 });
  const key = 'presence.room';
  const members = ['ada', 'bob', 'cam'];
  const info = '$JS.API.STREAM.INFO.KV_x-test';
  const { config } = await jsCall(client, info, {});
  const update = (maxAge: number) =>
    jsCall(client, '$JS.API.STREAM.UPDATE.KV_x-test', {
      ...(config as Record<string, unknown>),
      max_age: maxAge,
    });
  for (const member of members) await set.put(key, member, member, 90_000);
  using requests = spyOn(client, 'request');
  for (const member of members) {
    tick(STREAM_ANSWER_MS);
    expect(await set.touch(key, member, 90_000)).toBe(true);
  }
  expect(requests.mock.calls.filter(([subject]) => subject === info)).toHaveLength(members.length);
  await update(60_000_000_000);
  tick(STREAM_ANSWER_MS);
  const before = await set.entries(key);
  requests.mockClear();
  const refusal = { code: 'X_TRANSPORT_PROTOCOL' };
  await expect(set.touch(key, 'ada', 90_000)).rejects.toMatchObject(refusal);
  await expect(set.put(key, 'new', 'no', 90_000)).rejects.toMatchObject(refusal);
  expect(requests.mock.calls.filter(([subject]) => subject === info)).toHaveLength(2);
  expect(requests.mock.calls.some(([subject]) => subject.startsWith('$KV.'))).toBe(false);
  expect(await set.entries(key)).toEqual(before);
  requests.mockClear();
  expect(await set.touch(key, 'missing', 90_000)).toBe(false);
  expect(requests.mock.calls.some(([subject]) => subject === info)).toBe(false);
  await set.put(key, 'new', 'yes', 60_000);
  await update(0);
  await set.put(key, 'unlimited', 'yes', 90_000);
  expect((await set.entries(key)).map((entry) => entry.member)).toContain('unlimited');
});

test('only exact device location, records and roster keys keep legacy retention semantics', async () => {
  const { set } = await harness();
  for (const key of ['device.["/d","tenant","id"]', 'device.open."/d"', 'device.nodes."/d"']) {
    await set.put(key, 'member', 'device state', 300_000);
    expect(await set.touch(key, 'member', 300_000)).toBe(true);
    expect((await set.entries(key))[0]?.value).toBe('device state');
  }
  for (const key of ['device.anything', 'device.open."/d"extra', 'device.["/d","tenant"]']) {
    await expect(set.put(key, 'member', 'no', 300_000)).rejects.toMatchObject({
      code: 'X_TRANSPORT_PROTOCOL',
    });
  }
});

describe('guards', () => {
  test('a bucket name outside [a-zA-Z0-9_-] is refused before it reaches a subject', () => {
    for (const bad of ['x dev', 'x.dev', 'x>dev', '']) {
      expect(codeOf(thrown(() => assertBucket(bad)))).toBe('X_TRANSPORT_PROTOCOL');
    }
    expect(thrown(() => assertBucket('x-dev_1'))).toBeUndefined();
  });

  test('a server older than 2.11 is refused, and the fix names the image', () => {
    const error = thrown(() => assertServerVersion('2.10.22'));

    expect(codeOf(error)).toBe('X_TRANSPORT_PROTOCOL');
    expect(isUltimateError(error) ? error.fix : '').toContain('2.11');
    expect(thrown(() => assertServerVersion('2.11.0'))).toBeUndefined();
    expect(thrown(() => assertServerVersion('3.0.1'))).toBeUndefined();
    expect(codeOf(thrown(() => assertServerVersion('')))).toBe('X_TRANSPORT_PROTOCOL');
  });

  test('ensureKvBucket refuses to run against a server that is too old', async () => {
    const broker = new FakeNatsBroker({ version: '2.9.5' });
    const client = broker.client();

    expect(codeOf(await caught(ensureKvBucket(client, BUCKET, 1_000)))).toBe(
      'X_TRANSPORT_PROTOCOL',
    );
    expect(broker.streams).toEqual([]);
    await client.close();
  });
});

describe('the bucket', () => {
  test('a missing bucket is created with history 1, direct reads and per-message TTL', async () => {
    const { broker } = await harness();

    const config = broker.streamConfig('KV_x-test');

    expect(broker.streams).toEqual(['KV_x-test']);
    expect(config?.['subjects']).toEqual(['$KV.x-test.>']);
    expect(config?.['max_msgs_per_subject']).toBe(1);
    expect(config?.['discard']).toBe('new');
    expect(config?.['deny_delete']).toBe(true);
    expect(config?.['allow_direct']).toBe(true);
    expect(config?.['allow_msg_ttl']).toBe(true);
  });

  test('an existing bucket is left alone: create runs once, not on every connect', async () => {
    const { client, broker } = await harness();
    await kvWrite(client, BUCKET, 'a.b', 'kept', new Map());
    // A second create would be refused outright, so a green second call is proof none was sent.
    broker.fail('STREAM.CREATE', 1);

    await ensureKvBucket(client, BUCKET, 30_000);

    expect(broker.streams).toEqual(['KV_x-test']);
    expect((await kvGet(client, BUCKET, 'a.b'))?.value).toBe('kept');
  });

  test('kvGet on a key nobody wrote is undefined, never a throw', async () => {
    const { client } = await harness();

    expect(await kvGet(client, BUCKET, 'nothing')).toBeUndefined();
  });

  test('kvGet carries the tombstone marker the caller decides on', async () => {
    const { client } = await harness();
    await kvWrite(client, BUCKET, 'a.b', '', new Map([['KV-Operation', 'DEL']]));

    expect((await kvGet(client, BUCKET, 'a.b'))?.operation).toBe('DEL');
  });

  test('kvLast answers with every current value under the filter, and nothing else', async () => {
    const { client } = await harness();
    await kvWrite(client, BUCKET, 'set.one', '1', new Map());
    await kvWrite(client, BUCKET, 'set.two', '2', new Map());
    await kvWrite(client, BUCKET, 'other.three', '3', new Map());

    const records = await kvLast(client, BUCKET, 'set.*');

    expect(records.map((record) => record.value).sort()).toEqual(['1', '2']);
    expect(records.map((record) => record.key).sort()).toEqual(['set.one', 'set.two']);
  });

  test('kvLast on an empty prefix is an empty list, not a hang or a throw', async () => {
    const { client } = await harness();

    expect(await kvLast(client, BUCKET, 'nothing.*')).toEqual([]);
  });
});

describe('token encoding', () => {
  test('a key with dots, spaces and wildcards survives the round trip', () => {
    for (const raw of ['presence.org:o1:cursors', 'a b', '>', '*', 'ünïcøde', '']) {
      expect(decodeToken(encodeToken(raw))).toBe(raw);
    }
  });

  test('an encoded token carries no character a subject would split on', () => {
    expect(encodeToken('presence.org:o1:cursors')).toMatch(/^[A-Za-z0-9_-]*$/);
  });
});

describe('NatsKvSet', () => {
  test('put then entries returns the member, its value and its expiry', async () => {
    const { set } = await harness();
    await set.put('presence.room', 'm1', '{"actorId":"alice"}', 30_000);

    const entries = await set.entries('presence.room');

    expect(entries).toHaveLength(1);
    expect(entries[0]?.member).toBe('m1');
    expect(entries[0]?.value).toBe('{"actorId":"alice"}');
    expect(entries[0]?.expiresAt).toBe(1_700_000_000_000 + 30_000);
  });

  test('a member expires on its own TTL with nobody sweeping it', async () => {
    const { set, tick } = await harness();
    await set.put('presence.room', 'm1', 'a', 10_000);

    tick(9_999);
    expect(await set.entries('presence.room')).toHaveLength(1);
    tick(2);
    expect(await set.entries('presence.room')).toHaveLength(0);
  });

  test('touch extends a live member and refuses an expired one', async () => {
    const { set, tick } = await harness();
    await set.put('presence.room', 'm1', 'a', 10_000);

    tick(5_000);
    expect(await set.touch('presence.room', 'm1', 10_000)).toBe(true);
    tick(9_000);
    expect(await set.entries('presence.room')).toHaveLength(1);
    tick(2_000);
    expect(await set.touch('presence.room', 'm1', 10_000)).toBe(false);
    expect(await set.entries('presence.room')).toHaveLength(0);
  });

  test('touch on a member that was never written is false, never a throw', async () => {
    const { set } = await harness();

    expect(await set.touch('presence.room', 'ghost', 1_000)).toBe(false);
  });

  test('drop leaves a tombstone that entries skips', async () => {
    const { set } = await harness();
    await set.put('presence.room', 'm1', 'a', 30_000);
    await set.put('presence.room', 'm2', 'b', 30_000);

    await set.drop('presence.room', 'm1');

    expect((await set.entries('presence.room')).map((entry) => entry.member)).toEqual(['m2']);
    expect(await set.touch('presence.room', 'm1', 30_000)).toBe(false);
  });

  test('two sets never see each other: one key does not leak into another', async () => {
    const { set } = await harness();
    await set.put('presence.a', 'm1', '1', 30_000);
    await set.put('presence.b', 'm2', '2', 30_000);

    expect((await set.entries('presence.a')).map((entry) => entry.member)).toEqual(['m1']);
    expect((await set.entries('presence.b')).map((entry) => entry.member)).toEqual(['m2']);
  });

  test('a key this bucket did not write is skipped, not a throw that hides every member', async () => {
    const { set, client } = await harness();
    await set.put('presence.room', 'm1', 'a', 30_000);
    // Something else's key under the same prefix: the member token is not base64url at all.
    await kvWrite(
      client,
      BUCKET,
      `app.${encodeToken('presence.room')}.not-a-token!`,
      JSON.stringify({ v: 'b', t: 30_000 }),
      new Map(),
    );

    const entries = await set.entries('presence.room');

    expect(entries.map((entry) => entry.member)).toEqual(['m1']);
  });

  test('a member id carrying a dot stays one member, not two', async () => {
    const { set } = await harness();
    await set.put('presence.room', 'socket.7', 'a', 30_000);

    const entries = await set.entries('presence.room');

    expect(entries.map((entry) => entry.member)).toEqual(['socket.7']);
  });

  test('a write the bus refused raises: a lost put must never read as stored', async () => {
    const { set, broker } = await harness();
    broker.fail('$KV.x-test', 1);

    expect(codeOf(await caught(set.put('presence.room', 'm1', 'a', 30_000)))).toBe(
      'X_TRANSPORT_UNAVAILABLE',
    );
    expect(await set.entries('presence.room')).toEqual([]);
  });
});

// `namespace` arrived after 32.0.1 shipped `NatsKvSet`: a set built by hand without it scopes its
// keys by the service's own namespace, the one the transport derives, never by none.
describe('NatsKvSet without a namespace', () => {
  test("keys land under the service's bus namespace, the transport's default", async () => {
    const clock = frozenClock(1_700_000_000_000);
    const broker = new FakeNatsBroker({ clock });
    const client = broker.client();
    await ensureKvBucket(client, BUCKET, 30_000);
    const set = new NatsKvSet({ client: async () => client, bucket: BUCKET, clock });
    await set.put('room', 'ada', 'here', 30_000);
    const own = busNamespace(serviceResource().serviceName);
    expect((await kvLast(client, BUCKET, `${own}.*.*`)).map((record) => record.key)).toEqual([
      `${own}.${encodeToken('room')}.${encodeToken('ada')}`,
    ]);
    expect((await set.entries('room')).map((entry) => entry.member)).toEqual(['ada']);
  });
});

describe('presence over the bus', () => {
  test('a member joined on one node is listed on another, and expires without a sweeper', async () => {
    const clock = frozenClock(1_700_000_000_000);
    const broker = new FakeNatsBroker({ clock });
    const nodes = [broker.client(), broker.client()];
    const [first, second] = nodes;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (first === undefined || second === undefined) return;
    await ensureKvBucket(first, BUCKET, 30_000);
    const registries = [first, second].map(
      (client) =>
        new PresenceRegistry({
          transport: {
            name: 'nats',
            publish: async () => undefined,
            subscribe: async () => ({ subject: '', unsubscribe: () => undefined }),
            close: async () => undefined,
            onReconnect: () => () => undefined,
            shared: new NatsKvSet({
              client: async () => client,
              bucket: BUCKET,
              clock,
              namespace: () => 'app',
            }),
          },
          clock,
          ttlMs: 30_000,
        }),
    );
    const [joiner, observer] = registries;
    expect(joiner).toBeDefined();
    expect(observer).toBeDefined();
    if (joiner === undefined || observer === undefined) return;
    const room = topic('org', 'o1', 'cursors');

    await joiner.join(room, { id: 'm1', actorId: 'alice', meta: { x: 1 } });

    expect((await observer.list(room)).map((member) => member.actorId)).toEqual(['alice']);
    clock.advance(30_001);
    expect(await observer.list(room)).toEqual([]);

    for (const node of nodes) await node.close();
  });
});

// One batch direct read answers at most `batch` (1,000) messages, and `kvLast` read one batch —
// so presence past 1,000 members was truncated, and `sweep()`, which differences the full set,
// then announced a `leave` for every member past the cut.
describe('a presence set past one batch', () => {
  const MEMBERS = 1_500;

  test('every member is read, exactly as the in-process set holds them', async () => {
    const { set } = await harness();
    const local = new InProcessTransport({ clock: frozenClock(1_700_000_000_000) }).shared;
    for (let index = 0; index < MEMBERS; index += 1) {
      await set.put('presence.big', `m${index}`, 'v', 30_000);
      await local.put('presence.big', `m${index}`, 'v', 30_000);
    }
    const members = (entries: readonly { member: string }[]): string[] =>
      entries.map((entry) => entry.member).sort();

    const over = await set.entries('presence.big');
    expect(over).toHaveLength(MEMBERS);
    expect(members(over)).toEqual(members(await local.entries('presence.big')));
  });

  test('a batch that ends on any status but end-of-batch is an error, never a short read', async () => {
    const { client } = await harness();
    const stalled: NatsClient = {
      ...client,
      requestMany: async () => [
        {
          subject: 'x',
          payload: new Uint8Array(0),
          status: 408,
          header: () => undefined,
        } as never,
      ],
    };
    expect(codeOf(await caught(kvLast(stalled, BUCKET, 'presence.*')))).toBe(
      'X_TRANSPORT_UNAVAILABLE',
    );
  });
});

// `nats`' `requestMany` RESOLVES when its wait runs out, with whatever arrived: a connection that
// dropped under a batch read as a room with nobody in it, and the sweep announced every live
// member's `leave` — which nothing corrected, because the next sweep re-tracks them silently.
describe('a batch read that never finished', () => {
  const GET = '$JS.API.DIRECT.GET';

  test('is refused, whether some of it arrived or none — never answered as the set', async () => {
    const { set, broker } = await harness();
    for (const member of ['a', 'b', 'c']) await set.put('presence.room', member, 'v', 30_000);

    for (const arrived of [0, 1, 3]) {
      broker.cut(GET, arrived);
      expect(codeOf(await caught(set.entries('presence.room')))).toBe('X_TRANSPORT_UNAVAILABLE');
    }
    expect(await set.entries('presence.room')).toHaveLength(3);
    // An empty set is still an answer: the server says so (`404`), and nothing is refused.
    expect(await set.entries('presence.nobody')).toEqual([]);
  });

  test('a cut under the sweep announces no leave, and the member that really left still is', async () => {
    const { set, broker, tick } = await harness();
    const sent: string[] = [];
    const transport = {
      name: 'nats',
      publish: async (_subject: string, payload: string) => void sent.push(payload),
      subscribe: async () => ({ subject: '', unsubscribe: () => undefined }),
      close: async () => undefined,
      onReconnect: () => () => undefined,
      shared: set,
    };
    const presence = new PresenceRegistry({ transport, ttlMs: 30_000 });
    const room = topic('org', 'o1', 'cursors');
    await presence.join(room, { id: 'stays', actorId: 'alice' });
    tick(20_000);
    await presence.join(room, { id: 'goes', actorId: 'bob' });

    // The election's read first, then the room's own: a cut in either fails the pass whole.
    for (const survivesElection of [false, true]) {
      if (survivesElection) {
        broker.cut(GET, 0);
        expect(codeOf(await caught(presence.sweep(room)))).toBe('X_TRANSPORT_UNAVAILABLE');
      } else {
        broker.cut(GET, 0);
        expect(codeOf(await caught(presence.sweepAll()))).toBe('X_TRANSPORT_UNAVAILABLE');
      }
    }
    expect(await presence.sweepAll()).toEqual([]);

    tick(5_000);
    expect(await presence.heartbeat(room, 'stays')).toBe(true);
    await set.drop(`presence.${room}`, 'goes');
    expect((await presence.sweepAll()).map((member) => member.id)).toEqual(['goes']);
  });
});

// Regression proofs for retained positions across metadata edits, rollout and raw broker expiry.
import { expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { topic } from './channel-decl';
import { capturePosition, comparePosition, POSITION_RETENTION_MS } from './channel-position';
import { FakeNatsBroker, fakeNatsConnect } from './nats-fake';
import { jsCall, kvLast } from './nats-jetstream';
import { NatsKvSet } from './nats-kv';
import { NatsTransport } from './nats-transport';

function harness(legacySubjects = false) {
  const clock = frozenClock(0);
  const broker = new FakeNatsBroker({ clock });
  const client = broker.client();
  const node = new NatsTransport({
    url: 'nats://fake.test:4222',
    bucket: 'rooms',
    retainedBucket: 'channel_positions',
    clock,
    connect: fakeNatsConnect(broker),
    legacySubjects,
  });
  return { clock, broker, client, node };
}

test('a retained position on a disconnected client is unavailable, not an old server', async () => {
  const { broker, client, node } = harness();
  try {
    await capturePosition(node, topic('room'));
    for (const connection of broker.clients) {
      const version = connection.version;
      Object.defineProperty(connection, 'version', {
        get: () => (connection.connected ? version : ''),
      });
    }
    broker.drop();
    await expect(capturePosition(node, topic('room'))).rejects.toMatchObject({
      code: 'X_TRANSPORT_UNAVAILABLE',
    });
  } finally {
    await node.close();
    await client.close();
  }
});

test('retained reads reject a ceiling lowered on the same connection', async () => {
  const { clock, broker, client, node } = harness();
  try {
    const name = topic('room');
    const position = await capturePosition(node, name);
    await jsCall(client, '$JS.API.STREAM.UPDATE.KV_channel_positions', {
      ...broker.streamConfig('KV_channel_positions'),
      max_age: 60_000_000_000,
    });
    clock.advance(61_000);
    await expect(comparePosition(node, name, position)).rejects.toMatchObject({
      code: 'X_TRANSPORT_PROTOCOL',
    });
  } finally {
    await node.close();
    await client.close();
  }
});

test('a rollout capture stays unknown despite a lowered retained ceiling', async () => {
  const { broker, client, node } = harness(true);
  try {
    const name = topic('room');
    const position = await capturePosition(node, name);
    const unmarked = (await node.shared.entries(`channel-position:${name}`))[0]?.value;
    expect(unmarked).toBeDefined();
    await jsCall(client, '$JS.API.STREAM.UPDATE.KV_channel_positions', {
      ...broker.streamConfig('KV_channel_positions'),
      max_age: 60_000_000_000,
    });
    expect(await comparePosition(node, name, position)).toEqual({ verdict: 'unknown' });
    await expect(comparePosition(node, name, unmarked ?? '')).rejects.toMatchObject({
      code: 'X_TRANSPORT_PROTOCOL',
    });
  } finally {
    await node.close();
    await client.close();
  }
});

test('an unlimited retained stream still expires raw KV through the message TTL', async () => {
  const { clock, client, node } = harness();
  try {
    await jsCall(client, '$JS.API.STREAM.CREATE.KV_channel_positions', {
      name: 'KV_channel_positions',
      subjects: ['$KV.channel_positions.>'],
      max_age: 0,
      allow_msg_ttl: true,
      max_msgs_per_subject: 1,
      retention: 'limits',
      discard: 'new',
    });
    await capturePosition(node, topic('room'));
    clock.advance(POSITION_RETENTION_MS - 1);
    expect(await kvLast(client, 'channel_positions', '>')).toHaveLength(1);
    clock.advance(2_001);
    expect(await kvLast(client, 'channel_positions', '>')).toEqual([]);
  } finally {
    await node.close();
    await client.close();
  }
});

test('a legacy writer cannot make a new reader confirm an unchanged page during rollout', async () => {
  const { clock, client, node } = harness(true);
  try {
    const name = topic('room');
    const position = await capturePosition(node, name);
    const unmarked = (await node.shared.entries(`channel-position:${name}`))[0]?.value;
    expect(unmarked).toBeDefined();
    const old = new NatsKvSet({ client: async () => client, bucket: 'rooms', clock });
    await old.put(`channel-position:${name}`, 'position', 'old-worker-event', 30_000);
    expect(await comparePosition(node, name, position)).toEqual({ verdict: 'unknown' });
    // Pages captured before the upgrade have no rollout marker, but must not trust equality either.
    expect(await comparePosition(node, name, unmarked ?? '')).toEqual({ verdict: 'unknown' });
  } finally {
    await node.close();
    await client.close();
  }
});

test('a rejected retained stream suggests a different unused candidate', async () => {
  const { client, node } = harness();
  try {
    await jsCall(client, '$JS.API.STREAM.CREATE.KV_channel_positions', {
      name: 'KV_channel_positions',
      subjects: ['$KV.channel_positions.>'],
      max_age: 60_000_000_000,
    });
    await expect(node.shared.entries('channel-position:room')).rejects.toMatchObject({
      fix: expect.stringContaining('NATS_RETAINED_KV_BUCKET=channel_positions_retained'),
    });
  } finally {
    await node.close();
    await client.close();
  }
});

test('a rollout capture stays unknown when its first join follows bridge removal', async () => {
  const { clock, broker, client, node } = harness(true);
  const upgraded = new NatsTransport({
    url: 'nats://fake.test:4222',
    bucket: 'rooms',
    retainedBucket: 'channel_positions',
    clock,
    connect: fakeNatsConnect(broker),
    legacySubjects: false,
  });
  try {
    const name = topic('room');
    const position = await capturePosition(node, name);
    const old = new NatsKvSet({ client: async () => client, bucket: 'rooms', clock });
    await old.put(`channel-position:${name}`, 'position', 'old-worker-event', 30_000);
    await node.close();
    clock.advance(31_000);
    expect(await comparePosition(upgraded, name, position)).toEqual({ verdict: 'unknown' });
    const fresh = await capturePosition(upgraded, name);
    expect(await comparePosition(upgraded, name, fresh)).toEqual({
      verdict: 'unchanged',
      position: fresh,
    });
  } finally {
    await node.close();
    await upgraded.close();
    await client.close();
  }
});

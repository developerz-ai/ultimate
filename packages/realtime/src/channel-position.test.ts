// Shared invalidation positions survive nodes and periods with no subscribers.
import { expect, spyOn, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { topic } from './channel-decl';
import { capturePosition, comparePosition, POSITION_RETENTION_MS } from './channel-position';
import { presenceEvent } from './channel-presence';
import { sendChannelEvent } from './channel-publish';
import { InProcessTransport } from './fanout';
import { FakeNatsBroker, fakeNatsConnect } from './nats-fake';
import { ensureKvBucket, jsCall, kvStream } from './nats-jetstream';
import { NatsTransport } from './nats-transport';
import { selectTransport } from './transport-env';

const name = topic('position-room');

test('embedded transport selection honors a configured ceiling above the floor', async () => {
  const { transport } = selectTransport({}, { presenceTtlMs: 90_000 });
  try {
    await transport.shared.put('room', 'alice', 'value', 90_000);
    expect(await transport.shared.touch('room', 'alice', 90_000)).toBe(true);
    await expect(transport.shared.touch('room', 'alice', 90_001)).rejects.toMatchObject({
      code: 'X_PRESENCE_TTL_EXCEEDED',
    });
  } finally {
    await transport.close();
  }
});

test.each([0, 'invalid'] as const)('NATS presence reports max_age %p', async (maxAge) => {
  const broker = new FakeNatsBroker();
  const stream = kvStream('presence');
  await jsCall(broker.client(), `$JS.API.STREAM.CREATE.${stream}`, {
    name: stream,
    subjects: ['$KV.presence.>'],
    max_age: maxAge,
  });
  const bus = new NatsTransport({
    url: 'nats://bus.test:4222',
    bucket: 'presence',
    connect: fakeNatsConnect(broker),
  });
  try {
    const write = bus.shared.put('room', 'alice', 'value', POSITION_RETENTION_MS);
    if (maxAge === 0) await write;
    else await expect(write).rejects.toMatchObject({ code: 'X_TRANSPORT_PROTOCOL' });
    expect(broker.streamConfig(stream)?.['max_age']).toBe(maxAge);
  } finally {
    await bus.close();
  }
});

test('the NATS companion is lazy and reasserted after reconnect', async () => {
  const broker = new FakeNatsBroker();
  const bus = new NatsTransport({
    url: 'nats://bus.test:4222',
    bucket: 'presence',
    presenceBucket: 'first-use',
    connect: fakeNatsConnect(broker),
  });
  try {
    await bus.connect();
    await bus.publish('x.change.posts', '{}');
    expect(broker.streams).toEqual([]);
    await ensureKvBucket(broker.client(), 'presence_retained', 60_000);
    await expect(capturePosition(bus, name)).rejects.toMatchObject({
      code: 'X_TRANSPORT_PROTOCOL',
    });
    broker.drop();
    broker.forget();
    broker.restore();
    const position = await capturePosition(bus, name);
    expect(await comparePosition(bus, name, position)).toMatchObject({ verdict: 'unchanged' });
    expect(broker.streams).toEqual(['KV_presence_retained']);
    broker.drop();
    broker.forget();
    broker.restore();
    expect(await comparePosition(bus, name, position)).toEqual({ verdict: 'unknown' });
    expect(broker.streams).toEqual(['KV_presence_retained']);
  } finally {
    await bus.close();
  }
});

test.each(['memory', 'nats'] as const)(
  '%s separates presence TTL from position retention',
  async (kind) => {
    const clock = frozenClock(1_700_000_000_000);
    const broker = new FakeNatsBroker({ clock });
    const options = {
      url: 'nats://bus.test:4222',
      bucket: 'retention',
      clock,
      connect: fakeNatsConnect(broker),
    };
    const writer =
      kind === 'memory' ? new InProcessTransport({ clock }) : new NatsTransport(options);
    const reader = kind === 'memory' ? writer : new NatsTransport(options);
    const key = 'presence.room';
    const member = 'alice';
    try {
      await writer.shared.put(key, member, 'original', 60_000);
      expect(await writer.shared.touch(key, member, 60_000)).toBe(true);
      const before = await reader.shared.entries(key);
      expect(before).toEqual([
        { member, value: 'original', expiresAt: clock.now().getTime() + 60_000 },
      ]);
      const tooLong = 6 * 60 * 60 * 1_000;
      const refusal = { code: 'X_PRESENCE_TTL_EXCEEDED' };
      await expect(writer.shared.put(key, member, 'replacement', tooLong)).rejects.toMatchObject(
        refusal,
      );
      await expect(writer.shared.touch(key, member, tooLong)).rejects.toMatchObject(refusal);
      expect(await reader.shared.entries(key)).toEqual(before);

      const position = await capturePosition(writer, name);
      clock.advance(60_000);
      expect(await reader.shared.entries(key)).toEqual([]);
      clock.advance(POSITION_RETENTION_MS - 60_000 - 1);
      expect(await comparePosition(reader, name, position)).toEqual({
        verdict: 'unchanged',
        position,
      });
      clock.advance(1);
      expect(await comparePosition(reader, name, position)).toEqual({ verdict: 'unknown' });
    } finally {
      if (reader !== writer) await reader.close();
      await writer.close();
    }
  },
);

test('independent NATS nodes share initialized positions and subscriber-free publishes', async () => {
  const clock = frozenClock(1_700_000_000_000);
  const broker = new FakeNatsBroker({ clock });
  const options = {
    url: 'nats://bus.test:4222',
    bucket: 'positions',
    clock,
    connect: fakeNatsConnect(broker),
  };
  const a = new NatsTransport(options);
  const b = new NatsTransport(options);
  try {
    const before = await capturePosition(a, name);
    expect(before.length).toBeGreaterThan(0);
    expect(await capturePosition(b, name)).toBe(before);
    await sendChannelEvent(b, name, { changed: true });
    expect(await comparePosition(a, name, before)).toMatchObject({ verdict: 'changed' });
    const current = await capturePosition(a, name);
    await sendChannelEvent(b, name, presenceEvent('sync', []));
    expect(await comparePosition(a, name, current)).toEqual({
      verdict: 'unchanged',
      position: current,
    });
  } finally {
    await a.close();
    await b.close();
  }
});

test('a delayed initialization cannot restore a position that predates a publish', async () => {
  const bus = new InProcessTransport();
  const put = bus.retained.put.bind(bus.retained);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first = true;
  const spy = spyOn(bus.retained, 'put').mockImplementation(async (...args) => {
    if (first) {
      first = false;
      entered.resolve();
      await release.promise;
    }
    await put(...args);
  });
  try {
    const capturing = capturePosition(bus, name);
    await entered.promise;
    const other = await capturePosition(bus, name);
    await sendChannelEvent(bus, name, { changed: true });
    release.resolve();
    await capturing;
    expect(await comparePosition(bus, name, other)).toMatchObject({ verdict: 'changed' });
  } finally {
    spy.mockRestore();
    await bus.close();
  }
});

test('expired state is unknown and failures propagate', async () => {
  const clock = frozenClock(1_700_000_000_000);
  const bus = new InProcessTransport({ clock });
  const before = await capturePosition(bus, name);
  clock.advance(POSITION_RETENTION_MS + 1);
  expect(await comparePosition(bus, name, before)).toEqual({ verdict: 'unknown' });
  const failure = new TypeError('shared unavailable');
  const spy = spyOn(bus.retained, 'entries').mockRejectedValue(failure);
  try {
    await expect(capturePosition(bus, name)).rejects.toBe(failure);
    await expect(comparePosition(bus, name, before)).rejects.toBe(failure);
  } finally {
    spy.mockRestore();
    await bus.close();
  }
});

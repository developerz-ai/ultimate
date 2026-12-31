// Shared invalidation positions survive nodes and periods with no subscribers.
import { expect, spyOn, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { topic } from './channel-decl';
import { capturePosition, comparePosition, POSITION_RETENTION_MS } from './channel-position';
import { presenceEvent } from './channel-presence';
import { sendChannelEvent } from './channel-publish';
import { InProcessTransport } from './fanout';
import { FakeNatsBroker, fakeNatsConnect } from './nats-fake';
import { NatsTransport } from './nats-transport';

const name = topic('position-room');

test('independent NATS nodes share initialized positions and subscriber-free publishes', async () => {
  const clock = frozenClock(1_700_000_000_000);
  const broker = new FakeNatsBroker({ clock });
  const options = {
    url: 'nats://bus.test:4222',
    bucket: 'positions',
    legacySubjects: false,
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
  const put = bus.shared.put.bind(bus.shared);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first = true;
  const spy = spyOn(bus.shared, 'put').mockImplementation(async (...args) => {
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

test('a rollout capture needs no shared read even after the bridge is removed', async () => {
  const bus = Object.assign(new InProcessTransport(), { legacySubjects: true });
  const captured = await capturePosition(bus, name);
  const spy = spyOn(bus.shared, 'entries').mockRejectedValue(new TypeError('shared unavailable'));
  try {
    expect(await comparePosition(bus, name, captured)).toEqual({ verdict: 'unknown' });
    bus.legacySubjects = false;
    expect(await comparePosition(bus, name, captured)).toEqual({ verdict: 'unknown' });
    expect(spy).not.toHaveBeenCalled();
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
  const spy = spyOn(bus.shared, 'entries').mockRejectedValue(failure);
  try {
    await expect(capturePosition(bus, name)).rejects.toBe(failure);
    await expect(comparePosition(bus, name, before)).rejects.toBe(failure);
  } finally {
    spy.mockRestore();
    await bus.close();
  }
});

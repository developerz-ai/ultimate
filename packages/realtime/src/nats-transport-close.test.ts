// Tests for `NatsTransport.close()` against a dial it raced: a late client asserts no bucket and is
// closed by the dial itself, `close()` waits within a bound for a dial already asserting the
// bucket, and the drop summary's window is armed on the injected scheduler.

import { describe, expect, test } from 'bun:test';
import { frozenClock, installLogSink } from '@ultimat3/core';
import { ManualScheduler } from './client-harness-fixture';
import type { NatsClient, NatsConnect } from './nats-client';
import { FakeNatsBroker, fakeNatsConnect } from './nats-fake';
import { OUTAGE_SUMMARY_WINDOW_MS } from './nats-reports';
import { NatsTransport } from './nats-transport';
import { STOP_DEADLINE_MS } from './replicator-deadline';
import { untilTurn } from './turns-fixture';

/**
 * The client's first request (the bucket's STREAM.INFO) parked until the test answers it: the dial
 * has landed and is asserting the bucket on a client `close()` cannot see yet.
 */
function heldAssert(
  client: NatsClient,
  answered: Promise<void>,
  closing: 'answers' | 'hangs' = 'answers',
): NatsClient {
  return {
    get version() {
      return client.version;
    },
    get connected() {
      return client.connected;
    },
    publish: (subject, payload) => client.publish(subject, payload),
    subscribe: (subject, handler) => client.subscribe(subject, handler),
    flush: () => client.flush(),
    request: async (subject, payload, options) => {
      await answered;
      return client.request(subject, payload, options);
    },
    requestMany: (subject, payload, options) => client.requestMany(subject, payload, options),
    close: () => (closing === 'hangs' ? new Promise<void>(() => undefined) : client.close()),
  };
}

/** A transport whose dial is parked at `stage` until the test lets it go on. */
function held(stage: 'connect' | 'assert', closing: 'answers' | 'hangs' = 'answers') {
  const broker = new FakeNatsBroker({ clock: frozenClock(1_700_000_000_000) });
  const open = fakeNatsConnect(broker);
  const timers = new ManualScheduler();
  const gate = Promise.withResolvers<void>();
  const opened: NatsClient[] = [];
  let asked = false;
  const connect: NatsConnect = async (options) => {
    asked = true;
    if (stage === 'connect') await gate.promise;
    const client = await open(options);
    opened.push(client);
    return stage === 'assert' ? heldAssert(client, gate.promise, closing) : client;
  };
  const transport = new NatsTransport({
    url: 'nats://bus.test:4222',
    bucket: 'x-test',
    connect,
    scheduler: timers.schedule,
    onError: () => undefined,
  });
  return {
    broker,
    timers,
    transport,
    opened,
    go: () => gate.resolve(),
    asked: () => asked,
  };
}

const settled = (promise: Promise<unknown>): (() => boolean) => {
  let done = false;
  void promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  return () => done;
};

describe('NatsTransport.close() racing a dial', () => {
  test('a dial still connecting asserts no bucket when it lands, and closes its client', async () => {
    const { broker, transport, opened, go, asked } = held('connect');
    transport.connectInBackground();
    await untilTurn(asked, 'the dial parked in connect');

    // Not waited for: it has no client yet, and may hold the whole connect budget.
    await transport.close();
    go();
    await untilTurn(() => opened.length === 1, 'the late client opened');
    await untilTurn(() => broker.clients.length === 0, 'the late client closed');
    expect(broker.streams).toEqual([]);
  });

  test('closes a dial asserting the bucket at once, and waits for that dial to end', async () => {
    const { broker, transport, opened, go } = held('assert');
    const connecting = transport.connect().catch((error: unknown) => error);
    await untilTurn(() => opened.length === 1, 'the dial landed, asserting the bucket');

    const closing = transport.close();
    const closed = settled(closing);
    // Closed at once, so the assert creates nothing; the close itself waits for the dial to end.
    await untilTurn(() => broker.clients.length === 0, 'the asserting client closed');
    await Promise.resolve();
    expect(closed()).toBe(false);

    go();
    await closing;
    expect(broker.streams).toEqual([]);
    await connecting;
  });

  test('an assert that never answers holds close() to the stop deadline, no longer', async () => {
    const { broker, timers, transport, opened, go } = held('assert');
    transport.connectInBackground();
    await untilTurn(() => opened.length === 1, 'the dial landed, asserting the bucket');

    const closing = transport.close();
    await untilTurn(() => timers.pending === STOP_DEADLINE_MS, 'the stop deadline armed');
    timers.fire();
    await closing;

    go();
    await untilTurn(() => broker.clients.length === 0, 'the late client closed');
    expect(broker.streams).toEqual([]);
  });

  test('a landing client whose close() never answers still holds close() to the deadline', async () => {
    const { timers, transport, opened } = held('assert', 'hangs');
    transport.connectInBackground();
    await untilTurn(() => opened.length === 1, 'the dial landed, asserting the bucket');

    const closing = transport.close();
    await untilTurn(() => timers.pending === STOP_DEADLINE_MS, 'the stop deadline armed');
    timers.fire();
    await closing;
  });

  // The window between the assert's last closed check and the dial installing the client is a few
  // microtasks wide: every offset across it is tried, and none may leave a client open.
  test('a close() landing as the assert ends never leaves the client open', async () => {
    for (let offset = 0; offset < 40; offset += 1) {
      const { broker, transport, opened, go } = held('assert');
      transport.connectInBackground();
      await untilTurn(() => opened.length === 1, 'the dial landed, asserting the bucket');
      go();
      for (let turn = 0; turn < offset; turn += 1) await Promise.resolve();
      await transport.close();
      await untilTurn(() => broker.clients.length === 0, `no client left open (offset ${offset})`);
      expect(transport.connected).toBe(false);
    }
  });
});

describe('the drop summary window', () => {
  test('is armed on the transport scheduler, so a test fires the summary by hand', async () => {
    const lines: string[] = [];
    const release = installLogSink((line) => {
      lines.push((JSON.parse(line) as { msg: string }).msg);
    });
    const broker = new FakeNatsBroker();
    const timers = new ManualScheduler();
    const transport = new NatsTransport({
      url: 'nats://bus.test:4222',
      bucket: 'x-test',
      connect: fakeNatsConnect(broker),
      scheduler: timers.schedule,
      onError: () => undefined,
    });
    try {
      await transport.connect();
      for (let i = 0; i < 3; i += 1) {
        broker.drop();
        broker.restore();
      }
      await untilTurn(() => transport.connected, 'the last restore');
      expect(timers.pending).toBe(OUTAGE_SUMMARY_WINDOW_MS);
      timers.fire();
      expect(lines.filter((msg) => msg === 'nats transport outages')).toHaveLength(1);
    } finally {
      release();
      await transport.close();
    }
  });
});

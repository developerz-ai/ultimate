// The in-process bus against a real nats-server, one operation at a time: where they agree both
// answer the same, and what the in-process bus only warns about is what the server really does.
//
//   TEST_NATS_URL=nats://127.0.0.1:14222 bun test ./packages/realtime/src/fanout-portable.live.test.ts

import { afterAll, describe, expect, test } from 'bun:test';
import { stringField } from '@ultimat3/core';
import { InProcessTransport, type Transport } from './fanout';
import { NatsTransport } from './nats-transport';

const url = Bun.env['TEST_NATS_URL'];
const APP = `portable${crypto.randomUUID().slice(0, 8)}`;

const opened: Transport[] = [];
const open = (make: () => Transport) => (): Transport => {
  const bus = make();
  opened.push(bus);
  return bus;
};
afterAll(async () => {
  for (const bus of opened) await bus.close();
});

const nats = open(
  () => new NatsTransport({ url: url ?? '', bucket: APP, app: APP, onError: () => undefined }),
);
const BUSES: readonly (readonly [string, () => Transport])[] = [
  ['in-process', open(() => new InProcessTransport())],
  ['nats', nats],
];

// real-clock: a real nats-server delivers on its own time, not this process's
const settle = (): Promise<void> => Bun.sleep(150);

describe.skipIf(url === undefined).each(BUSES)('live · %s bus', (_name, make) => {
  test('one handler subscribed twice is two subscriptions', async () => {
    const bus = make();
    let heard = 0;
    const handler = (): void => {
      heard += 1;
    };
    const first = await bus.subscribe('twice', handler);
    await bus.subscribe('twice', handler);
    await bus.publish('twice', 'x');
    await settle();
    expect(heard).toBe(2);
    first.unsubscribe();
    await bus.publish('twice', 'x');
    await settle();
    expect(heard).toBe(3);
  });

  test('a subscriber added while a message is delivered does not hear it', async () => {
    const bus = make();
    const heard: string[] = [];
    const inner: Promise<unknown>[] = [];
    await bus.subscribe('late', () => {
      if (inner.length === 0) inner.push(bus.subscribe('late', (payload) => heard.push(payload)));
    });
    await bus.publish('late', 'one');
    await settle();
    await Promise.all(inner);
    await bus.publish('late', 'two');
    await settle();
    expect(heard).toEqual(['two']);
  });
});

describe.skipIf(url === undefined)('live · what the in-process bus warns about', () => {
  test('a payload past 1 MiB is refused, and one under it is carried', async () => {
    const bus = nats();
    const heard: number[] = [];
    await bus.subscribe('size', (payload) => heard.push(payload.length));
    const refusal: unknown = await bus
      .publish('size', 'x'.repeat((1 << 20) + 1))
      .catch((error: unknown) => error);
    expect(stringField(refusal, 'code')).toBe('X_TRANSPORT_UNAVAILABLE');
    await bus.publish('size', 'x'.repeat(1 << 20));
    await settle();
    expect(heard).toEqual([1 << 20]);
  });

  test('a subject with whitespace or an empty token never arrives as it was published', async () => {
    for (const subject of ['spaced.a b', 'emptied..a', 'trailing.']) {
      const bus = nats();
      const heard: string[] = [];
      await bus.subscribe('>', (_payload, on) => heard.push(on));
      await bus.publish(subject, 'x').catch(() => undefined);
      await settle();
      expect(heard).not.toContain(subject);
    }
  });

  test.each([
    ['presence.room', 60_001, 'X_TRANSPORT_PROTOCOL'],
    ['presence.room', 60_000, undefined],
    ['channel-position:chat', 86_400_000, undefined],
    ['device.open."/d"', 600_000, undefined],
  ])('%s kept for %i ms: what is warned about is refused, and nothing else', async (...of) => {
    const [key, ttlMs, code] = of;
    const write = nats().shared.put(key, 'ada', 'here', ttlMs);
    const refusal: unknown = await write.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(stringField(refusal, 'code')).toBe(code);
  });
});

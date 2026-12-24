// What a NATS connection cannot carry, against a real server: refused to the caller that asked, with
// the connection every other tenant's updates ride left alone. A subscription the server hangs up on
// is sent again by the client on every reconnect, so one was an outage for as long as it was held.
//
//   TEST_NATS_URL=nats://127.0.0.1:14222 bun test ./packages/realtime/src/nats-wire.live.test.ts

import { afterAll, describe, expect, test } from 'bun:test';
import { NatsTransport } from './nats-transport';

const url = Bun.env['TEST_NATS_URL'];
const APP = `wire${crypto.randomUUID().slice(0, 8)}`;
const opened: NatsTransport[] = [];
afterAll(async () => {
  for (const bus of opened) await bus.close();
});

// real-clock: a real nats-server hangs up, and is dialled again, on its own time
const settle = (): Promise<void> => Bun.sleep(400);
const LONG = 'a'.repeat(5_000);
const BIG = 'v'.repeat(1_200_000);

const CASES: readonly (readonly [
  string,
  'X_TRANSPORT_PROTOCOL' | 'X_TRANSPORT_UNAVAILABLE',
  (bus: NatsTransport) => Promise<unknown>,
])[] = [
  [
    'a subscription past the control line',
    'X_TRANSPORT_PROTOCOL',
    (b) => b.subscribe(LONG, () => 0),
  ],
  [
    'a subscription holding a space',
    'X_TRANSPORT_PROTOCOL',
    (b) => b.subscribe('node.a b', () => 0),
  ],
  [
    'a subscription holding a line break',
    'X_TRANSPORT_PROTOCOL',
    (b) => b.subscribe('node.a\r\nPUB evil 0\r\n', () => 0),
  ],
  ['a subject past the control line', 'X_TRANSPORT_PROTOCOL', (b) => b.publish(LONG, '{}')],
  ['a subject with an empty token', 'X_TRANSPORT_PROTOCOL', (b) => b.publish('a..b', '{}')],
  ['a presence id past it', 'X_TRANSPORT_PROTOCOL', (b) => b.shared.put('r', LONG, '{}', 60_000)],
  ['an event over max_payload', 'X_TRANSPORT_UNAVAILABLE', (b) => b.publish('x.channel.r', BIG)],
  [
    'a presence value over it',
    'X_TRANSPORT_UNAVAILABLE',
    (b) => b.shared.put('r', 'm', BIG, 60_000),
  ],
];

describe.skipIf(url === undefined)('live · refused before a byte of it is written', () => {
  test.each(CASES)('%s', async (_name, code, act) => {
    const bus = new NatsTransport({
      url: url ?? '',
      bucket: APP,
      app: APP,
      backoff: { base: 20, max: 20, factor: 1, jitter: 'none' },
      onError: () => undefined,
    });
    opened.push(bus);
    let drops = 0;
    bus.onReconnect(() => {
      drops += 1;
    });
    const heard: string[] = [];
    await bus.subscribe('x.other.tenant', (payload) => heard.push(payload));
    const refused: unknown = await act(bus).then(
      () => 'accepted',
      (error: unknown) => error,
    );
    await settle();
    await bus.publish('x.other.tenant', '"still here"');
    await settle();
    expect({ drops, heard }).toEqual({ drops: 0, heard: ['"still here"'] });
    expect(refused).toMatchObject({ code });
    // Named by its size, never spelled out: a subject holds ids, a payload holds a row.
    const { cause, fix } = refused as { cause: string; fix: string };
    expect(cause.length).toBeLessThan(400);
    expect(fix).not.toContain('reachable nats-server');
  });
});

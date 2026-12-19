// Framing under load, against a real nats-server: thousands of 500–700 byte messages carrying
// multi-byte UTF-8, published in bursts, must arrive whole, in order and byte-identical, on a
// connection that never drops. A sync node in production logged `parse error [0]` (the library's
// parser losing a MSG boundary) every few minutes; this is the reproduction that was tried, and
// `As of 2026-12` it passes under Bun 1.4.5 — the loss was not reproduced here.
//
// Then the failure itself, whatever causes it: bytes the parser cannot frame end the library's
// reader, and the connection is replaced AT ONCE rather than at the next missed ping.
//
// Skips unless TEST_NATS_URL names a server (`docker/test-services.env`).

import { afterAll, describe, expect, test } from 'bun:test';
import type { NatsClient } from './nats-client';
import { parseNatsUrl } from './nats-client';
import { openNatsClient, PING_INTERVAL_MS } from './nats-lib-client';
import { relayTo, throughRelay } from './nats-relay-fixture';

const url = Bun.env['TEST_NATS_URL'];

const MESSAGES = 5_000;
const BURST = 250;
/** Multi-byte on purpose: a boundary computed in characters instead of bytes is off by these. */
const GLYPHS = ['é', 'ß', '中', '文', '🙂', '∑', 'a', 'z', '0', '"'];

/** Message `n`: 500–700 BYTES, a mix of 1-, 2-, 3- and 4-byte characters, unique per `n`. */
function body(n: number): Uint8Array {
  const target = 500 + ((n * 7919) % 201);
  const encoder = new TextEncoder();
  let text = `#${n}:`;
  let i = n;
  while (encoder.encode(text).byteLength < target - 4) {
    text += GLYPHS[i % GLYPHS.length];
    i += 3;
  }
  // Pad to the exact byte target with ASCII.
  const bytes = encoder.encode(text);
  return encoder.encode(text + 'x'.repeat(target - bytes.byteLength));
}

const opened: NatsClient[] = [];
afterAll(async () => {
  for (const client of opened) await client.close();
});

const waitFor = async (done: () => boolean, polls = 800): Promise<void> => {
  // real-clock: a real nats-server answers on its own time, not this process's
  for (let poll = 0; poll < polls && !done(); poll += 1) await Bun.sleep(25);
};

describe.skipIf(url === undefined)('the nats client framing, under Bun', () => {
  test('5,000 multi-byte messages in bursts arrive byte-identical, with no drop', async () => {
    const faults: unknown[] = [];
    const dial = async (): Promise<NatsClient> => {
      const client = await openNatsClient({
        url: url ?? '',
        onError: (error) => faults.push(error),
        onDisconnect: (error) => faults.push(error),
        onClosed: () => faults.push('closed'),
      });
      opened.push(client);
      return client;
    };
    const subscriber = await dial();
    const publisher = await dial();
    const subject = `x.framing.${crypto.randomUUID()}`;
    const received: Uint8Array[] = [];
    subscriber.subscribe(subject, (message) => {
      // Kept as delivered: a chunk the transport later reuses would show up here as a changed body.
      received.push(message.payload);
    });
    await subscriber.flush();

    const bodies = Array.from({ length: MESSAGES }, (_, n) => body(n));
    for (let start = 0; start < MESSAGES; start += BURST) {
      for (let n = start; n < start + BURST; n += 1)
        publisher.publish(subject, bodies[n] ?? body(n));
      await publisher.flush();
    }
    await waitFor(() => received.length >= MESSAGES);

    expect(faults).toEqual([]);
    expect(subscriber.connected).toBe(true);
    expect(received.length).toBe(MESSAGES);
    let mismatched = 0;
    for (let n = 0; n < MESSAGES; n += 1) {
      if (!Bun.deepEquals(received[n], bodies[n])) mismatched += 1;
    }
    expect(mismatched).toBe(0);
  }, 60_000);

  test('bytes the parser cannot frame reconnect the client at once, not at the next ping', async () => {
    const target = parseNatsUrl(url ?? '');
    const relay = await relayTo(target.host, target.port);
    try {
      const events: string[] = [];
      const faults: unknown[] = [];
      const client = await openNatsClient({
        url: throughRelay(url ?? '', relay.port),
        onError: (error) => faults.push(error),
        onDisconnect: () => events.push('dropped'),
        onReconnect: () => events.push('back'),
        // Zero: the library redials once `lastConnect + wait <= Date.now()`, and the preload
        // freezes `Date.now()` — any positive wait is never reached.
        reconnectDelay: () => 0,
      });
      opened.push(client);
      const subject = `x.framing.${crypto.randomUUID()}`;
      const seen: string[] = [];
      client.subscribe(subject, (message) => seen.push(new TextDecoder().decode(message.payload)));
      await client.flush();

      // Not a verb the protocol knows: `parse error [0]`, the production line.
      relay.inject(new TextEncoder().encode('XMSG garbage 1 4\r\nnope\r\n'));
      const started = performance.now();
      // Polls of 25 ms: well under one ping interval, which is what the pre-repair client waited.
      await waitFor(() => events.includes('back'), PING_INTERVAL_MS / 2 / 25);
      const tookMs = performance.now() - started;

      expect(events).toEqual(['dropped', 'back']);
      expect(tookMs).toBeLessThan(PING_INTERVAL_MS / 2);
      // The loss is said once, coded, and carries no payload byte.
      expect(faults.map((fault) => String(fault))).toEqual([
        expect.stringContaining('lost the protocol framing'),
      ]);
      expect(String(faults[0])).not.toContain('garbage');
      // And the connection works again: the subscription came back with it.
      await client.flush();
      const other = await openNatsClient({ url: url ?? '' });
      opened.push(other);
      other.publish(subject, new TextEncoder().encode('after'));
      await other.flush();
      await waitFor(() => seen.includes('after'));
      expect(seen).toEqual(['after']);
    } finally {
      relay.stop();
    }
  }, 30_000);
});

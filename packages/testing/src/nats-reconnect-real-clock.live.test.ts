// A NATS reconnect on the PRODUCTION backoff, against a real nats-server through a real TCP fault
// proxy (#1780). The library redials once `lastConnect + wait <= Date.now()`, so under the
// preload's frozen `Date` any positive wait never elapses: `nats-transport.live.test.ts` could only
// prove a reconnect with `backoff: { base: 0, max: 0 }`, and `defaultBackoff` went unexercised.
// `realClock()` is the scope that lets the library's own timing run. Here, not in
// `@ultimat3/realtime`: a tier-3 test cannot import this package, so the zero-backoff cases stay
// there and this file adds the production-backoff ones.
//
//   TEST_NATS_URL=nats://127.0.0.1:14222 bun test ./packages/testing/src/nats-reconnect-real-clock.live.test.ts

import { expect } from 'bun:test';
import { NatsTransport } from '@ultimat3/realtime/server';
import { faultProxy, faultTarget, throughFaultProxy } from './fault-proxy';
import { realClock } from './real-clock';
import { liveTest } from './test-types';

const BUCKET = 'xliveclock';
const APP = 'live-clock';
const OPTIONS = { needs: ['nats'], timeoutMs: 30_000 } as const;

/** Counted in polls: `Bun.sleep` is the engine's timer, whatever `Date` answers. */
const waitFor = async (done: () => boolean, polls = 400): Promise<void> => {
  // real-clock: a real nats-server and the library's own backoff answer on their own time
  for (let poll = 0; poll < polls && !done(); poll += 1) await Bun.sleep(25);
};

/** Publish until heard: a SUB the reconnect re-sent may land after the first publish. */
const heard = async (
  publisher: NatsTransport,
  subject: string,
  seen: readonly string[],
  payload: string,
): Promise<void> => {
  for (let poll = 0; poll < 400 && !seen.includes(payload); poll += 1) {
    // bus-order: published until heard — a publish that beats the (re-sent) SUB is repeated, never lost
    await publisher.publish(subject, payload);
    // real-clock: the server delivers on its own time, not this process's
    await Bun.sleep(25);
  }
};

const urlOf = (): string => Bun.env['TEST_NATS_URL'] ?? '';

liveTest(
  'the library re-establishes a cut connection on the production backoff, subscriptions intact',
  async () => {
    using _real = realClock();
    const url = urlOf();
    const proxy = await faultProxy({ target: faultTarget(url) });
    // No `backoff`: `defaultBackoff`, full jitter from 500 ms — what a deployed node redials on.
    const bus = new NatsTransport({
      url: throughFaultProxy(url, proxy.port),
      bucket: BUCKET,
      app: APP,
      onError: () => undefined,
    });
    const publisher = new NatsTransport({ url, bucket: BUCKET, app: APP });
    let reconnects = 0;
    bus.onReconnect(() => {
      reconnects += 1;
    });
    const seen: string[] = [];
    const subject = `x.change.clock.${Bun.randomUUIDv7()}`;
    try {
      await bus.subscribe(subject, (payload) => seen.push(payload));
      await heard(publisher, subject, seen, 'before');
      expect(seen).toContain('before');

      await proxy.set({ kind: 'reset' });
      await proxy.set({ kind: 'pass' });
      await waitFor(() => reconnects > 0 && bus.connected);
      expect(reconnects).toBeGreaterThanOrEqual(1);

      await heard(publisher, subject, seen, 'after');
      expect(seen).toContain('after');
    } finally {
      await bus.close();
      await publisher.close();
      proxy.close();
    }
  },
  OPTIONS,
);

// The library's budget spent on the production backoff, then the transport's own re-dial
// (`NatsRedial`, on `setTimeout`) brings the bus back once the server answers again.
liveTest(
  'a connection the library gave up on is re-dialled on the production backoff',
  async () => {
    using _real = realClock();
    const url = urlOf();
    const proxy = await faultProxy({ target: faultTarget(url) });
    const reported: string[] = [];
    const bus = new NatsTransport({
      url: throughFaultProxy(url, proxy.port),
      bucket: BUCKET,
      app: APP,
      maxReconnectAttempts: 1,
      onError: (error) => reported.push(String(error)),
    });
    const publisher = new NatsTransport({ url, bucket: BUCKET, app: APP });
    const seen: string[] = [];
    const subject = `x.change.clock-redial.${Bun.randomUUIDv7()}`;
    const spent = (): boolean =>
      reported.some((line) => line.includes('reconnect budget was spent'));
    try {
      await bus.subscribe(subject, (payload) => seen.push(payload));
      await heard(publisher, subject, seen, 'before');

      await proxy.set({ kind: 'refuse' });
      await waitFor(spent);
      expect(spent()).toBe(true);
      expect(bus.connected).toBe(false);

      await proxy.set({ kind: 'pass' });
      await waitFor(() => bus.connected);
      expect(bus.connected).toBe(true);
      await heard(publisher, subject, seen, 'after');
      expect(seen).toContain('after');
    } finally {
      await bus.close();
      await publisher.close();
      proxy.close();
    }
  },
  OPTIONS,
);

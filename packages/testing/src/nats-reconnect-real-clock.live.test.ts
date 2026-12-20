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
import { isUltimateError } from '@ultimat3/core';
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

/** Marks a readiness probe, which the test's own record never holds. */
const PROBE = '\u0000probe:';

/**
 * Resolves once the server HOLDS `subject`'s subscription — after a reconnect too, whose re-sent
 * SUB a publish could beat: a probe from `publisher` is repeated until the subscriber hears one.
 * Only the probe repeats; the payload the test asserts on is then published ONCE, so a lost one
 * is a red test, never a retried pass. (`subscribed()` is `@ultimat3/realtime`'s fixture, which
 * is off that package's exports.)
 */
const subscribedOn = async (
  publisher: NatsTransport,
  subject: string,
  probes: ReadonlySet<string>,
): Promise<void> => {
  const probe = `${PROBE}${crypto.randomUUID()}`;
  for (let poll = 0; poll < 400 && !probes.has(probe); poll += 1) {
    // A publisher still coming back refuses, coded: an unheard probe, asked again. Anything else
    // is the test's failure, as thrown.
    // bus-order: a readiness probe, repeated until heard — never the payload a test asserts on
    await publisher.publish(subject, probe).catch((error: unknown) => {
      if (!isUltimateError(error) || error.code !== 'X_TRANSPORT_UNAVAILABLE') throw error;
    });
    // real-clock: the server delivers on its own time, not this process's
    await Bun.sleep(25);
  }
  expect(probes.has(probe)).toBe(true);
};

/** The subscriber's handler: probes to `probes`, everything else to `seen`, in arrival order. */
const recorder = (seen: string[], probes: Set<string>) => (payload: string) => {
  if (payload.startsWith(PROBE)) probes.add(payload);
  else seen.push(payload);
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
    const probes = new Set<string>();
    const subject = `x.change.clock.${Bun.randomUUIDv7()}`;
    try {
      await bus.subscribe(subject, recorder(seen, probes));
      await subscribedOn(publisher, subject, probes);
      await publisher.publish(subject, 'before');
      await waitFor(() => seen.length === 1);
      expect(seen).toEqual(['before']);

      await proxy.set({ kind: 'reset' });
      await proxy.set({ kind: 'pass' });
      await waitFor(() => reconnects > 0 && bus.connected);
      expect(reconnects).toBeGreaterThanOrEqual(1);

      await subscribedOn(publisher, subject, probes);
      await publisher.publish(subject, 'after');
      await waitFor(() => seen.length === 2);
      expect(seen).toEqual(['before', 'after']);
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
    const probes = new Set<string>();
    const subject = `x.change.clock-redial.${Bun.randomUUIDv7()}`;
    const spent = (): boolean =>
      reported.some((line) => line.includes('reconnect budget was spent'));
    try {
      await bus.subscribe(subject, recorder(seen, probes));
      await subscribedOn(publisher, subject, probes);
      await publisher.publish(subject, 'before');
      await waitFor(() => seen.length === 1);
      // Heard BEFORE the fault, or `after` alone would prove delivery only once it was over.
      expect(seen).toEqual(['before']);

      await proxy.set({ kind: 'refuse' });
      await waitFor(spent);
      expect(spent()).toBe(true);
      expect(bus.connected).toBe(false);

      await proxy.set({ kind: 'pass' });
      await waitFor(() => bus.connected);
      expect(bus.connected).toBe(true);
      await subscribedOn(publisher, subject, probes);
      await publisher.publish(subject, 'after');
      await waitFor(() => seen.length === 2);
      expect(seen).toEqual(['before', 'after']);
    } finally {
      await bus.close();
      await publisher.close();
      proxy.close();
    }
  },
  OPTIONS,
);

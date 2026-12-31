// A dial that times out and connects LATER, against a real nats-server behind a relay whose
// network goes silent and comes back without resetting anything. nats@2.29.3 forgets a transport
// that is closed before its INFO arrived: the socket completed afterwards and nobody owned it, the
// server ended it as stale two minutes on, and that death re-dialled a healthy connection whose
// socket became the next orphan. Measured in production: 25 connections became 140, with over a
// thousand reconnects an hour and every publish delivered two or three times until a restart.
//
// What is asserted is the seed, not the storm, so nothing waits for a server to give up on a
// socket: once the network is back, one client holds ONE connection.
//
// Skips unless TEST_NATS_URL names a server (`docker/test-services.env`).

import { describe, expect, test } from 'bun:test';
import { subscribed } from './bus-subscribed-fixture';
import { parseNatsUrl } from './nats-client';
import { relayTo, throughRelay } from './nats-relay-fixture';
import { NatsTransport } from './nats-transport';

const url = Bun.env['TEST_NATS_URL'];
/** Zero wait: the library redials once `lastConnect + wait <= Date.now()`, and the preload freezes it. */
const NO_WAIT = { base: 0, max: 0, factor: 1, jitter: 'none' } as const;
const DIAL_MS = 150;

const waitFor = async (done: () => boolean, polls = 400): Promise<void> => {
  // real-clock: a real nats-server answers on its own time, not this process's
  for (let poll = 0; poll < polls && !done(); poll += 1) await Bun.sleep(25);
};

/** Connected, however many dials that takes: a busy machine misses `DIAL_MS` on a healthy network. */
const connected = async (bus: NatsTransport): Promise<void> => {
  let refusal: unknown;
  for (let dial = 0; dial < 60; dial += 1) {
    try {
      return await bus.connect();
    } catch (error) {
      refusal = error;
    }
  }
  throw refusal;
};

const rig = async () => {
  const target = parseNatsUrl(url ?? '');
  const relay = await relayTo(target.host, target.port);
  const options = {
    bucket: 'xlatedial',
    presenceBucket: 'first-use',
    app: `late-${crypto.randomUUID()}`,
    legacySubjects: false,
    backoff: NO_WAIT,
    onError: () => undefined,
  } as const;
  const bus = new NatsTransport({
    ...options,
    url: throughRelay(url ?? '', relay.port),
    dialTimeoutMs: DIAL_MS,
    maxReconnectAttempts: 1_000,
  });
  const peer = new NatsTransport({ ...options, url: url ?? '' });
  await peer.connect();
  const stop = async (): Promise<void> => {
    await bus.close();
    await peer.close();
    relay.stop();
  };
  return { relay, bus, peer, stop };
};

describe.skipIf(url === undefined)('live · nats · a dial that connects after it timed out', () => {
  test('is closed: one client holds one connection, and a publish is delivered once', async () => {
    const { relay, bus, peer, stop } = await rig();
    try {
      await connected(bus);
      const seen: string[] = [];
      const held = await subscribed({
        subscriber: bus,
        publisher: peer,
        subject: 'x.late',
        handler: (payload) => seen.push(payload),
      });
      let reconnects = 0;
      bus.onReconnect(() => {
        reconnects += 1;
      });

      relay.hold();
      relay.cut();
      // Several dials accepted by the silent network, each given up on at its own timeout.
      await waitFor(() => relay.accepted >= 5);
      relay.release();
      await waitFor(() => bus.connected && reconnects > 0);
      // real-clock: the late INFOs are on the wire now; a socket nobody owns is open after them
      await Bun.sleep(DIAL_MS * 3);
      await waitFor(() => relay.open === 1);

      expect(relay.open).toBe(1);
      expect(reconnects).toBe(1);
      await held.subscribed();
      await peer.publish('x.late', 'once');
      await waitFor(() => seen.length > 0);
      // real-clock: a second copy would come over a second socket, on the server's own time
      await Bun.sleep(100);
      expect(seen).toEqual(['once']);
    } finally {
      await stop();
    }
    // An orphan outlived the transport that dialled it.
    expect(relay.open).toBe(0);
  }, 30_000);

  test('a FIRST dial that timed out leaves nothing open either', async () => {
    const { relay, bus, stop } = await rig();
    try {
      relay.hold();
      const refused = await bus.connect().then(
        () => 'connected',
        () => 'refused',
      );
      expect(refused).toBe('refused');
      relay.release();
      // real-clock: long enough for the held INFO to complete the dial nobody waits on
      await Bun.sleep(DIAL_MS * 2);
      await waitFor(() => relay.open === 0);
      expect(relay.open).toBe(0);

      await connected(bus);
      await waitFor(() => relay.open === 1);
      expect(relay.open).toBe(1);
    } finally {
      await stop();
    }
  }, 30_000);
});

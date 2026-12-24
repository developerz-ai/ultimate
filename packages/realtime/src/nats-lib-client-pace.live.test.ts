// The wait before a redial, against a real nats-server: asked for once per attempt, in every outage.
// The reset hangs on the library's `reconnecting` status, which it sends with `debug` off too; were
// it ever sent under `debug` alone, every attempt after the first would wait what the first did.
//
// Skips unless TEST_NATS_URL names a server (`docker/test-services.env`).

import { expect, test } from 'bun:test';
import { parseNatsUrl } from './nats-client';
import { openNatsClient } from './nats-lib-client';
import { relayTo, throughRelay } from './nats-relay-fixture';

const url = Bun.env['TEST_NATS_URL'];

const waitFor = async (done: () => boolean): Promise<void> => {
  // real-clock: a real nats-server answers on its own time, not this process's
  for (let poll = 0; poll < 400 && !done(); poll += 1) await Bun.sleep(25);
};

test.skipIf(url === undefined)('every attempt asks for its own wait', async () => {
  const target = parseNatsUrl(url ?? '');
  const relay = await relayTo(target.host, target.port);
  let asked = 0;
  let recovered = 0;
  const client = await openNatsClient({
    url: throughRelay(url ?? '', relay.port),
    maxReconnectAttempts: -1,
    onDisconnect: () => undefined,
    onReconnect: () => {
      recovered += 1;
    },
    reconnectDelay: () => {
      asked += 1;
      // The preload freezes `Date.now()`, by which the library waits: any other wait never ends.
      return 0;
    },
  });
  try {
    const first = asked;
    for (const outage of [1, 2]) {
      relay.cut();
      await waitFor(() => recovered === outage);
    }
    expect([recovered, asked - first]).toEqual([2, 2]);
    // Nobody listens now: no attempt lands, and each one after the first is asked for as well.
    relay.stop();
    relay.cut();
    await waitFor(() => asked - first >= 5);
    expect(asked - first).toBeGreaterThanOrEqual(5);
  } finally {
    await client.close();
    relay.stop();
  }
});

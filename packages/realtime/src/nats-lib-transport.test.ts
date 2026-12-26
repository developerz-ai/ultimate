// The library's sockets, against a scripted server so no nats is needed and nothing waits on one:
// a server that is slow to say INFO, one that hangs up before it answers, and one that stops
// reading. What is counted is the sockets the SERVER still holds — the only view that cannot be
// told a socket is closed when it is not.

import { afterEach, describe, expect, jest, test } from 'bun:test';
import type { Socket } from 'bun';
import { NodeTransport } from 'nats/lib/src/node_transport';
import type { NatsClient, NatsClientOptions } from './nats-client';
import { openNatsClient } from './nats-lib-client';
import { DISCONNECT_FLUSH_MS, ownLibrarySockets } from './nats-lib-transport';
import { turns } from './replicator-rig-fixture';

const INFO = `INFO ${JSON.stringify({ server_id: 'x', version: '2.11.17', proto: 1, headers: true, max_payload: 8_388_608 })}\r\n`;

type Conn = Socket<undefined>;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** `greet` decides what the server says to connection `n` (from 0); every PING is answered. */
const scripted = (greet: (socket: Conn, n: number) => void) => {
  const live = new Set<Conn>();
  let accepted = 0;
  const server = Bun.listen<undefined>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        live.add(socket);
        greet(socket, accepted++);
      },
      data(socket, bytes) {
        if (new TextDecoder().decode(bytes).includes('PING')) socket.write('PONG\r\n');
      },
      close: (socket) => void live.delete(socket),
    },
  });
  cleanups.push(() => server.stop(true));
  return {
    url: `nats://127.0.0.1:${server.port}`,
    port: server.port,
    live,
    accepted: () => accepted,
  };
};

const dial = async (url: string, options: Partial<NatsClientOptions> = {}): Promise<NatsClient> => {
  const client = await openNatsClient({ url, reconnectDelay: () => 0, ...options });
  cleanups.push(() => client.close());
  return client;
};

const waitFor = async (done: () => boolean, polls = 400): Promise<void> => {
  // real-clock: real sockets on loopback, which no fake clock moves
  for (let poll = 0; poll < polls && !done(); poll += 1) await Bun.sleep(5);
};

describe('a dial given up on', () => {
  test('is closed though the server had not spoken yet, and the client that replaced it stays up', async () => {
    const quiet: Conn[] = [];
    const events: string[] = [];
    const server = scripted((socket, n) => {
      // Connections 1–3 are accepted and left without an INFO: the dial that timed out.
      if (n >= 1 && n <= 3) quiet.push(socket);
      else socket.write(INFO);
    });
    const client = await dial(server.url, {
      connectTimeoutMs: 60,
      maxReconnectAttempts: -1,
      onDisconnect: () => events.push('dropped'),
      onReconnect: () => events.push('back'),
    });
    for (const socket of server.live) socket.end();
    await waitFor(() => events.includes('back'));
    // Late, exactly as a network that comes back delivers it: the forgotten dial completes now.
    for (const socket of quiet) socket.write(INFO);
    await waitFor(() => server.live.size === 1);
    expect(server.live.size).toBe(1);

    // And the server ending whatever it still holds of them is no news to the healthy client.
    for (const socket of quiet) socket.end();
    // A round trip on the surviving connection proves it still serves after the old dials end.
    // A fixed pause only guesses when loopback and the status iterator have caught up.
    await client.flush();
    await turns();
    expect(events).toEqual(['dropped', 'back']);
    expect(server.accepted()).toBe(5);
    expect(client.connected).toBe(true);
  });

  test('a server that hangs up before it answers is one drop and ONE recovery, however often', async () => {
    const events: string[] = [];
    let refusing = false;
    const server = scripted((socket) => {
      socket.write(INFO);
      if (refusing) socket.end();
    });
    await dial(server.url, {
      connectTimeoutMs: 60,
      maxReconnectAttempts: -1,
      onDisconnect: () => events.push('dropped'),
      onReconnect: () => events.push('back'),
    });
    refusing = true;
    for (const socket of server.live) socket.end();
    await waitFor(() => server.accepted() >= 5);
    refusing = false;
    await waitFor(() => events.includes('back'));
    // real-clock: the extra recoveries, when there are any, are reported with the first
    await Bun.sleep(50);
    expect(events).toEqual(['dropped', 'back']);
  });
});

describe('a connection the library let go of', () => {
  test('closes its socket and never reports its end; the one it still uses does', async () => {
    ownLibrarySockets();
    const server = scripted((socket) => socket.write(INFO));
    const connected = async (): Promise<NodeTransport> => {
      const transport = new NodeTransport();
      await transport.connect({ hostname: '127.0.0.1', port: server.port, tlsName: '' }, {});
      return transport;
    };
    const ended: string[] = [];
    const replaced = await connected();
    void replaced.closed().then(() => ended.push('replaced'));
    const current = await connected();
    void current.closed().then(() => ended.push('current'));

    // What the client does to the transport a new dial replaces.
    replaced.discard();
    await waitFor(() => server.live.size === 1);
    expect(server.live.size).toBe(1);
    for (const socket of server.live) socket.end();
    await waitFor(() => ended.length > 0);
    expect(ended).toEqual(['current']);
  });
});

describe('a forced disconnect', () => {
  test('ends within its bound though the send buffer never drains', async () => {
    ownLibrarySockets();
    const server = scripted((socket) => {
      socket.write(INFO);
      // The silent network: the kernel's buffers fill, and no write is ever acknowledged.
      socket.pause();
    });
    const transport = new NodeTransport();
    await transport.connect({ hostname: '127.0.0.1', port: server.port, tlsName: '' }, {});
    transport.send(new Uint8Array(32 * 1024 * 1024));
    let ended = false;
    void transport.closed().then(() => {
      ended = true;
    });
    // The bound is this module's own timer; the socket under it is real, and stays jammed.
    jest.useFakeTimers();
    try {
      transport.disconnect();
      jest.advanceTimersByTime(DISCONNECT_FLUSH_MS - 1);
      await turns();
      expect(ended).toBe(false);
      jest.advanceTimersByTime(1);
      await turns();
      expect(ended).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the wait between two dials', () => {
  test('is asked for once per dial, not once per turn of the library loop', async () => {
    let asked = 0;
    const server = scripted((socket) => socket.write(INFO));
    await dial(server.url, {
      maxReconnectAttempts: -1,
      onDisconnect: () => undefined,
      reconnectDelay: () => {
        asked += 1;
        return 10;
      },
    });
    const first = asked;
    for (const socket of server.live) socket.end();
    // The preload freezes `Date.now()`, so the library's own "has the wait passed" never comes
    // true: it takes a turn every 10 ms, and each one used to be charged as another attempt.
    // real-clock: the library's loop runs on a real timer
    await Bun.sleep(200);
    expect(asked - first).toBe(1);
  });
});

test('a server error is reported in the words the server used, not the library class of it', async () => {
  const errors: string[] = [];
  const server = scripted((socket) => socket.write(INFO));
  await dial(server.url, { onError: (error) => errors.push(String(error)) });
  for (const socket of server.live) socket.write("-ERR 'Stale Connection'\r\n");
  await waitFor(() => errors.length > 0);
  expect(errors[0]).toContain('Stale Connection');
});

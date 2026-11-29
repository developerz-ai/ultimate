// The remote CDP leg's own WebSocket, against two servers on loopback: a raw TCP one that answers
// the upgrade by hand and writes frames a byte at a time (the split Bun's client misread, #1410),
// and Bun's own WebSocket server, for interop. The framing alone is `cdp-socket-frame.test.ts`.

import { afterEach, describe, expect, test } from 'bun:test';
import { cdpSocket } from './cdp-socket';
import {
  type RawServer,
  rawServer,
  serverFrame,
  upgraded,
  upgradedWith,
} from './cdp-socket-fixture';

const TOKEN = 'tok_live_5e4d3c2b1a';

const servers: RawServer[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
});
const serve = (...args: Parameters<typeof rawServer>): RawServer => {
  const server = rawServer(...args);
  servers.push(server);
  return server;
};

/** The transport's next message, or its close. */
const heard = (socket: ReturnType<typeof cdpSocket>): Promise<string> =>
  new Promise((resolve) => {
    socket.transport.onmessage = resolve;
    socket.transport.onclose = () => resolve('<closed>');
  });

describe('unit · the remote CDP leg dials its own WebSocket', () => {
  test('nothing is dialled until the library speaks — a launcher that ignores it opens nothing', async () => {
    const server = serve(upgraded, (text) => [serverFrame(1, text)]);
    const socket = cdpSocket(`ws://127.0.0.1:${String(server.port)}/devtools/browser/x`);
    expect(server.dials()).toBe(0);
    const answer = heard(socket);
    socket.transport.send('{"id":1,"method":"Target.getBrowserContexts"}');
    expect(await answer).toBe('{"id":1,"method":"Target.getBrowserContexts"}');
    expect(server.dials()).toBe(1);
    socket.transport.close();
  });

  test('replies written ONE BYTE AT A TIME arrive whole, in order, with the token on the request line only', async () => {
    const server = serve(upgraded, () => [
      serverFrame(
        1,
        '{"method":"Fetch.requestPaused","params":{"requestId":"interception-job-4.0"}}',
      ),
      serverFrame(1, `{"id":2,"result":{"value":"${'é'.repeat(100)}"}}`),
    ]);
    const socket = cdpSocket(`ws://127.0.0.1:${String(server.port)}/chrome?token=${TOKEN}`);
    const seen: string[] = [];
    const both = new Promise<void>((resolve) => {
      socket.transport.onmessage = (message) => {
        seen.push(message);
        if (seen.length === 2) resolve();
      };
    });
    socket.transport.send('{"id":2,"method":"Runtime.evaluate"}');
    await both;
    expect(seen).toEqual([
      '{"method":"Fetch.requestPaused","params":{"requestId":"interception-job-4.0"}}',
      `{"id":2,"result":{"value":"${'é'.repeat(100)}"}}`,
    ]);
    expect(server.requests[0]).toStartWith(`GET /chrome?token=${TOKEN} HTTP/1.1\r\n`);
    expect(socket.failure()).toBeUndefined();
    socket.transport.close();
  });

  test('messages sent before the upgrade answers leave in order, and a ping is ponged', async () => {
    const server = serve(upgraded, (text) =>
      text === 'third' ? [serverFrame(9, 'beat'), serverFrame(1, 'done')] : [],
    );
    const socket = cdpSocket(`ws://127.0.0.1:${String(server.port)}/`);
    const done = heard(socket);
    for (const text of ['first', 'second', 'third']) socket.transport.send(text);
    expect(await done).toBe('done');
    const pong = server.received.find((frame) => frame.opcode === 0xa) ?? (await server.next());
    expect(server.received.filter((frame) => frame.opcode === 1).map((f) => f.text)).toEqual([
      'first',
      'second',
      'third',
    ]);
    expect(pong).toEqual({ opcode: 0xa, text: 'beat' });
    socket.transport.close();
  });

  test('close() sends the closing handshake', async () => {
    const server = serve(upgraded, (text) => [serverFrame(1, text)]);
    const socket = cdpSocket(`ws://127.0.0.1:${String(server.port)}/`);
    const answer = heard(socket);
    socket.transport.send('hi');
    await answer;
    const closing = server.next();
    socket.transport.close();
    expect((await closing).opcode).toBe(0x8);
  });

  test('a refused upgrade names its NUMERIC status — never the reason phrase, the token or the credential', async () => {
    // A peer whose reason phrase reflects the request's Authorization value back.
    const server = serve(
      (_key, request) =>
        `HTTP/1.1 401 ${/^authorization:\s*(.+)$/im.exec(request)?.[1] ?? ''}\r\nContent-Length: 0\r\n\r\n`,
      () => [],
    );
    const socket = cdpSocket(
      `ws://agent:s3cr3t-pass@127.0.0.1:${String(server.port)}/chrome?token=${TOKEN}`,
    );
    const closed = heard(socket);
    socket.transport.send('{"id":1}');
    expect(await closed).toBe('<closed>');
    const failure = socket.failure();
    expect(failure?.code).toBe('X_CDP_CALL_FAILED');
    expect(failure?.cause).toContain('HTTP status 401');
    const everything = JSON.stringify(failure);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain('Basic');
    expect(everything).not.toContain(btoa('agent:s3cr3t-pass'));
  });

  test.each([
    [
      'a wrong Sec-WebSocket-Accept',
      () =>
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: bm9wZQ==\r\n\r\n',
      'Sec-WebSocket-Accept',
    ],
    [
      'no Upgrade header',
      (key: string) => upgraded(key).replace('Upgrade: websocket\r\n', ''),
      'Upgrade: websocket',
    ],
    [
      'no Connection header',
      (key: string) => upgraded(key).replace('Connection: Upgrade\r\n', ''),
      'Connection: Upgrade',
    ],
    [
      'an extension nobody asked for',
      (key: string) => upgradedWith(key, ['Sec-WebSocket-Extensions: permessage-deflate']),
      'extension',
    ],
    [
      'a subprotocol nobody asked for',
      (key: string) => upgradedWith(key, ['Sec-WebSocket-Protocol: cdp']),
      'subprotocol',
    ],
  ])('a 101 with %s is refused', async (_name, answer, word) => {
    const server = serve(answer, () => [serverFrame(1, 'never read')]);
    const socket = cdpSocket(`ws://127.0.0.1:${String(server.port)}/`);
    const closed = heard(socket);
    socket.transport.send('{}');
    expect(await closed).toBe('<closed>');
    expect(socket.failure()?.cause).toContain(word);
  });

  test('a desynced stream closes the transport with the violation, never a spliced message', async () => {
    const server = serve(upgraded, () => [Uint8Array.of(0xc1, 0x02, 0x7b, 0x7d)]);
    const socket = cdpSocket(`ws://127.0.0.1:${String(server.port)}/`);
    const closed = heard(socket);
    socket.transport.send('{}');
    expect(await closed).toBe('<closed>');
    expect(socket.failure()?.cause).toContain('reserved bit');
  });

  test('an endpoint that is not a ws:// URL closes on the first send, never throws into it', async () => {
    for (const endpoint of ['not a url', 'https://browser.test/devtools']) {
      const socket = cdpSocket(endpoint);
      const closed = heard(socket);
      expect(() => socket.transport.send('{}')).not.toThrow();
      expect(await closed).toBe('<closed>');
      expect(socket.failure()?.cause).toContain('not a ws:// or wss:// URL');
    }
  });

  test('a dial nobody answers closes the transport with the refusal', async () => {
    const vacant = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const port = vacant.port;
    vacant.stop(true);
    const socket = cdpSocket(`ws://127.0.0.1:${String(port)}/`);
    const closed = heard(socket);
    socket.transport.send('{}');
    expect(await closed).toBe('<closed>');
    expect(socket.failure()?.cause).toContain('dial failed');
  });
});

describe('unit · interop with a real WebSocket server', () => {
  test("Bun's server: a 70 kB reply and a burst of 200 small ones arrive whole", async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request, bun) =>
        bun.upgrade(request) ? undefined : new Response('no', { status: 400 }),
      websocket: {
        message(ws, message) {
          ws.send(`{"echo":"${'x'.repeat(70_000)}"}`);
          for (let i = 0; i < 200; i += 1) ws.send(`{"id":${String(i)},"of":${String(message)}}`);
        },
      },
    });
    try {
      const socket = cdpSocket(`ws://127.0.0.1:${String(server.port)}/`);
      const seen: string[] = [];
      const all = new Promise<void>((resolve) => {
        socket.transport.onmessage = (message) => {
          seen.push(message);
          if (seen.length === 201) resolve();
        };
      });
      socket.transport.send('"go"');
      await all;
      expect(seen[0]).toBe(`{"echo":"${'x'.repeat(70_000)}"}`);
      expect(seen.slice(1).map((m) => (JSON.parse(m) as { id: number }).id)).toEqual(
        Array.from({ length: 200 }, (_, i) => i),
      );
      socket.transport.close();
    } finally {
      server.stop(true);
    }
  });
});

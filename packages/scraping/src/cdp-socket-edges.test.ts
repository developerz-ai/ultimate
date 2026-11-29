// The remote CDP socket at its edges: TLS with Basic auth from percent-encoded userinfo, a kernel
// that takes a few bytes per write, a peer that never finishes its answer, the caller's headers,
// and userinfo that cannot be decoded. The ordinary round trips are `cdp-socket.test.ts`.

import { afterEach, describe, expect, test } from 'bun:test';
import { selfSignedCert } from '../../core/src/tls-cert-fixture';
import { type CdpSocketDial, cdpSocket } from './cdp-socket';
import { type RawServer, rawServer, serverFrame, upgraded } from './cdp-socket-fixture';

const servers: RawServer[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
});
const serve = (...args: Parameters<typeof rawServer>): RawServer => {
  const server = rawServer(...args);
  servers.push(server);
  return server;
};
const echo = (text: string): readonly Uint8Array[] => [serverFrame(1, text)];

const heard = (socket: ReturnType<typeof cdpSocket>): Promise<string> =>
  new Promise((resolve) => {
    socket.transport.onmessage = resolve;
    socket.transport.onclose = () => resolve('<closed>');
  });

/** `Bun.connect` to loopback, with a kernel that takes at most `accept` bytes per write. */
const loopbackDial =
  (accept = Number.POSITIVE_INFINITY): CdpSocketDial =>
  ({ port, tls, handlers }) => {
    let drain = (): void => undefined;
    return Bun.connect({
      hostname: '127.0.0.1',
      port,
      ...(tls === undefined ? {} : { tls }),
      socket: {
        data: (_s, bytes) => handlers.data(bytes),
        drain: () => handlers.drain(),
        close: () => handlers.close(),
        error: (_s, error) => handlers.error(error),
        connectError: (_s, error) => handlers.error(error),
      },
    }).then((socket) => {
      drain = () => handlers.drain();
      return {
        // A kernel that takes at most `accept` bytes per write, then signals drain.
        write: (bytes: Uint8Array): number => {
          // What the real socket took — 0 before a TLS handshake ends — capped at `accept`.
          const taken = socket.write(bytes.subarray(0, Math.min(bytes.length, accept)));
          if (taken < bytes.length && taken === Math.min(bytes.length, accept)) {
            queueMicrotask(drain);
          }
          return taken;
        },
        end: () => socket.end(),
      };
    });
  };

describe('unit · the remote CDP socket over TLS, through the default dial', () => {
  // `localhost` resolves to the loopback listener, so the PRODUCTION `Bun.connect` path dials it;
  // the only test seam is `ca`, the root the socket trusts besides the system's.
  test('wss:// to a certificate for the host upgrades, with percent-decoded userinfo as Basic', async () => {
    const minted = await selfSignedCert('localhost');
    const server = serve(upgraded, echo, minted, 'localhost');
    const socket = cdpSocket(`wss://ag%40ent:p%3Ass@localhost:${String(server.port)}/cdp`, {
      ca: minted.cert,
    });
    const answer = heard(socket);
    socket.transport.send('{"id":1}');
    expect(await answer).toBe('{"id":1}');
    expect(server.requests[0]).toContain(`Authorization: Basic ${btoa('ag@ent:p:ss')}\r\n`);
    socket.transport.close();
  });

  test('wss:// to a trusted certificate for ANOTHER host never upgrades', async () => {
    const minted = await selfSignedCert('browser.test');
    const server = serve(upgraded, echo, minted, 'localhost');
    const socket = cdpSocket(`wss://localhost:${String(server.port)}/cdp`, { ca: minted.cert });
    const closed = heard(socket);
    socket.transport.send('{}');
    expect(await closed).toBe('<closed>');
    expect(socket.failure()).toBeDefined();
    expect(server.requests).toEqual([]);
  });

  test('wss:// to a certificate nobody trusts never upgrades', async () => {
    const minted = await selfSignedCert('localhost');
    const server = serve(upgraded, echo, minted, 'localhost');
    const socket = cdpSocket(`wss://localhost:${String(server.port)}/cdp`);
    const closed = heard(socket);
    socket.transport.send('{}');
    expect(await closed).toBe('<closed>');
    expect(server.requests).toEqual([]);
  });
});

describe('unit · a short write keeps its suffix for drain', () => {
  test('the upgrade request and every frame arrive whole, in order, three bytes per write', async () => {
    const server = serve(upgraded, (text) => (text === 'third' ? echo('done') : []));
    const socket = cdpSocket(`ws://127.0.0.1:${String(server.port)}/devtools/browser/abc`, {
      dial: loopbackDial(3),
      headers: { 'X-Provider-Key': 'k-123' },
    });
    const done = heard(socket);
    for (const text of ['first', 'second', 'third']) socket.transport.send(text);
    expect(await done).toBe('done');
    expect(server.requests[0]).toStartWith('GET /devtools/browser/abc HTTP/1.1\r\n');
    expect(server.requests[0]).toEndWith('X-Provider-Key: k-123\r\n\r\n');
    expect(server.received.map((frame) => frame.text)).toEqual(['first', 'second', 'third']);
    socket.transport.close();
  });
});

describe('unit · an upgrade that never completes ends', () => {
  test('a peer that accepts the dial and never answers is cut at the deadline', async () => {
    const server = serve(() => undefined, echo);
    const socket = cdpSocket(`ws://127.0.0.1:${String(server.port)}/`, { upgradeTimeoutMs: 50 });
    const closed = heard(socket);
    socket.transport.send('{}');
    expect(await closed).toBe('<closed>');
    expect(socket.failure()?.cause).toContain('did not answer within 50ms');
  });

  test('an answer whose headers never end is cut at the header cap, not buffered on', async () => {
    const endless = `HTTP/1.1 101 Switching Protocols\r\nX-Pad: ${'a'.repeat(20_000)}`;
    const server = serve(() => endless, echo);
    const socket = cdpSocket(`ws://127.0.0.1:${String(server.port)}/`);
    const closed = heard(socket);
    socket.transport.send('{}');
    expect(await closed).toBe('<closed>');
    expect(socket.failure()?.cause).toContain('bytes of headers');
  });
});

describe('unit · what the upgrade request is refused for, before any dial', () => {
  test.each([
    ['a literal % in the password', 'ws://agent:100%pass@127.0.0.1:1/', {}, 'percent-encoding'],
    ['a handshake header', 'ws://127.0.0.1:1/', { 'Sec-WebSocket-Protocol': 'x' }, 'handshake'],
    ['a CR/LF in a value', 'ws://127.0.0.1:1/', { 'X-Key': 'a\r\nHost: evil' }, 'control'],
  ])(
    '%s closes on the first send, dials nothing, quotes nothing',
    async (_name, url, headers, word) => {
      let dials = 0;
      const socket = cdpSocket(url, {
        headers,
        dial: () => {
          dials += 1;
          return Promise.reject(new Error('dialled'));
        },
      });
      const closed = heard(socket);
      expect(() => socket.transport.send('{}')).not.toThrow();
      expect(await closed).toBe('<closed>');
      expect(dials).toBe(0);
      expect(socket.failure()?.cause).toContain(word);
      const everything = JSON.stringify(socket.failure());
      expect(everything).not.toContain('100%pass');
      expect(everything).not.toContain('evil');
    },
  );
});

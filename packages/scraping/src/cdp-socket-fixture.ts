// TEST-ONLY. A WebSocket server for `cdp-socket.ts`'s tests, on loopback and written by hand: it
// buffers the upgrade request through its blank line however TCP splits it, answers with a head the
// test chooses (or never answers), and writes each reply one byte per `write`.

const ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** The response head that completes an upgrade for `key` — an `answer` for `rawServer`. */
export const upgraded = (key: string): string => upgradedWith(key, []);

export interface ClientFrame {
  readonly opcode: number;
  readonly text: string;
}

/** An unmasked server frame, 7- or 16-bit length. */
export const serverFrame = (opcode: number, text: string): Uint8Array => {
  const payload = new TextEncoder().encode(text);
  const head = payload.length < 126 ? 2 : 4;
  const frame = new Uint8Array(head + payload.length);
  frame[0] = 0x80 | opcode;
  if (head === 2) frame[1] = payload.length;
  else {
    frame[1] = 126;
    new DataView(frame.buffer).setUint16(2, payload.length);
  }
  frame.set(payload, head);
  return frame;
};

/** The response head that completes an upgrade for `key`, with any `extra` header lines. */
export const upgradedWith = (key: string, extra: readonly string[]): string =>
  [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${new Bun.CryptoHasher('sha1').update(key + ACCEPT_GUID).digest('base64')}`,
    ...extra,
    '',
    '',
  ].join('\r\n');

const join = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

/** Client frames out of a byte stream — the server half of RFC 6455 §5.3, unmasking. */
const clientFrames = () => {
  let held: Uint8Array = new Uint8Array(0);
  return (bytes: Uint8Array): ClientFrame[] => {
    held = join(held, bytes);
    const out: ClientFrame[] = [];
    while (held.length >= 6) {
      let size = (held[1] ?? 0) & 0x7f;
      let off = 2;
      if (size === 126) {
        size = new DataView(held.buffer, held.byteOffset).getUint16(2);
        off = 4;
      }
      if (held.length < off + 4 + size) break;
      const mask = held.subarray(off, off + 4);
      const body = held.subarray(off + 4, off + 4 + size).map((b, i) => b ^ (mask[i % 4] ?? 0));
      out.push({ opcode: (held[0] ?? 0) & 0x0f, text: new TextDecoder().decode(body) });
      held = held.subarray(off + 4 + size);
    }
    return out;
  };
};

export interface RawServer {
  readonly port: number;
  readonly dials: () => number;
  /** Each upgrade request, whole — the head through its blank line. */
  readonly requests: string[];
  readonly received: ClientFrame[];
  readonly next: () => Promise<ClientFrame>;
  stop(): void;
}

interface Conn {
  head: Uint8Array;
  upgraded: boolean;
  read: ReturnType<typeof clientFrames>;
}

/**
 * `answer(key, request)` is the response head, or `undefined` to never answer. For every text frame
 * received, `reply` decides the frames written back — one byte per `write`.
 */
export function rawServer(
  answer: (key: string, request: string) => string | undefined,
  reply: (text: string) => readonly Uint8Array[],
  tls?: { readonly key: string; readonly cert: string },
  hostname = '127.0.0.1',
): RawServer {
  let dials = 0;
  const requests: string[] = [];
  const received: ClientFrame[] = [];
  let waiting: ((frame: ClientFrame) => void) | undefined;
  const frames = (socket: { write(bytes: Uint8Array): number }, conn: Conn, bytes: Uint8Array) => {
    for (const frame of conn.read(bytes)) {
      received.push(frame);
      waiting?.(frame);
      if (frame.opcode !== 1) continue;
      for (const chunk of reply(frame.text)) {
        for (const byte of chunk) socket.write(Uint8Array.of(byte));
      }
    }
  };
  const server = Bun.listen<Conn>({
    hostname,
    port: 0,
    ...(tls === undefined ? {} : { tls }),
    socket: {
      open(socket) {
        dials += 1;
        socket.data = { head: new Uint8Array(0), upgraded: false, read: clientFrames() };
      },
      data(socket, bytes) {
        const conn = socket.data;
        if (conn.upgraded) {
          frames(socket, conn, bytes);
          return;
        }
        conn.head = join(conn.head, bytes);
        const text = new TextDecoder().decode(conn.head);
        const end = text.indexOf('\r\n\r\n');
        if (end < 0) return;
        const request = text.slice(0, end + 4);
        requests.push(request);
        const key = /^sec-websocket-key:\s*(\S+)/im.exec(request)?.[1] ?? '';
        const head = answer(key, request);
        if (head === undefined) return;
        conn.upgraded = true;
        socket.write(head);
        const rest = conn.head.subarray(new TextEncoder().encode(request).length);
        if (rest.length > 0) frames(socket, conn, rest);
      },
    },
  });
  return {
    port: server.port,
    dials: () => dials,
    requests,
    received,
    next: () =>
      new Promise((resolve) => {
        waiting = resolve;
      }),
    stop: () => server.stop(true),
  };
}

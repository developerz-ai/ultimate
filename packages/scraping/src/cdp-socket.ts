// One responsibility: the WebSocket a remote browser is driven over, dialled on `Bun.connect` and
// framed by `cdp-socket-frame.ts` — handed to the launcher as puppeteer's `ConnectionTransport`
// (`connect({ transport })`), so no CDP byte crosses Bun's own WebSocket client.
//
// Why: under load, Bun 1.4.4's client misread a stream that was intact on the wire (#1410) and
// dropped the connection to a browser still running — every later call failed "Target closed".

import { renderThrowable } from '@ultimat3/core';
import { CdpCallFailedError } from './cdp-errors';
import { encodeClientFrame, wsReader } from './cdp-socket-frame';

/** puppeteer's `ConnectionTransport`, declared structurally — no library type reaches this file. */
export interface CdpSocketTransport {
  send(message: string): void;
  close(): void;
  onmessage?: ((message: string) => void) | undefined;
  onclose?: (() => void) | undefined;
}

export interface CdpSocket {
  readonly transport: CdpSocketTransport;
  /**
   * Why the socket could not open or had to close, if it did. The library only hears that the
   * connection closed; the 401 or the refused dial is here, for `X_SCRAPE_CDP_ATTACH_FAILED`.
   */
  readonly failure: () => CdpCallFailedError | undefined;
}

/** puppeteer's own `ws` cap (`DEFAULT_MAX_PAYLOAD_BYTES`): a full-page screenshot fits. */
export const CDP_SOCKET_MAX_MESSAGE_BYTES = 256 * 1024 * 1024;

const ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TEXT = 0x1;
const CLOSE = 0x8;
const PONG = 0xa;

type Socket = Awaited<ReturnType<typeof Bun.connect>>;

const randomBytes = (count: number): Uint8Array => crypto.getRandomValues(new Uint8Array(count));

const base64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));

/** The upgrade request. Path and query only on the request line: a provider's token lives there. */
const upgradeRequest = (url: URL, key: string): string => {
  const lines = [
    `GET ${url.pathname}${url.search} HTTP/1.1`,
    `Host: ${url.host}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
  ];
  // Userinfo is Basic auth, as `ws` — the client puppeteer would otherwise use — sends it.
  if (url.username !== '' || url.password !== '') {
    const pair = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    lines.push(`Authorization: Basic ${base64(new TextEncoder().encode(pair))}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
};

/** The handshake's verdict on a complete response head: `undefined` when it upgraded. */
const refusedUpgrade = (head: string, key: string): string | undefined => {
  const [status = ''] = head.split('\r\n');
  if (!/^HTTP\/1\.1 101\b/.test(status)) return `the WebSocket upgrade was answered "${status}"`;
  const expected = new Bun.CryptoHasher('sha1').update(key + ACCEPT_GUID).digest('base64');
  const accept = /^sec-websocket-accept:\s*(\S+)\s*$/im.exec(head)?.[1];
  return accept === expected
    ? undefined
    : 'the WebSocket upgrade carried a wrong Sec-WebSocket-Accept';
};

/** Where the response head ends (the `\r\n\r\n`), or -1 while it has not arrived. */
const headEnd = (bytes: Uint8Array): number => {
  for (let i = 0; i + 3 < bytes.length; i += 1) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return i;
    }
  }
  return -1;
};

/**
 * A transport that dials on its FIRST send — the moment the library starts speaking. A launcher
 * that never uses the transport (a fake, a provider SDK) therefore never opens a socket.
 */
export function cdpSocket(
  endpoint: string,
  maxMessageBytes = CDP_SOCKET_MAX_MESSAGE_BYTES,
): CdpSocket {
  const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined;
  const key = base64(randomBytes(16));
  const reader = wsReader(maxMessageBytes);
  const encoder = new TextEncoder();
  // Frames written before the upgrade answered, then bytes the kernel did not take yet.
  const queued: Uint8Array[] = [];
  const unsent: Uint8Array[] = [];
  let socket: Socket | undefined;
  let state: 'idle' | 'dialing' | 'upgrading' | 'open' | 'closed' = 'idle';
  let head = new Uint8Array(0);
  let failure: CdpCallFailedError | undefined;

  const flush = (): void => {
    while (socket !== undefined && unsent.length > 0) {
      const bytes = unsent[0] as Uint8Array;
      const wrote = socket.write(bytes);
      if (wrote >= bytes.length) unsent.shift();
      else {
        unsent[0] = bytes.subarray(Math.max(0, wrote));
        return; // the rest goes on `drain`
      }
    }
  };
  const write = (opcode: number, payload: Uint8Array): void => {
    const frame = encodeClientFrame(opcode, payload, randomBytes(4));
    if (state === 'open') {
      unsent.push(frame);
      flush();
    } else queued.push(frame);
  };
  const end = (detail?: string): void => {
    if (state === 'closed') return;
    if (detail !== undefined) failure ??= new CdpCallFailedError({ method: 'WebSocket', detail });
    state = 'closed';
    socket?.end();
    transport.onclose?.();
  };
  const received = (bytes: Uint8Array): void => {
    const read = reader.push(bytes);
    for (const event of read.events) {
      if (event.kind === 'message') transport.onmessage?.(event.text);
      else if (event.kind === 'ping') write(PONG, event.payload);
      else {
        write(CLOSE, new Uint8Array(0));
        end();
      }
      if (state === 'closed') return;
    }
    if (read.violation !== undefined) end(`the browser's WebSocket stream ${read.violation}`);
  };
  const upgrade = (bytes: Uint8Array): void => {
    const joined = new Uint8Array(head.length + bytes.length);
    joined.set(head);
    joined.set(bytes, head.length);
    head = joined;
    const at = headEnd(head);
    if (at < 0) return;
    const refused = refusedUpgrade(new TextDecoder().decode(head.subarray(0, at)), key);
    if (refused !== undefined) {
      end(refused);
      return;
    }
    // Bytes after the head are already the first frames.
    const rest = head.subarray(at + 4);
    head = new Uint8Array(0);
    state = 'open';
    unsent.push(...queued.splice(0));
    flush();
    if (rest.length > 0) received(rest);
  };
  const dial = (url: URL): void => {
    state = 'dialing';
    const tls = url.protocol === 'wss:';
    Bun.connect({
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(url.port === '' ? (tls ? 443 : 80) : url.port),
      ...(tls ? { tls: { serverName: url.hostname } } : {}),
      socket: {
        data: (_socket, bytes) => (state === 'open' ? received(bytes) : upgrade(bytes)),
        drain: () => flush(),
        close: () => end('the browser closed the WebSocket'),
        error: (_socket, error) => end(`the WebSocket failed: ${renderThrowable(error)}`),
        connectError: (_socket, error) => end(`the dial failed: ${renderThrowable(error)}`),
      },
    }).then(
      (opened) => {
        socket = opened;
        if (state === 'closed') {
          opened.end();
          return;
        }
        state = 'upgrading';
        opened.write(upgradeRequest(url, key));
      },
      (error: unknown) => end(`the dial failed: ${renderThrowable(error)}`),
    );
  };

  const transport: CdpSocketTransport = {
    send(message) {
      if (state === 'closed') return;
      if (state === 'idle') {
        // Never a throw out of `send`: the library calls it inside its own constructor.
        if (url === undefined || (url.protocol !== 'ws:' && url.protocol !== 'wss:')) {
          end('the endpoint is not a ws:// or wss:// URL');
          return;
        }
        dial(url);
      }
      write(TEXT, encoder.encode(message));
    },
    close() {
      if (state === 'open') write(CLOSE, new Uint8Array(0));
      end();
    },
  };
  return { transport, failure: () => failure };
}

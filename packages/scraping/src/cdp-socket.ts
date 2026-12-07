// One responsibility: the WebSocket a remote browser is driven over, dialled on `Bun.connect` and
// framed by `cdp-socket-frame.ts` — handed to the launcher as puppeteer's `ConnectionTransport`
// (`connect({ transport })`), so no CDP byte crosses Bun's own WebSocket client.
//
// Why: under load, Bun 1.4.4's client misread a stream that was intact on the wire (#1410) and
// dropped the connection to a browser still running — every later call failed "Target closed".

import { finiteCount, renderThrowable } from '@ultimat3/core';
import { CdpCallFailedError } from './cdp-errors';
import { encodeClientFrame, wsReader } from './cdp-socket-frame';
import {
  headEnd,
  refusedUpgrade,
  UPGRADE_HEAD_MAX_BYTES,
  upgradeRequest,
} from './cdp-socket-handshake';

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

/** How long the dial and the upgrade may take together when the caller names no deadline. */
export const CDP_SOCKET_UPGRADE_TIMEOUT_MS = 30_000;

/** What the socket needs of `Bun.connect`'s answer — and of a test's stand-in for it. */
export interface CdpSocketConnection {
  /** Bytes the kernel took, which may be fewer than offered; the rest go on `drain`. */
  write(bytes: Uint8Array): number;
  end(): void;
}

/** The dial: `Bun.connect` by default, injected by a test to trust a CA or to shorten writes. */
export type CdpSocketDial = (options: {
  readonly hostname: string;
  readonly port: number;
  readonly tls: { readonly serverName: string; readonly ca?: string | undefined } | undefined;
  readonly handlers: {
    readonly data: (bytes: Uint8Array) => void;
    readonly drain: () => void;
    readonly close: () => void;
    readonly error: (error: unknown) => void;
  };
}) => Promise<CdpSocketConnection>;

export interface CdpSocketOptions {
  /** `connect({ headers })`, sent on the upgrade; the handshake's own headers are refused. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** The dial and the upgrade, together; the run's page timeout when the driver dials. */
  readonly upgradeTimeoutMs?: number | undefined;
  readonly maxMessageBytes?: number | undefined;
  readonly dial?: CdpSocketDial | undefined;
  /**
   * A PEM root trusted for `wss://` besides the system's — a self-hosted browser behind a private
   * CA. The host name is verified against the certificate either way.
   */
  readonly ca?: string | undefined;
}

const TEXT = 0x1;
const CLOSE = 0x8;
const PONG = 0xa;

const randomBytes = (count: number): Uint8Array => crypto.getRandomValues(new Uint8Array(count));

const bunDial: CdpSocketDial = ({ hostname, port, tls, handlers }) =>
  Bun.connect({
    hostname,
    port,
    ...(tls === undefined ? {} : { tls }),
    socket: {
      data: (_socket, bytes) => handlers.data(bytes),
      drain: () => handlers.drain(),
      close: () => handlers.close(),
      error: (_socket, error) => handlers.error(error),
      connectError: (_socket, error) => handlers.error(error),
    },
  });

/**
 * A transport that dials on its FIRST send — the moment the library starts speaking. A launcher
 * that never uses the transport (a fake, a provider SDK) therefore never opens a socket.
 */
export function cdpSocket(endpoint: string, options: CdpSocketOptions = {}): CdpSocket {
  const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined;
  const key = btoa(String.fromCharCode(...randomBytes(16)));
  const reader = wsReader(
    finiteCount(
      'cdpSocket',
      'maxMessageBytes',
      options.maxMessageBytes ?? CDP_SOCKET_MAX_MESSAGE_BYTES,
      1,
    ),
  );
  const upgradeTimeoutMs = finiteCount(
    'cdpSocket',
    'upgradeTimeoutMs',
    options.upgradeTimeoutMs ?? CDP_SOCKET_UPGRADE_TIMEOUT_MS,
    1,
  );
  const dialer = options.dial ?? bunDial;
  const encoder = new TextEncoder();
  // Frames written before the upgrade answered, then bytes the kernel did not take yet.
  const queued: Uint8Array[] = [];
  const unsent: Uint8Array[] = [];
  let socket: CdpSocketConnection | undefined;
  let phase: 'idle' | 'dialing' | 'upgrading' | 'open' | 'closed' = 'idle';
  let head = new Uint8Array(0);
  let failure: CdpCallFailedError | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;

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
    if (phase === 'open') {
      unsent.push(frame);
      flush();
    } else queued.push(frame);
  };
  const end = (detail?: string): void => {
    if (phase === 'closed') return;
    if (detail !== undefined) failure ??= new CdpCallFailedError({ method: 'WebSocket', detail });
    clearTimeout(deadline);
    phase = 'closed';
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
      if (phase === 'closed') return;
    }
    if (read.violation !== undefined) end(`the browser's WebSocket stream ${read.violation}`);
  };
  const upgrade = (bytes: Uint8Array): void => {
    const joined = new Uint8Array(head.length + bytes.length);
    joined.set(head);
    joined.set(bytes, head.length);
    head = joined;
    const at = headEnd(head);
    if (at < 0) {
      if (head.length > UPGRADE_HEAD_MAX_BYTES) {
        end(
          `the WebSocket upgrade answer passed ${String(UPGRADE_HEAD_MAX_BYTES)} bytes of headers`,
        );
      }
      return;
    }
    const refused = refusedUpgrade(new TextDecoder().decode(head.subarray(0, at)), key);
    if (refused !== undefined) {
      end(refused);
      return;
    }
    // Bytes after the head are already the first frames.
    const rest = head.subarray(at + 4);
    head = new Uint8Array(0);
    clearTimeout(deadline);
    phase = 'open';
    unsent.push(...queued.splice(0));
    flush();
    if (rest.length > 0) received(rest);
  };
  const dial = (url: URL, request: string): void => {
    phase = 'dialing';
    // The OS's time, not the run's: a peer that accepts the dial and never answers the upgrade
    // would otherwise hold the library's first call until its own protocol timeout.
    deadline = setTimeout(
      () => end(`the WebSocket upgrade did not answer within ${String(upgradeTimeoutMs)}ms`),
      upgradeTimeoutMs,
    );
    const tls = url.protocol === 'wss:';
    dialer({
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(url.port === '' ? (tls ? 443 : 80) : url.port),
      tls: tls
        ? { serverName: url.hostname, ...(options.ca === undefined ? {} : { ca: options.ca }) }
        : undefined,
      handlers: {
        data: (bytes) => (phase === 'open' ? received(bytes) : upgrade(bytes)),
        drain: () => flush(),
        close: () => end('the browser closed the WebSocket'),
        error: (error) =>
          end(
            `${phase === 'dialing' ? 'the dial failed' : 'the WebSocket failed'}: ${renderThrowable(error)}`,
          ),
      },
    }).then(
      (opened) => {
        socket = opened;
        if (phase === 'closed') {
          opened.end();
          return;
        }
        phase = 'upgrading';
        // Through the queue like any frame: a short write keeps the rest for `drain`.
        unsent.push(encoder.encode(request));
        flush();
      },
      (error: unknown) => end(`the dial failed: ${renderThrowable(error)}`),
    );
  };

  const transport: CdpSocketTransport = {
    send(message) {
      if (phase === 'closed') return;
      if (phase === 'idle') {
        // Never a throw out of `send`: the library calls it inside its own constructor. Every
        // refusal is decided here, BEFORE a socket exists, and none quotes the URL.
        if (url === undefined || (url.protocol !== 'ws:' && url.protocol !== 'wss:')) {
          end('the endpoint is not a ws:// or wss:// URL');
          return;
        }
        const built = upgradeRequest(url, key, options.headers ?? {});
        if ('refused' in built) {
          end(built.refused);
          return;
        }
        dial(url, built.request);
      }
      write(TEXT, encoder.encode(message));
    },
    close() {
      if (phase === 'open') write(CLOSE, new Uint8Array(0));
      end();
    },
  };
  return { transport, failure: () => failure };
}

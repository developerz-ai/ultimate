// Single responsibility: the one production `SmtpStream`, over `Bun.connect`. Bun pushes bytes at
// handlers while the conversation pulls replies, so a queue sits between them; `startTls` swaps in
// the upgraded socket for STARTTLS. Nothing here knows an SMTP verb — that is `smtp-client.ts`.

import { renderFixShellArg } from '@ultimat3/core';
import { type MailError, sendFailed } from './errors';
import type { SmtpStream, SmtpTarget } from './smtp-client';

/** Structural view of Bun's socket — declared here so the contract does not depend on bun-types. */
export interface SocketLike {
  write(data: Uint8Array): number;
  end(): void;
  upgradeTLS(options: {
    readonly tls: { readonly serverName: string; readonly ca?: string };
    readonly socket: SocketHandlers;
  }): readonly SocketLike[];
}

export interface SocketHandlers {
  data(socket: SocketLike, data: Uint8Array): void;
  close(): void;
  end(): void;
  drain(): void;
  error(socket: SocketLike, error: Error): void;
}

export interface BunConnect {
  connect(options: {
    readonly hostname: string;
    readonly port: number;
    readonly tls: boolean | { readonly serverName: string; readonly ca: string };
    readonly socket: SocketHandlers;
  }): Promise<SocketLike>;
}

interface Waiter {
  readonly resolve: (chunk: string | undefined) => void;
  readonly reject: (error: Error) => void;
}

/** Chunks the socket pushed, handed out one `read()` at a time — EOF and socket errors included. */
class ChunkQueue {
  private readonly chunks: string[] = [];
  private waiting: Waiter | undefined;
  private ended = false;
  private failure: Error | undefined;

  push(chunk: string): void {
    const waiter = this.take();
    if (waiter === undefined) {
      this.chunks.push(chunk);
      return;
    }
    waiter.resolve(chunk);
  }

  /** EOF. A reader parked on `read()` is released rather than left hanging forever. */
  end(): void {
    this.ended = true;
    this.take()?.resolve(undefined);
  }

  /** A socket-level failure (TLS, reset) reaches the caller instead of looking like a clean EOF. */
  fail(error: Error): void {
    this.failure = error;
    this.ended = true;
    this.take()?.reject(error);
  }

  /** Chunks received and not yet read — what `buffered()` reports after a STARTTLS 220. */
  get size(): number {
    return this.chunks.length;
  }

  read(): Promise<string | undefined> {
    const next = this.chunks.shift();
    if (next !== undefined) return Promise.resolve(next);
    if (this.failure !== undefined) return Promise.reject(this.failure);
    if (this.ended) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
    });
  }

  private take(): Waiter | undefined {
    const waiter = this.waiting;
    this.waiting = undefined;
    return waiter;
  }
}

/** A write parked for backpressure: released by `drain`, failed by whatever ends the socket. */
interface DrainWaiter {
  readonly resolve: () => void;
  readonly reject: (error: MailError) => void;
}

/**
 * Which TLS negotiation is in flight, and therefore how a failure now has to be reported: `tls` is
 * the implicit handshake an `smtps://` connection opens with, `starttls` the in-band upgrade. Both
 * windows close on the first byte back — encrypted bytes only flow once the handshake completed,
 * so that first chunk is the proof it did. `undefined` is a channel with no handshake pending.
 */
type Handshake = 'tls' | 'starttls' | undefined;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bunSmtpStream(target: SmtpTarget): Promise<SmtpStream> {
  return smtpStreamOver(Bun as unknown as BunConnect, target);
}

/**
 * `bunSmtpStream` with the runtime handed in. A `write` that returns `-1`, an `error` during the
 * TLS handoff and a `drain` that never comes are all unreachable over a real socket, and each one
 * used to cost a full deadline or a wrong stage — so they are driven by hand in the tests.
 */
export function smtpStreamOver(runtime: BunConnect, target: SmtpTarget): Promise<SmtpStream> {
  const queue = new ChunkQueue();
  let draining: DrainWaiter | undefined;
  // `smtps://` hands the socket to TLS before a single SMTP byte is exchanged, so the window is
  // already open when the connection is made; a plaintext one opens it at `startTls()` or never.
  let handshake: Handshake = target.tls ? 'tls' : undefined;
  // Screened once: both handshake fixes splice it, and a fix is pasted into a shell.
  const endpoint = renderFixShellArg(`${target.host}:${String(target.port)}`, '<SMTP host>:<port>');

  /**
   * A failed handshake is a refused certificate or a protocol mismatch, and the same attempt fails
   * identically forever — reporting it as retryable requeues a job against a wall. The two windows
   * differ only in the command that reproduces them, so they are two stages, not one.
   */
  const handshakeFailure = (kind: 'tls' | 'starttls', detail: string): MailError =>
    sendFailed({
      driver: 'smtp',
      stage: kind,
      detail: `the TLS handshake with ${target.host} failed: ${detail}`,
      retryable: false,
      fix:
        kind === 'starttls'
          ? `openssl s_client -starttls smtp -connect ${endpoint}   # the certificate and protocol the host offers`
          : `openssl s_client -connect ${endpoint}   # the certificate and protocol the host offers`,
    });

  /** Outside a handshake, a dead socket really is transient — a reset, a rate limit, a restart. */
  const socketFailure = (detail: string): MailError =>
    handshake === undefined
      ? sendFailed({
          driver: 'smtp',
          stage: 'data',
          detail,
          retryable: true,
          fix: `x jobs list --json   # the job retries by itself; if it keeps failing, read the SMTP server log on ${target.host}`,
        })
      : handshakeFailure(handshake, detail);

  const failDrain = (error: MailError): void => {
    const waiter = draining;
    draining = undefined;
    waiter?.reject(error);
  };

  /** What an ended socket means, in one place: `close` and `end` differ only in their wording. */
  const died = (detail: string): void => {
    // A write parked for `drain` can never get one from a socket that is gone; failing it here is
    // the difference between an immediate error and burning the whole deadline first.
    if (draining !== undefined) failDrain(socketFailure(detail));
    // EOF inside a handshake window is a refused handshake, not the clean end of a conversation.
    if (handshake !== undefined) queue.fail(socketFailure(detail));
    else queue.end();
  };

  /**
   * Bun keeps calling the ORIGINAL socket's handlers after `upgradeTLS` — with TLS ciphertext and
   * the raw socket's own `close`/`end`/`error` (oven-sh/bun#26297). Flipped once the upgrade has
   * actually handed back a TLS socket, the connect-time handlers go deaf here: those bytes would
   * enter the queue as garbage — reply-shaped ones become phantom replies — and those lifecycle
   * events would kill a conversation the TLS side is still carrying. Same shape as
   * `packages/realtime/src/pg-socket.ts`, which fixed the identical bug.
   */
  let upgraded = false;

  /** The five socket events; a socket the upgrade retired answers none of them. */
  const makeHandlers = (live: () => boolean): SocketHandlers => ({
    data: (_socket, data) => {
      if (!live()) return;
      handshake = undefined;
      queue.push(decoder.decode(data));
    },
    close: () => {
      if (!live()) return;
      died('the socket closed');
    },
    end: () => {
      if (!live()) return;
      died('the server half-closed the socket');
    },
    drain: () => {
      if (!live()) return;
      const waiter = draining;
      draining = undefined;
      waiter?.resolve();
    },
    error: (_socket, error) => {
      if (!live()) return;
      const failure = socketFailure(error.message);
      failDrain(failure);
      queue.fail(failure);
    },
  });

  // Registered on the RAW socket at `connect`; deaf once `upgraded` flips.
  const handlers = makeHandlers(() => !upgraded);
  // Registered on the TLS socket at `upgradeTLS`; every event on it is real, so no guard.
  const tlsHandlers = makeHandlers(() => true);

  const opening = connectWithin(
    runtime.connect({
      hostname: target.host,
      port: target.port,
      // A private root replaces the system's for this socket only; without one, `true` keeps them.
      tls:
        target.tls && target.ca !== undefined
          ? { serverName: target.host, ca: target.ca }
          : target.tls,
      socket: handlers,
    }),
    target,
    target.tls
      ? `openssl s_client -connect ${endpoint}`
      : `openssl s_client -starttls smtp -connect ${endpoint}`,
  );

  return opening.then((opened): SmtpStream => {
    let socket = opened;

    const waitForDrain = (): Promise<void> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          draining = undefined;
          reject(
            sendFailed({
              driver: 'smtp',
              stage: 'data',
              detail: `the socket stopped accepting bytes for ${target.timeoutMs}ms`,
              retryable: true,
              fix: 'MAIL_TIMEOUT_MS=60000   # in .env.production — or smtpMailDriver({ url, from, timeoutMs: 60_000 })',
            }),
          );
        }, target.timeoutMs);
        draining = {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        };
      });

    const flush = async (bytes: Uint8Array): Promise<void> => {
      let rest = bytes;
      while (rest.length > 0) {
        const written = socket.write(rest);
        if (written >= rest.length) return;
        // A negative count is a refusal, not backpressure: no `drain` follows a socket that cannot
        // emit one, so waiting for it would park this write until the deadline and call a closed
        // connection a slow one.
        if (written < 0) throw socketFailure(`the socket refused a ${rest.length}-byte write`);
        // Backpressure: a 200KB message does not fit one buffer. Wait for `drain`, bounded by the
        // same deadline as a read so a stalled socket cannot hold a worker slot forever.
        if (written > 0) rest = rest.subarray(written);
        await waitForDrain();
      }
    };

    return {
      read: () => queue.read(),
      buffered: () => queue.size > 0,
      write: (data: string) => flush(encoder.encode(data)),
      startTls: () => {
        // Bun hands back `[raw, tls]`; every later read and write goes through the second one. The
        // upgraded socket gets its OWN handlers — the raw socket keeps its registered set, which
        // goes deaf above, because Bun keeps feeding it ciphertext and lifecycle events.
        const tls = socket.upgradeTLS({
          tls:
            target.ca === undefined
              ? { serverName: target.host }
              : { serverName: target.host, ca: target.ca },
          socket: tlsHandlers,
        })[1];
        if (tls === undefined) {
          // Nothing was upgraded, so the raw socket and its handlers stay live.
          return Promise.reject(
            sendFailed({
              driver: 'smtp',
              stage: 'starttls',
              detail: 'the runtime returned no TLS socket for the STARTTLS upgrade',
              retryable: false,
              fix: 'bun upgrade   # STARTTLS needs bun >= 1.3',
            }),
          );
        }
        upgraded = true;
        socket = tls;
        // Writes made now are buffered by the runtime until the handshake completes, so the client
        // may send EHLO straight away — what changes is how a failure from here is reported.
        handshake = 'starttls';
        return Promise.resolve();
      },
      close: () => {
        socket.end();
      },
    };
  });
}

/**
 * The dial, bounded by the same deadline as every read and write: a host that swallows the SYN
 * would otherwise hold the pool slot for the kernel's own timeout. A socket that lands after the
 * deadline is closed at once — nobody holds it.
 */
function connectWithin(
  dialing: Promise<SocketLike>,
  target: SmtpTarget,
  fix: string,
): Promise<SocketLike> {
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      reject(
        sendFailed({
          driver: 'smtp',
          stage: 'connect',
          detail: `${target.host}:${String(target.port)} did not accept a connection within ${String(target.timeoutMs)}ms`,
          retryable: true,
          fix,
        }),
      );
    }, target.timeoutMs);
    dialing.then(
      (socket) => {
        clearTimeout(timer);
        if (late) socket.end();
        else resolve(socket);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

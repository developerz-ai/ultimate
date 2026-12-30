// Single responsibility: the one adapter from the `nats` client to this package's port. With
// `nats-lib-transport.ts`, which makes that client close its own sockets, it is the only file in
// the repo that imports `nats` — everything else speaks `NatsClient`, so the wire, the reconnect
// and the TLS upgrade are the library's and stay replaceable.
//
// WHERE FAILURES ARE TRANSLATED, and it is deliberately not all here. This file coded the calls
// that have no synchronous caller frame to catch them: `request`, `requestMany`, the dial, and the
// background `#watch`/`#watchClosed`, the only places a lost connection is announced. `publish` and
// `subscribe` are synchronous and stay raw — `NatsTransport.#translating` codes them, because
// `NatsTransportOptions.connect` is a PUBLIC injection seam: translating in this class would cover
// the one client the repo ships and leave every app-supplied one uncovered, and translating in both
// places would be two answers to one event. `unsubscribe()` is wrapped nowhere on purpose — it is
// synchronous, returns `void`, and its throw reaches the caller rather than being swallowed.
//
// This header said "every failure leaves here as an `UltimateError`" until 2026-08, which a reader
// took as a guarantee it never was.

import { finiteOption, isUltimateError, renderThrowable } from '@ultimat3/core';
import {
  connect,
  DebugEvents,
  ErrorCode,
  Events,
  headers,
  Match,
  type Msg,
  type MsgHdrs,
  type NatsConnection,
  NatsError,
} from 'nats';
import { TransportForbiddenError, TransportUnavailableError } from './errors';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  type NatsClient,
  type NatsClientOptions,
  type NatsHeaders,
  type NatsMessage,
  type NatsMessageHandler,
  type NatsRequestManyOptions,
  type NatsRequestOptions,
  type NatsSubscription,
  type NatsTarget,
  parseNatsUrl,
} from './nats-client';
import { ownLibrarySockets } from './nats-lib-transport';
import { framingLoss, watchReader } from './nats-reader-watch';
import { assertPayload, assertSubject } from './nats-wire';

/** A message that has already left the library: the port's shape, read lazily off the headers. */
const messageOf = (message: Msg): NatsMessage => ({
  subject: message.subject,
  payload: message.data,
  status: message.headers?.code ?? 0,
  // `MsgHdrs.get` answers '' for a header the server never sent, and every header this package
  // reads is meaningless when empty — so one absent answer, rather than two.
  header: (name: string): string | undefined => {
    const value = message.headers?.get(name, Match.IgnoreCase);
    return value === undefined || value === '' ? undefined : value;
  },
});

const headersOf = (map: NatsHeaders | undefined): MsgHdrs | undefined => {
  if (map === undefined || map.size === 0) return undefined;
  const built = headers();
  for (const [name, value] of map) built.set(name, value);
  return built;
};

/** What a header block adds to the size the server checks: its version line, each field, the blank. */
const headerBytes = (map: NatsHeaders | undefined): number => {
  if (map === undefined || map.size === 0) return 0;
  let bytes = 'NATS/1.0\r\n\r\n'.length;
  for (const [name, value] of map) bytes += Buffer.byteLength(`${name}: ${value}\r\n`);
  return bytes;
};

/** The URL is never echoed back — it carries the credentials. */
const refusalAt = (target: NatsTarget, reason: string) => ({
  transport: 'nats',
  reason: `${target.host}:${target.port} — ${reason}`,
});

const unavailable = (target: NatsTarget, reason: string): TransportUnavailableError =>
  new TransportUnavailableError(refusalAt(target, reason));

/**
 * The caught value as text, for the `reason` that becomes an `X_TRANSPORT_UNAVAILABLE`. Core's
 * total renderer and never `String(error)`: this text is built inside a `catch` block that has
 * nothing left to answer with, and `String()` raises on a null-prototype throwable — which a
 * library that is not this framework's may hand over.
 */
const describe = (error: unknown): string => renderThrowable(error);

/**
 * The wait before the next dial. The library asks for it at every turn of its loop, several times
 * per dial; `NatsClientOptions.reconnectDelay` is asked once per attempt. Answered afresh on each
 * turn, a curve that grows per attempt was at its cap before the first retry was made.
 */
interface Pace {
  wait: number | undefined;
}

class LibNatsClient implements NatsClient {
  readonly #connection: NatsConnection;
  readonly #target: NatsTarget;
  readonly #timeoutMs: number;
  readonly #report: (error: unknown) => void;
  readonly #pace: Pace;
  #connected = true;
  /** Our own `close()` ends the status stream too, and that end is not the library giving up. */
  #closing = false;

  constructor(
    connection: NatsConnection,
    target: NatsTarget,
    options: NatsClientOptions,
    pace: Pace,
  ) {
    this.#pace = pace;
    // The first dial's own answer: that attempt landed.
    pace.wait = undefined;
    this.#connection = connection;
    this.#target = target;
    this.#timeoutMs = finiteOption(
      'the nats client',
      'requestTimeoutMs',
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    );
    this.#report = options.onError ?? ((): void => undefined);
    void this.#watch(options);
    // A reader that died on a byte it could not frame is replaced NOW: left to the ping, every
    // message for this client is lost unread for up to `PING_INTERVAL_MS` × `MAX_PINGS_OUT`.
    watchReader(connection, (error) => {
      this.#report(unavailable(this.#target, `${framingLoss(error)}; reconnecting at once`));
      void connection.reconnect().catch((failure: unknown) => {
        this.#report(
          unavailable(this.#target, `the forced reconnect failed: ${describe(failure)}`),
        );
      });
    });
  }

  get version(): string {
    return this.#connection.info?.version ?? '';
  }

  get maxPayload(): number | undefined {
    return this.#connection.info?.max_payload;
  }

  get connected(): boolean {
    return this.#connected && !this.#connection.isClosed() && protocolUp(this.#connection);
  }

  publish(subject: string, payload: Uint8Array, headers?: NatsHeaders): void {
    this.#carries(subject, payload, headers);
    const built = headersOf(headers);
    this.#connection.publish(
      subject,
      payload,
      built === undefined ? undefined : { headers: built },
    );
  }

  subscribe(subject: string, handler: NatsMessageHandler): NatsSubscription {
    assertSubject(subject);
    const subscription = this.#connection.subscribe(subject, {
      // A callback rather than the async iterator: the iterator queues, and a `sync` node that
      // falls behind on one subject must drop nothing silently into a growing buffer.
      callback: (error, message) => {
        // A subscription's own failure — a permissions violation on the subject is the common one —
        // arrives here and nowhere else. Dropping it is a node delivering nothing, silently.
        if (error !== null) this.#report(unavailable(this.#target, `${subject}: ${error.message}`));
        else handler(messageOf(message));
      },
    });
    return { unsubscribe: () => subscription.unsubscribe() };
  }

  async flush(): Promise<void> {
    // Bounded like a request: the library's flush waits on a PONG forever, and a server that went
    // silent (`nats-black-hole.live.test.ts`) never sends one.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(unavailable(this.#target, `flush unanswered after ${this.#timeoutMs}ms`)),
        this.#timeoutMs,
      );
    });
    try {
      await Promise.race([this.#connection.flush(), late]);
    } catch (error) {
      throw isUltimateError(error) ? error : unavailable(this.#target, `flush: ${describe(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async request(
    subject: string,
    payload: Uint8Array,
    options: NatsRequestOptions = {},
  ): Promise<NatsMessage> {
    this.#assertLive(subject);
    this.#carries(subject, payload, options.headers);
    const built = headersOf(options.headers);
    try {
      const reply = await this.#connection.request(subject, payload, {
        timeout: this.#timeoutMs,
        ...(built === undefined ? {} : { headers: built }),
      });
      return messageOf(reply);
    } catch (error) {
      const reason = `${subject} did not answer: ${describe(error)}`;
      if (error instanceof NatsError && error.code === ErrorCode.PermissionsViolation) {
        throw new TransportForbiddenError(refusalAt(this.#target, reason));
      }
      throw unavailable(this.#target, reason);
    }
  }

  /**
   * A batch read ends on a message the caller recognises — a `204` end-of-batch or a `404` for a
   * prefix nobody has written. Breaking the loop is what releases the library's inbox subscription,
   * so the terminator is never collected and never awaited past.
   */
  async requestMany(
    subject: string,
    payload: Uint8Array,
    options: NatsRequestManyOptions,
  ): Promise<readonly NatsMessage[]> {
    this.#assertLive(subject);
    this.#carries(subject, payload);
    const collected: NatsMessage[] = [];
    try {
      const replies = await this.#connection.requestMany(subject, payload, {
        maxWait: this.#timeoutMs,
      });
      for await (const reply of replies) {
        const message = messageOf(reply);
        if (options.until(message)) break;
        collected.push(message);
      }
    } catch (error) {
      throw unavailable(this.#target, `${subject} did not answer: ${describe(error)}`);
    }
    return collected;
  }

  /** Refused here, before a byte is written: `nats-wire.ts` says what the server does otherwise. */
  #carries(subject: string, payload: Uint8Array, headers?: NatsHeaders): void {
    assertSubject(subject);
    assertPayload(subject, payload.length + headerBytes(headers), this.maxPayload);
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#connected = false;
    await this.#connection.close();
  }

  /**
   * A request has an answer to wait for, so one made with no live connection is refused HERE.
   * The library takes it instead — buffered with its publishes, sent if the reconnect lands and
   * timed out if it does not — so every presence write on a `sync` node whose bus was away held
   * its socket's frame lane for the whole request timeout before saying what was already known.
   * The fake has always refused it (`nats-fake.ts`, `#assertLive`); this is the client agreeing.
   */
  #assertLive(subject: string): void {
    if (this.connected) return;
    throw unavailable(
      this.#target,
      `${subject} was not asked: the client is reconnecting to the bus`,
    );
  }

  /**
   * The library's own status stream is the only place a drop or a recovery is announced. Nothing
   * awaits it, so it can neither throw nor end the process: a drop reports and flips `connected`,
   * a reconnect flips it back and tells the transport its cluster may be a new one.
   */
  async #watch(options: NatsClientOptions): Promise<void> {
    const report = options.onError ?? ((): void => undefined);
    const stream = this.#connection.status();
    void this.#watchClosed(options, stream);
    try {
      for await (const status of stream) {
        // Told once per change of state. A redial the server ends before it answers is a disconnect
        // of its own to the library, and each was one more `Reconnect` when a later dial landed:
        // one recovery announced N times is every live window re-read N times.
        if (status.type === Events.Disconnect) {
          if (!this.#connected) continue;
          this.#connected = false;
          (options.onDisconnect ?? report)(unavailable(this.#target, 'the connection dropped'));
        } else if (status.type === Events.Reconnect) {
          if (this.#connected) continue;
          this.#connected = true;
          options.onReconnect?.();
        } else if (status.type === DebugEvents.Reconnecting) {
          // A dial is being made: the wait before it is spent.
          this.#pace.wait = undefined;
        } else if (status.type === Events.Error) {
          const said = serverSaid(this.#connection) ?? String(status.data);
          report(unavailable(this.#target, `the server reported ${said}`));
        }
      }
    } catch (error) {
      this.#connected = false;
      report(unavailable(this.#target, describe(error)));
    }
  }

  /**
   * The end of the connection, read off `closed()` — never off the status stream, which in
   * nats@2.29.3 does NOT end when the connection closes (the library stops its protocol's
   * listeners, not the connection's). A close we did not ask for is the library giving up on its
   * reconnect budget: `onClosed`, so the transport replaces this client rather than handing a dead
   * one out forever. The stream is stopped here, or every replaced client leaks a pending loop.
   */
  async #watchClosed(options: NatsClientOptions, stream: unknown): Promise<void> {
    let failure: unknown;
    try {
      failure = await this.#connection.closed();
    } catch (error) {
      failure = error;
    }
    this.#connected = false;
    stopStream(stream);
    if (this.#closing) return;
    if (failure !== undefined) options.onError?.(unavailable(this.#target, describe(failure)));
    options.onClosed?.();
  }
}

/**
 * The library's own flag, read where it is set. `#connected` above follows the status ITERATOR,
 * which delivers a disconnect a tick or more after the socket dropped; in between the library
 * already knows (`protocol.connected` is cleared in the socket's close handler) and already
 * buffers every publish. nats@2.29.3 has no option to forbid that buffer, so the flag is the only
 * way to refuse a publish it would queue. It is not on the typed surface: a library that moves it
 * answers `true` here and the status iterator is the reading again — the behaviour before this.
 */
const protocolUp = (connection: NatsConnection): boolean => {
  const protocol: unknown = Reflect.get(connection, 'protocol');
  if (typeof protocol !== 'object' || protocol === null) return true;
  return Reflect.get(protocol, 'connected') !== false;
};

/**
 * The server's own words for the error it just reported (`Stale Connection`). The status event
 * carries the library's class of error alone, and `NATS_PROTOCOL_ERR` is every one of them. Read
 * off the same internals as `protocolUp`; a library that moves it answers the class again.
 */
const serverSaid = (connection: NatsConnection): string | undefined => {
  const protocol: unknown = Reflect.get(connection, 'protocol');
  if (typeof protocol !== 'object' || protocol === null) return undefined;
  const last: unknown = Reflect.get(protocol, 'lastError');
  return last instanceof Error ? last.message : undefined;
};

/**
 * How often the client pings, and how many may go unanswered. The library's defaults are two
 * minutes and two: a connection whose packets are silently dropped stays "connected" — and keeps
 * buffering publishes — for up to six minutes. 10 s and two is noticed within half a minute, for
 * one 6-byte frame every ten seconds on a connection that is otherwise idle.
 */
export const PING_INTERVAL_MS = 10_000;
export const MAX_PINGS_OUT = 2;

/** `QueuedIterator.stop()` is the library's, and missing from the `AsyncIterable` it is typed as. */
const stopStream = (stream: unknown): void => {
  if (typeof stream !== 'object' || stream === null || !('stop' in stream)) return;
  const stop: unknown = stream.stop;
  if (typeof stop === 'function') stop.call(stream);
};

/**
 * The production `NatsConnect`: ONE first dial, refused at once when the server is not there.
 *
 * Deliberately not `waitOnFirstConnect`. Until 2026-10 it was set, on the reading that the first
 * dial "retries on the same budget as a later loss" — it does not: in nats@2.29.3 a failed first
 * dial under that option `continue`s past the attempt counter, so it retries FOREVER, and the
 * promise this returns never settles while the server is down. Every role awaited it at boot, so
 * a pod that restarted during a NATS outage hung before it bound a socket. The retry is the
 * transport's (`NatsTransport.#redial`), on our backoff, where `close()` can end it.
 */
export const openNatsClient = async (options: NatsClientOptions): Promise<NatsClient> => {
  const target = parseNatsUrl(options.url);
  // Screened BEFORE the try, and before the dial. Two reasons, and the second is why it is not a
  // line further down: the value is FORWARDED to the library rather than compared here, so there is
  // no `??` for `bun run finite-bounds` to see — the same conditional-spread shape that hid the
  // sync node's four socket ceilings; and inside the `try`, the catch below would re-render a
  // misconfiguration as `X_TRANSPORT_UNAVAILABLE`, which is a bus outage nobody can fix by looking
  // at the bus. `-1` stays legal: that is the library's "reconnect forever".
  const maxReconnectAttempts =
    options.maxReconnectAttempts === undefined
      ? undefined
      : finiteOption('the nats client', 'maxReconnectAttempts', options.maxReconnectAttempts);
  const connectTimeoutMs =
    options.connectTimeoutMs === undefined
      ? undefined
      : finiteOption('the nats client', 'connectTimeoutMs', options.connectTimeoutMs);
  ownLibrarySockets();
  const { reconnectDelay } = options;
  const pace: Pace = { wait: undefined };
  try {
    const connection = await connect({
      servers: [`${target.host}:${target.port}`],
      name: options.name ?? 'ultimate',
      pingInterval: PING_INTERVAL_MS,
      maxPingOut: MAX_PINGS_OUT,
      ...(connectTimeoutMs === undefined ? {} : { timeout: connectTimeoutMs }),
      ...(maxReconnectAttempts === undefined ? {} : { maxReconnectAttempts }),
      ...(reconnectDelay === undefined
        ? {}
        : {
            reconnectDelayHandler: () => {
              pace.wait ??= reconnectDelay();
              return pace.wait;
            },
          }),
      // The scheme is the only thing that can demand TLS before the server's INFO is read.
      ...(target.tls ? { tls: {} } : {}),
      ...(target.user === undefined ? {} : { user: target.user }),
      ...(target.pass === undefined ? {} : { pass: target.pass }),
      ...(target.token === undefined ? {} : { token: target.token }),
    });
    return new LibNatsClient(connection, target, options, pace);
  } catch (error) {
    throw unavailable(target, describe(error));
  }
};

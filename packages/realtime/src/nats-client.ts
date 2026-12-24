// Single responsibility: the bus port — the narrow NATS surface this package uses, and the URL that
// names a server. Everything above this file is written against the port, so framing, the parser,
// PING/PONG, the TLS upgrade and the reconnect belong to whoever implements it: `nats` in
// production (`nats-lib-client.ts`), an in-memory bus in a test (`nats-fake.ts`).

import { TransportUnavailableError } from './errors';

export type NatsHeaders = ReadonlyMap<string, string>;

export interface NatsMessage {
  readonly subject: string;
  readonly payload: Uint8Array;
  /** `0` unless the reply carried a status: a direct read answers `404`, a batch ends on `204`. */
  readonly status: number;
  /** Case-insensitive — the server spells `Nats-Subject` and the caller asks however it likes. */
  header(name: string): string | undefined;
}

export interface NatsSubscription {
  unsubscribe(): void;
}

export type NatsMessageHandler = (message: NatsMessage) => void;

export interface NatsRequestOptions {
  readonly headers?: NatsHeaders | undefined;
}

export interface NatsRequestManyOptions {
  /**
   * Collection stops at the first message this accepts, and that message is not collected. Asked
   * of every message in order. A client whose wait runs out first RESOLVES with what arrived: a
   * caller that needs the whole batch must have seen this accept one (`kvLast`).
   */
  readonly until: (message: NatsMessage) => boolean;
}

/**
 * What the bus needs from a NATS connection, and nothing more. A subscription outlives a reconnect —
 * the client re-establishes it underneath the caller. It does not outlive the client: once the
 * reconnect budget is spent (`onClosed`), the caller dials a new client and binds again.
 */
export interface NatsClient {
  /** The connected server's version, as `assertServerVersion` reads it. */
  readonly version: string;
  /** The connected server's `max_payload`, headers included; absent when the client cannot say. */
  readonly maxPayload?: number | undefined;
  /** False while a reconnect is in flight, and forever once `close()` has run. */
  readonly connected: boolean;
  /** `headers`: what the message carries beside its payload (`HPUB`); absent is a plain `PUB`. */
  publish(subject: string, payload: Uint8Array, headers?: NatsHeaders): void;
  subscribe(subject: string, handler: NatsMessageHandler): NatsSubscription;
  /**
   * Answers once the server has processed every line sent before it — a `SUB` included. `subscribe`
   * only WRITES that line: a message another connection publishes before the server reads it is
   * not delivered, so "subscribed" means flushed. An implementation BOUNDS it — settles, answered
   * or refused, inside its own request timeout (`nats-lib-client.ts`): a silent server never sends
   * the PONG, and a flush that never settles holds whatever awaits it.
   */
  flush(): Promise<void>;
  request(subject: string, payload: Uint8Array, options?: NatsRequestOptions): Promise<NatsMessage>;
  requestMany(
    subject: string,
    payload: Uint8Array,
    options: NatsRequestManyOptions,
  ): Promise<readonly NatsMessage[]>;
  close(): Promise<void>;
}

export interface NatsTarget {
  readonly host: string;
  readonly port: number; // default 4222
  /** `tls://` demands TLS; `nats://` still upgrades when the server's INFO says it is required. */
  readonly tls: boolean;
  readonly user: string | undefined;
  readonly pass: string | undefined;
  /** `nats://token@host` — NATS' single-credential form, mutually exclusive with user/pass. */
  readonly token: string | undefined;
}

export interface NatsClientOptions {
  readonly url: string;
  /** Shows up in `nats server report connections`, so an operator can name the process. */
  readonly name?: string | undefined;
  readonly maxReconnectAttempts?: number | undefined;
  /** Our jitter policy, asked once per attempt — the herd is ours to spread, not the library's. */
  readonly reconnectDelay?: (() => number) | undefined;
  readonly requestTimeoutMs?: number | undefined;
  /**
   * How long ONE dial may sit before it is an attempt that failed. The library's own default is
   * 20 s, which a server that accepts the socket and says nothing spends in full.
   */
  readonly connectTimeoutMs?: number | undefined;
  /**
   * A background failure: a server error, an exhausted reconnect — and a dropped connection when
   * `onDisconnect` is absent.
   */
  readonly onError?: ((error: unknown) => void) | undefined;
  /**
   * The connection dropped and the library is reconnecting, inside its budget: a transient, told
   * apart from `onError` so a caller can say it at `warn` and summarise the repeats.
   */
  readonly onDisconnect?: ((error: unknown) => void) | undefined;
  /** The library re-established the connection. The cluster behind it may be a different one. */
  readonly onReconnect?: (() => void) | undefined;
  /**
   * The library gave up: its reconnect budget is spent and this connection is closed for good,
   * subscriptions included. Never called for the caller's own `close()`. The caller re-dials.
   */
  readonly onClosed?: (() => void) | undefined;
}

/** The one seam a test replaces: a client that never touches a socket. */
export type NatsConnect = (options: NatsClientOptions) => Promise<NatsClient>;

export const DEFAULT_NATS_PORT = 4222;

const NATS_URL_FIX = 'export NATS_URL=nats://user:password@host:4222';
export const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;

/**
 * One URL credential, percent-decoded. `decodeURIComponent` throws a bare `URIError` on a stray
 * `%` (`50%off`), so a secret pasted unencoded failed boot with no code and no fix. Refused under
 * the part's NAME and the host — never the value: it is the credential, and a cause reaches a log.
 */
function decodeCredential(raw: string, part: 'user' | 'password', host: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new TransportUnavailableError({
      transport: 'nats',
      reason: `the connection URL for ${host} has a malformed percent-escape in its ${part}`,
      fix: `bun -e 'console.log(encodeURIComponent(process.argv[1]))' '<the raw value>'   # then put the result in the ${part} of NATS_URL`,
    });
  }
}

/**
 * `nats://user:pass@host:4222`. The one place a bus URL is read — the library takes a bare
 * `host:port` plus credentials as options, and never looks at a URL's userinfo.
 */
export function parseNatsUrl(url: string): NatsTarget {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // The variable, never its value: a bus URL carries the credential, and an error is the one
    // thing that reaches a log, `--json`, an agent transcript and a ticket. `parsePgUrl`'s rule.
    throw new TransportUnavailableError({
      transport: 'nats',
      reason: 'NATS_URL is not a connection URL',
      fix: NATS_URL_FIX,
    });
  }
  if (parsed.protocol !== 'nats:' && parsed.protocol !== 'tls:') {
    throw new TransportUnavailableError({
      transport: 'nats',
      reason: `the connection URL uses "${parsed.protocol}" rather than nats: or tls:`,
    });
  }
  if (parsed.hostname === '') {
    throw new TransportUnavailableError({
      transport: 'nats',
      reason: 'NATS_URL has no host',
      fix: NATS_URL_FIX,
    });
  }
  const hasUser = parsed.username !== '';
  const hasPass = parsed.password !== '';
  // A password with no user matches neither credential form, and dropping it silently connects
  // anonymously — the failure then surfaces as the server's own 'Authorization Violation', which
  // names nothing about the URL. The URL itself is never echoed back: it holds the secret.
  if (!hasUser && hasPass) {
    throw new TransportUnavailableError({
      transport: 'nats',
      reason: `the connection URL for ${parsed.hostname} carries a password with no user`,
      fix: 'export NATS_URL=nats://<user>:<pass>@host:4222   # or the bare-token form nats://<token>@host:4222',
    });
  }
  const user = hasUser ? decodeCredential(parsed.username, 'user', parsed.hostname) : undefined;
  const pass = hasPass ? decodeCredential(parsed.password, 'password', parsed.hostname) : undefined;
  return {
    host: parsed.hostname,
    port: parsed.port === '' ? DEFAULT_NATS_PORT : Number.parseInt(parsed.port, 10),
    tls: parsed.protocol === 'tls:',
    // A username with no password is NATS' bare-token form; a password makes it user/pass instead.
    user: hasUser && hasPass ? user : undefined,
    pass: hasUser && hasPass ? pass : undefined,
    token: hasUser && !hasPass ? user : undefined,
  };
}

// Single responsibility: what a `NatsTransport` is built from — the option shape and its defaults —
// split from `nats-transport.ts` so the transport file holds behaviour, not a page of declarations.

import { type Clock, finiteOption } from '@ultimat3/core';
import type { NatsConnect } from './nats-client';
import { DIAL_TIMEOUT_MS } from './nats-dial-wait';
import { openNatsClient } from './nats-open';
import {
  defaultBackoff,
  type ReconnectBackoff,
  type Rng,
  type Scheduler,
  timeoutScheduler,
} from './thundering-herd';

export interface NatsTransportOptions {
  readonly url: string;
  /** KV bucket for presence and device state, provisioned according to `presenceBucket`. */
  readonly bucket: string;
  /** Position bucket, provisioned on first access. Defaults to `${bucket}_retained`. */
  readonly retainedBucket?: string;
  readonly maxReconnectAttempts?: number;
  readonly backoff?: ReconnectBackoff;
  readonly clock?: Clock;
  /** Presence TTL, only as the floor for the bucket's whole-stream age limit. */
  readonly presenceTtlMs?: number;
  /** A failing subscriber, or a connection lost in the background, must not break the process. */
  readonly onError?: (error: unknown, subject: string) => void;
  readonly rng?: Rng;
  /**
   * Arms the re-dial loop's backoff wait. Default `timeoutScheduler` (`setTimeout`); a test hands
   * a manual one and fires the wait itself, so a backoff is a delay it names, not one it sleeps.
   */
  readonly scheduler?: Scheduler;
  /** Injected so the whole transport — reconnect included — runs in a test with no network. */
  readonly connect?: NatsConnect;
  /**
   * When the presence bucket is asserted. `'dial'` (the default) is a node that serves presence: no
   * JetStream, no connection. `'first-use'` is a process that only publishes — it never reads
   * `shared`, so a server without JetStream, or without the bucket, must not cost it the bus.
   */
  readonly presenceBucket?: 'dial' | 'first-use';
  /** One dial's connect timeout. Default `DIAL_TIMEOUT_MS`. */
  readonly dialTimeoutMs?: number;
  /**
   * The level an OUTAGE is logged at. `'error'` (the default) is a process that cannot do its job
   * without the bus — a `sync` node, a replicator. `'warn'` is one that only publishes: degraded,
   * and still serving. A subscriber that throws is an `error` under either.
   */
  readonly outageLevel?: 'warn' | 'error';
  /** What the server calls this connection. Default `ultimate/<app>/<role>/<host>/<pid>`. */
  readonly name?: string;
  /**
   * The app whose subjects and presence keys this transport speaks (`bus-subject.ts`): two apps
   * on one NATS account do not hear each other by accident. Not an authorization boundary: a
   * client with the account's credentials reaches every app's subjects — isolation from one is an
   * account per app, or per-app permissions on `x.app.<app>.>` and the KV bucket. Default the installed service name — the `<app>`
   * of the connection name — read at the first publish, subscribe or presence call and then fixed.
   * Every role of one app must resolve the SAME name: an `OTEL_SERVICE_NAME` that differs per role
   * splits the app's own bus, so a boot that knows the app's name passes it here.
   */
  readonly app?: string;
  /**
   * The rolling-deploy bridge to nodes that predate the namespace, on by default until the app
   * turns it off (only a major can change that default): each publish ALSO goes out on the bare subject, marked with this app twice — the
   * `X-Ultimate-App` header and an `x-ultimate-app` key in its JSON payload, for a client that
   * drops headers — and each subscription ALSO hears the bare subject, keeping only UNMARKED
   * messages: an old node's, which a scoped copy never duplicates. While it is on, apps on the
   * account are not isolated (the boot warns once): every bare copy crosses app lines, and a bare
   * message from another app's old node is heard. Set `NATS_LEGACY_SUBJECTS=0` on every role once
   * every app on the account runs 32.1.0 or later. For retained positions, first upgrade and
   * drain every sync node, then upgrade position readers and writers with the bridge on.
   * Captures made with it on remain non-comparable after it is disabled; refresh the page.
   */
  readonly legacySubjects?: boolean;
}

/** The library's reconnect budget per client, before the transport's own re-dial takes over. */
export const DEFAULT_ATTEMPTS = 10;
export { DEFAULT_PRESENCE_TTL_MS } from './shared-ttl';

/** The dial's options with every default applied and every number screened, once, at construction. */
export interface NatsDialSettings {
  readonly connect: NatsConnect;
  readonly backoff: ReconnectBackoff;
  readonly attempts: number;
  readonly rng: Rng;
  readonly schedule: Scheduler;
  readonly dialTimeoutMs: number;
}

export function natsDialSettings(options: NatsTransportOptions): NatsDialSettings {
  return {
    connect: options.connect ?? openNatsClient,
    backoff: options.backoff ?? defaultBackoff,
    attempts: finiteOption(
      'createNatsTransport',
      'maxReconnectAttempts',
      options.maxReconnectAttempts ?? DEFAULT_ATTEMPTS,
    ),
    rng: options.rng ?? Math.random,
    schedule: options.scheduler ?? timeoutScheduler,
    dialTimeoutMs: finiteOption(
      'createNatsTransport',
      'dialTimeoutMs',
      options.dialTimeoutMs ?? DIAL_TIMEOUT_MS,
    ),
  };
}

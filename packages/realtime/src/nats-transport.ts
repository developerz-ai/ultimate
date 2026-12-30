// Single responsibility: the production `Transport` — core NATS for fanout, JetStream KV for the
// shared presence sets.
//
// The client underneath owns the wire and the reconnect, including re-establishing subscriptions,
// which is what makes a `sync` node stateless. The one loss it does not own is its own end: a
// client closed for good once its reconnect budget is spent is replaced here, on our backoff, and
// every kept subscription is bound again on the new one.
//
// Two ways to open it, because two kinds of process hold one. A node that SERVES from the bus
// awaits `connect()` and refuses to boot without it; a process that only PUBLISHES calls
// `connectInBackground()` and boots regardless — its publishes are refused, typed and at once,
// until the dial lands.

import { type Clock, finiteOption, serviceResource, systemClock } from '@ultimat3/core';
import {
  BUS_APP_HEADER,
  busNamespace,
  isMarkedPayload,
  isScopedSubject,
  markedPayload,
  scopedSubject,
  unscopedSubject,
} from './bus-subject';
import { TransportUnavailableError } from './errors';
import type { Transport, TransportHandler, TransportSet, TransportSubscription } from './fanout';
import type { NatsClient, NatsMessage } from './nats-client';
import { parseNatsUrl } from './nats-client';
import { codedRefusal, translating } from './nats-coded';
import { natsConnectionName } from './nats-connection-name';
import { landWithin, type NatsConnectWait } from './nats-dial-wait';
import { NatsKvSet } from './nats-kv';
import { NatsBucket } from './nats-presence-bucket';
import { NatsRedial } from './nats-redial';
import { NatsReports } from './nats-reports';
import { NatsReconnectAnnouncer, NatsSubscriptions, untilServerHolds } from './nats-subscriptions';
import {
  DEFAULT_PRESENCE_TTL_MS,
  type NatsDialSettings,
  type NatsTransportOptions,
  natsDialSettings,
} from './nats-transport-options';
import { withinStopDeadline } from './replicator-deadline';
import { policyDelay } from './thundering-herd';
import { POSITION_RETENTION_MS } from './transport-retention';

export type { NatsTransportOptions } from './nats-transport-options';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The production bus: NATS subjects for fanout, a JetStream KV bucket for presence. */
export class NatsTransport implements Transport {
  readonly name = 'nats';
  readonly shared: TransportSet;
  readonly retained: TransportSet;
  readonly #options: NatsTransportOptions;
  readonly #settings: NatsDialSettings;
  #client: NatsClient | undefined;
  #dialing: Promise<NatsClient> | undefined;
  /** A dial whose connect landed, asserting the bucket on a client not yet in `#client`. */
  #landing: { readonly client: NatsClient; readonly asserted: Promise<void> } | undefined;
  #retries = 0;
  readonly #clock: Pick<Clock, 'monotonic'>;
  /** When the connection in hand came up (`#dropped`). */
  #upSince = 0;
  #closed = false;
  /** False until the first dial lands: what a refusal says while a background dial is in flight. */
  #everUp = false;
  readonly #bucket: NatsBucket;
  readonly #retainedBucket: NatsBucket;
  /** The first dial of a background connect, and the replacement of a client given up on. */
  readonly #redial: NatsRedial;
  /** Where background failures go: a fault every time, an outage thinned (`nats-reports.ts`). */
  readonly #reports: NatsReports;
  readonly #subscriptions = new NatsSubscriptions();
  readonly #announcer: NatsReconnectAnnouncer;
  /** This app's subject token, fixed at its first read (`#namespace()`). */
  #ns: string | undefined;
  /**
   * The rolling-deploy bridge (`NatsTransportOptions.legacySubjects`) is on: bare copies go out and
   * unheaded bare messages are heard, so the account does not isolate this app. Read by the boot,
   * which says so once (`packages/cli/src/runtime-bus.ts`).
   */
  readonly legacySubjects: boolean;

  constructor(options: NatsTransportOptions) {
    // Parsed here rather than at the first publish: a malformed NATS_URL is a boot-time fault, and
    // a container that reports itself healthy on one is a container nothing will ever page about.
    parseNatsUrl(options.url);
    this.#options = options;
    this.#clock = options.clock ?? systemClock;
    this.legacySubjects = options.legacySubjects ?? true;
    this.#settings = natsDialSettings(options);
    this.#bucket = new NatsBucket({
      bucket: options.bucket,
      ttlMs: finiteOption(
        'createNatsTransport',
        'presenceTtlMs',
        options.presenceTtlMs ?? DEFAULT_PRESENCE_TTL_MS,
      ),
      when: options.presenceBucket ?? 'dial',
    });
    const retainedName = `${options.bucket}_retained`;
    this.#retainedBucket = new NatsBucket({
      bucket: retainedName,
      ttlMs: POSITION_RETENTION_MS,
      minimumAgeMs: POSITION_RETENTION_MS,
      when: 'first-use',
    });
    // Every option checked before `NatsReports` opens its lag window: a constructor that throws
    // past it leaves a subscription no `close()` can reach.
    this.#reports = new NatsReports({
      transport: this.name,
      onError: options.onError,
      outageLevel: options.outageLevel ?? 'error',
      clock: options.clock ?? systemClock,
      // The summary window on the redial's scheduler: a test fires it by hand, never sleeps.
      schedule: options.scheduler,
    });
    this.#announcer = new NatsReconnectAnnouncer((error) => this.#reports.fault(error, this.name));
    this.#redial = new NatsRedial({
      dial: () => this.#dialOnce(),
      done: () => this.#closed || this.#client !== undefined,
      closed: () => this.#closed,
      landed: (client) => this.#redialed(client),
      // Thinned: said at once and then ever more rarely, never once per dial per pod.
      refused: (error) => this.#reports.outage(error),
      delay: (attempt) => policyDelay(this.#settings.backoff, attempt, this.#settings.rng),
      schedule: this.#settings.schedule,
    });
    this.shared = this.#set(options.bucket, this.#bucket);
    this.retained = this.#set(retainedName, this.#retainedBucket);
  }

  /**
   * Fail fast at boot rather than on the first change: `/readyz` is meant to catch a dead bus.
   * Bare, it is ONE dial. With `withinMs` the dial is retried on our backoff for that long — a
   * node that raced the bus into readiness recovers on its own — and then refused, naming the
   * server, the wait and the last attempt's own failure. The retry is not stopped by the refusal;
   * `close()` stops it, and that is what a failed boot calls.
   */
  async connect(wait: NatsConnectWait = {}): Promise<void> {
    if (wait.withinMs === undefined) {
      await this.#ensure();
      return;
    }
    const target = parseNatsUrl(this.#options.url);
    await landWithin(this.#client === undefined ? this.#redial.run() : undefined, {
      transport: this.name,
      server: `${target.host}:${target.port}`,
      withinMs: wait.withinMs,
      fix: wait.fix,
      lastFailure: () => this.#redial.lastFailure,
    });
    // The loop also ends when the transport is closed under it.
    if (this.#client === undefined) await this.#ensure();
  }

  /**
   * Dial without being waited for: retried on our backoff until it lands or `close()` runs, and
   * announced to the `onReconnect` listeners when it does. Until then every publish and subscribe
   * is refused at once (`#ensure`) — never parked behind the dial, never queued.
   */
  connectInBackground(): void {
    if (this.#closed || this.#client !== undefined) return;
    void this.#redial.run();
  }

  get connected(): boolean {
    return this.#client?.connected === true;
  }

  /** The server's own limit, less what the bridge's bare copy adds: both copies fit, or neither. */
  get maxPayloadBytes(): number | undefined {
    const limit = this.#client?.maxPayload;
    if (limit === undefined || !this.legacySubjects) return limit;
    return limit - 2 * this.#namespace().length - 96;
  }

  async publish(subject: string, payload: string): Promise<void> {
    const client = await this.#ensure();
    // The library BUFFERS a publish made while it reconnects, without bound, and replays the lot
    // when the server is back: a queue nobody sized, delivering events whose only meaning was
    // "re-read now" minutes late. A subscriber is told of the gap (`onReconnect`); the publisher
    // is told here.
    if (!client.connected) {
      throw new TransportUnavailableError({
        transport: this.name,
        reason: `publish to ${subject} was refused: the client is reconnecting to the bus`,
      });
    }
    // `client.publish` is synchronous and refuses locally: a bad subject, a payload over the
    // server's `max_payload`, a connection torn down between the `#ensure` and this line. Those
    // are the LIBRARY's errors — or an app-supplied `connect`'s — so they arrive uncoded, and
    // `ChannelHub`'s bridge, `SocketRegistry` and the replicator all await this call.
    const namespace = this.#namespace();
    translating(this.name, `publish to ${subject}`, () => {
      client.publish(scopedSubject(namespace, subject), encoder.encode(payload));
    });
    if (this.legacySubjects) this.#publishBare(client, subject, payload, namespace);
  }

  /**
   * The bare copy an old node of this app can hear; a scoped subscriber drops it by its header or,
   * from a client that never sends one, by the mark in its payload. A payload the mark cannot ride
   * (neither a JSON object nor an array) is not bridged at all: through a client that drops the
   * header it would go out unmarked, heard twice by its own app and once by every other. No 32.0
   * framework subject carries one. Its own error boundary: the scoped copy already went out, so a
   * refusal here rejecting `publish` would have a retrying caller deliver the event twice.
   * Reported, as a failing subscriber is.
   */
  #publishBare(client: NatsClient, subject: string, payload: string, namespace: string): void {
    const marked = markedPayload(payload, namespace);
    if (marked === payload) return;
    try {
      translating(this.name, `legacy publish to ${subject}`, () => {
        client.publish(subject, encoder.encode(marked), new Map([[BUS_APP_HEADER, namespace]]));
      });
    } catch (error) {
      this.#reports.fault(error, subject);
    }
  }

  /**
   * A drop is the client's to recover: the subscription comes back with the library's reconnect,
   * untouched by this file. It is also KEPT here, for the one loss the library does not recover —
   * a client closed for good — and bound once on its replacement, never twice on one client.
   */
  async subscribe(subject: string, handler: TransportHandler): Promise<TransportSubscription> {
    const client = await this.#ensure();
    const namespace = this.#namespace();
    const deliver = (message: NatsMessage): void => {
      // Handed back as the caller wrote it: fanout parses `x.change.<table>.<org>`.
      const own = unscopedSubject(namespace, message.subject);
      try {
        handler(decoder.decode(message.payload), own);
      } catch (error) {
        this.#reports.fault(error, own);
      }
    };
    const bind = (wire: string, heard: (message: NatsMessage) => void): (() => void) =>
      // Same seam as `publish`: a permissions violation on the subject is refused here, not later.
      this.#subscriptions.add(client, wire, heard, (call) =>
        translating(this.name, `subscribe to ${wire}`, call),
      );
    const scoped = bind(scopedSubject(namespace, subject), deliver);
    let bare = (): void => undefined;
    try {
      // Only an old node's message: one with the header, or the mark, was published scoped too.
      if (this.legacySubjects) {
        bare = bind(subject, (message) => {
          // A wildcard (`>`, `x.>`) matches the scoped tree too: this app's copy is the scoped
          // binding's, another app's is never ours.
          if (isScopedSubject(message.subject)) return;
          if (message.header(BUS_APP_HEADER) !== undefined) return;
          if (isMarkedPayload(decoder.decode(message.payload))) return;
          deliver(message);
        });
      }
    } catch (error) {
      scoped();
      throw error;
    }
    const release = (): void => {
      scoped();
      bare();
    };
    // Resolved only once the server HOLDS it: a publish from another process in the gap between
    // writing the SUB and the server reading it was lost (`nats-black-hole.live.test.ts`, CI run
    // 39145087176). Mid-reconnect there is no server to ask: the library re-sends the SUB on the
    // way back, and `onReconnect` reports that gap. A flush that fails is that same case.
    await untilServerHolds(client);
    return { subject, unsubscribe: release };
  }

  /**
   * Told every time the client comes back from a drop. Fanout is at-most-once, so the gap between
   * the drop and this call is changes the subscriber never saw — and with no later message there
   * is no sequence number to notice it by. A `sync` node invalidates its windows on it. Returns
   * the unsubscribe.
   */
  onReconnect(listener: () => void): () => void {
    return this.#announcer.on(listener);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#announcer.close();
    this.#reports.close();
    this.#redial.wake();
    // Both read before the first await: a dial resuming in that gap installs its client, and one
    // read after it would find neither (`#dial` refuses to install past `#closed`, too).
    const client = this.#client;
    this.#client = undefined;
    const landing = this.#landing;
    await client?.close();
    // A dial asserting the bucket holds a client `#client` does not: closed here, so no bucket is
    // created past this line, and its dial waited out — bounded, as every goodbye is, the close
    // with it: an injected client's `close()` may never answer. A dial still connecting is not
    // waited for: it has no client yet, may hold the whole connect budget against a black hole,
    // and closes what it gets the moment it lands (`#assertOn`).
    if (landing !== undefined) {
      await withinStopDeadline(
        this.#settings.schedule,
        Promise.all([landing.client.close(), landing.asserted]).then(() => undefined),
      );
    }
  }

  /**
   * One dial, shared by every caller that races it. A client that has already been handed out is
   * reused whatever its state: while it is reconnecting the library is re-establishing that same
   * connection and its subscriptions, and a second dial alongside it would double every delivery.
   * A client closed for good is not handed out: `#lost` clears it and `#redial` replaces it, and a
   * caller that lands meanwhile is refused at once rather than parked behind a dial that may take
   * the library's whole connect budget.
   */
  #ensure(): Promise<NatsClient> {
    if (this.#closed) return Promise.reject(this.#closedError());
    const current = this.#client;
    if (current !== undefined) return Promise.resolve(current);
    const attempt = this.#redial.attempt;
    if (attempt !== undefined) {
      return Promise.reject(
        new TransportUnavailableError({
          transport: this.name,
          reason: this.#everUp
            ? `the connection closed once its reconnect budget was spent, and re-dial attempt ${attempt} is in progress`
            : `the bus has not connected yet, and dial attempt ${attempt} is in progress`,
        }),
      );
    }
    return this.#dialOnce();
  }

  /** One dial, shared by every caller that races it. */
  #dialOnce(): Promise<NatsClient> {
    this.#dialing ??= this.#dial().finally(() => {
      this.#dialing = undefined;
    });
    return this.#dialing;
  }

  /**
   * One attempt, published only once it is whole. A client parked in `#client` before its bucket is
   * up answers `connected` for a dial that rejected, and the next caller then writes presence into
   * a bucket that does not exist. A failed attempt therefore closes its own connection rather than
   * leaking one per retry.
   */
  async #dial(): Promise<NatsClient> {
    // The client is only known once the dial resolves, and the library may give up on it before
    // the bucket is asserted: both cases are caught by identity, never by a flag on the transport.
    let opened: NatsClient | undefined;
    let closedEarly = false;
    const client = await this.#settings.connect({
      url: this.#options.url,
      // Read at each dial: the boot names the service after this module is imported.
      name: this.#options.name ?? natsConnectionName(),
      maxReconnectAttempts: this.#settings.attempts,
      connectTimeoutMs: this.#settings.dialTimeoutMs,
      // The library retries; the spread is ours, so a cluster restart does not bring every node
      // back on the same millisecond.
      reconnectDelay: () =>
        policyDelay(this.#settings.backoff, ++this.#retries, this.#settings.rng),
      onError: (error) => this.#reports.outage(error),
      onDisconnect: (error) => this.#dropped(error),
      onReconnect: () => this.#recovered(),
      onClosed: () => {
        if (opened === undefined) closedEarly = true;
        else this.#lost(opened);
      },
    });
    const asserted = this.#assertOn(client, () => closedEarly);
    this.#landing = { client, asserted };
    try {
      await asserted;
    } finally {
      this.#landing = undefined;
    }
    // `close()` may have run between the assert's last check and this continuation: it saw no
    // client to close, so the dial closes its own. Checked and installed in one continuation.
    if (this.#closed) {
      await client.close();
      throw this.#closedError();
    }
    opened = client;
    this.#client = client;
    this.#everUp = true;
    this.#retries = 0;
    this.#upSince = this.#clock.monotonic();
    return client;
  }

  /** The landed client's bucket, or the client closed: a failed attempt leaks no connection. */
  async #assertOn(client: NatsClient, closedEarly: () => boolean): Promise<void> {
    try {
      // Closed while the connect was in flight: no bucket asserted, let alone created, for it.
      if (this.#closed) throw this.#closedError();
      await this.#bucket.onDial(client);
      if (closedEarly()) {
        throw new TransportUnavailableError({
          transport: this.name,
          reason: 'the connection closed for good while the KV bucket was being asserted',
        });
      }
      // `close()` can land while the bucket is asserted, and it only closes what it can see:
      // publishing now would leave a connection open that nothing will ever close again.
      if (this.#closed) throw this.#closedError();
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  /**
   * Resolved at the first call, then fixed: the boot names the service after this module loads,
   * and a namespace that moved under a live subscription would strand it.
   */
  #namespace(): string {
    this.#ns ??= busNamespace(this.#options.app ?? serviceResource().serviceName);
    return this.#ns;
  }

  #closedError(): TransportUnavailableError {
    return new TransportUnavailableError({ transport: this.name, reason: 'transport is closed' });
  }

  #set(name: string, bucket: NatsBucket): TransportSet {
    return new NatsKvSet({
      client: async () => {
        const client = await this.#ensure();
        await bucket.onUse(client);
        return client;
      },
      maxAgeMs: (client) => bucket.onUse(client),
      bucket: name,
      clock: this.#options.clock ?? systemClock,
      namespace: () => this.#namespace(),
    });
  }

  /**
   * The library spent its reconnect budget and closed the client. Handing it out again is a node
   * that refuses every publish until somebody restarts it — and the liveness probe never asks the
   * bus — so it is forgotten here and replaced in the background, subscriptions included.
   */
  #lost(client: NatsClient): void {
    if (this.#closed || this.#client !== client) return;
    this.#client = undefined;
    this.#subscriptions.orphan();
    this.#reports.outage(
      new TransportUnavailableError({
        transport: this.name,
        reason: 'the connection closed once its reconnect budget was spent; re-dialling',
      }),
      true,
    );
    void this.#redial.run();
  }

  /**
   * A background dial landed: every kept subscription is bound again — a refusal coded like a
   * first subscribe's, the subscription kept for the next client — and the recovery announced
   * once the server holds what was re-sent, never awaited: a flush that hangs would hold the loop.
   */
  #redialed(client: NatsClient): void {
    this.#reports.recovered();
    for (const failure of this.#subscriptions.bindAll(client)) {
      this.#reports.fault(
        codedRefusal(this.name, `re-subscribe to ${failure.subject}`, failure.error),
        failure.subject,
      );
    }
    void this.#announcer.announce(client);
  }

  /**
   * The curve starts over only behind a connection that outlived its longest wait. Restarted on
   * every reconnect, a connection the server ends moments after it opens was re-dialled at the base
   * delay forever: 38 dials in six seconds, measured, each one a fleet of live windows re-read.
   */
  #dropped(error: unknown): void {
    if (this.#clock.monotonic() - this.#upSince >= this.#settings.backoff.max) this.#retries = 0;
    this.#reports.dropped(error);
  }

  /** The library reconnected: the subscriptions came back with the client; the bucket may not. */
  #recovered(): void {
    this.#upSince = this.#clock.monotonic();
    const client = this.#client;
    if (client === undefined) return;
    this.#retainedBucket.onReconnect(client, (error) => this.#reports.outage(error));
    this.#bucket.onReconnect(client, (error) => this.#reports.outage(error));
    this.#reports.recovered();
    void this.#announcer.announce(client);
  }
}

// Single responsibility: WHEN a `NatsTransport` asserts its presence KV bucket, and for how long a
// life. `'dial'` (a node that serves presence) asserts it on every dial and every reconnect;
// `'first-use'` (a process that only publishes) asserts it once per client, the first time `shared`
// is read — so a server without JetStream, or without the bucket, never costs a publisher the bus.
//
// What it was told is never good for ever. A pod that read the age limit before a raise can write a
// lower one after it (`nats-kv-bucket.ts`), so a raise is looked at again; a raise that did not go
// through is asked again, also with nobody writing; and a limit that held is asked about now and then.
//
// None of that is needed to read or write a key. Once the bucket has been seen, a question that fails
// refuses nobody: it is asked again later.

import type { Clock } from '@ultimat3/core';
import { POSITION_RETENTION_MS } from './channel-position';
import { DEFAULT_REQUEST_TIMEOUT_MS, type NatsClient } from './nats-client';
import { holdKvBucket, type KvBucketHold, sayShort } from './nats-kv-bucket';
import { policyDelay, type ReconnectBackoff, type Rng, type Scheduler } from './thundering-herd';

/** After a raise: past the moment a write another pod had under way when it was made still lands. */
const SETTLE_MS = 2 * DEFAULT_REQUEST_TIMEOUT_MS;
/** How long a limit that covered everything is taken for granted by a process that goes on writing. */
const TRUST_MS = 5 * 60_000;
/** A raise that did not go through. Spread, so a fleet does not ask a server coming back all at once. */
const ASK_AGAIN: ReconnectBackoff = { base: 5_000, max: TRUST_MS, factor: 2, jitter: 'equal' };
/** A century. A limit in nanoseconds has no room for much more, and asked for, it is refused for good. */
const LONGEST_TTL_MS = 100 * 365 * 24 * 60 * 60_000;

export interface NatsPresenceBucketOptions {
  readonly bucket: string;
  /**
   * Presence TTL, one of the lives the bucket has room for. Screened finite where its default is
   * taken (`nats-transport.ts`), the one caller.
   */
  readonly presenceTtlMs: number;
  readonly when: 'dial' | 'first-use';
  readonly clock: Pick<Clock, 'monotonic'>;
  readonly schedule: Scheduler;
  readonly rng: Rng;
  /** What failed with no caller to hear it. */
  readonly failed: (error: unknown) => void;
}

interface Asserted {
  /** The longest TTL the bucket keeps whole; a promise, so whoever comes meanwhile waits for it. */
  readonly covers: Promise<number>;
  readonly at: number;
}

export class NatsPresenceBucket {
  readonly #options: NatsPresenceBucketOptions;
  /** The longest life asked of a key so far. The framework's own longest is a channel position. */
  #longestMs: number;
  /** Per client, and forgotten when it reconnects. */
  readonly #asserted = new WeakMap<NatsClient, Asserted>();
  /** Clients that were answered once: the bucket was there. */
  readonly #seen = new WeakSet<NatsClient>();
  /** Clients a look is under way for. */
  readonly #looking = new WeakSet<NatsClient>();
  /** This user may not raise the limit: an answer for the process, the one that is. */
  #forbidden = false;
  /** Asks in a row that did not go through. */
  #failures = 0;
  /** The limit is known to be low, and that was said. */
  #said = false;
  /** Disarms the look that is owed; `undefined` when none is. */
  #owed: (() => void) | undefined;
  #stopped = false;

  constructor(options: NatsPresenceBucketOptions) {
    this.#options = options;
    this.#longestMs = Math.max(options.presenceTtlMs, POSITION_RETENTION_MS);
  }

  /** A dial is about to publish its client: asserted here unless the bucket waits for first use. */
  async onDial(client: NatsClient): Promise<void> {
    if (this.#options.when === 'dial') await this.#assert(client).covers;
    // The client before this one was owed a look, and is gone.
    else if (this.#owed !== undefined) this.#look(client);
  }

  /**
   * `shared` is about to go through `client`, a put with the TTL of its key. One no server takes
   * for a TTL is not the bucket's to answer: the write is refused for it.
   */
  async onUse(client: NatsClient, ttlMs = 0): Promise<void> {
    const wantedMs = ttlMs <= LONGEST_TTL_MS ? ttlMs : 0;
    // Kept also where nothing is asked now: a raise that is owed is for this key too.
    this.#longestMs = Math.max(this.#longestMs, wantedMs);
    for (;;) {
      const asserted = this.#asserted.get(client) ?? this.#assert(client);
      if (wantedMs <= (await asserted.covers)) {
        const old = this.#clock() - asserted.at >= TRUST_MS;
        // One that is owed comes by itself, at its own delay.
        if (old && this.#owed === undefined && !this.#forbidden) this.#look(client);
        return;
      }
      // Another put may have asked meanwhile: its answer is read first.
      if (this.#asserted.get(client) === asserted) this.#asserted.delete(client);
    }
  }

  /**
   * A reconnect may have landed on a different cluster — a restarted single node, or a failover to
   * one that never held this bucket — and the bucket is the one thing the library knows nothing
   * about. Re-asserted (idempotent), never awaited: the library calls this from its status loop. A
   * lazy bucket is forgotten instead, and asserted again by whoever next reads `shared`, unless a
   * look at it is owed: that one waits for nobody. A write meanwhile waits for the answer, or it could
   * reach a server before the bucket does.
   */
  onReconnect(client: NatsClient): void {
    this.#asserted.delete(client);
    if (this.#options.when === 'dial' || this.#owed !== undefined) this.#assert(client);
  }

  stop(): void {
    this.#stopped = true;
    this.#owed?.();
    this.#owed = undefined;
  }

  #clock(): number {
    return this.#options.clock.monotonic();
  }

  #assert(client: NatsClient): Asserted {
    const covers = this.#hold(client).catch((error: unknown) => {
      if (!this.#seen.has(client)) throw error;
      this.#failed(client, error);
      return Number.POSITIVE_INFINITY;
    });
    const asserted = { covers, at: this.#clock() };
    this.#asserted.set(client, asserted);
    // With no bucket ever seen there is nothing to go by: the next caller asks again.
    asserted.covers.catch(() => {
      if (this.#asserted.get(client) === asserted) this.#asserted.delete(client);
    });
    return asserted;
  }

  /** Asked beside the reads and writes, which go on under the last answer until there is a new one. */
  #look(client: NatsClient): void {
    if (this.#looking.has(client)) return;
    this.#looking.add(client);
    const before = this.#asserted.get(client);
    const at = this.#clock();
    void this.#hold(client)
      .then(
        (coversMs) => {
          // Asserted meanwhile, by a longer key or a reconnect: that is the later answer.
          if (this.#asserted.get(client) !== before) return;
          this.#asserted.set(client, { covers: Promise.resolve(coversMs), at });
        },
        (error: unknown) => this.#failed(client, error),
      )
      .finally(() => this.#looking.delete(client));
  }

  /** Nobody was refused for it, so it is reported here, and asked again. */
  #failed(client: NatsClient, error: unknown): void {
    this.#owe(client, this.#nextTry());
    this.#options.failed(error);
  }

  async #hold(client: NatsClient): Promise<number> {
    const held = await holdKvBucket(client, this.#options.bucket, this.#longestMs, {
      raise: !this.#forbidden,
    });
    this.#seen.add(client);
    this.#settle(client, held);
    return held.short === undefined && !this.#forbidden ? held.coversMs : Number.POSITIVE_INFINITY;
  }

  /** What the answer leaves to do. A put is never held for it: its key outlives the wait. */
  #settle(client: NatsClient, { raised, short }: KvBucketHold): void {
    this.#owed?.();
    this.#owed = undefined;
    if (short === undefined) {
      this.#failures = 0;
      this.#said = false;
      if (raised) this.#owe(client, SETTLE_MS);
      return;
    }
    if (!this.#said || short.forbidden) sayShort(this.#options.bucket, short);
    this.#said = true;
    if (short.forbidden) this.#forbidden = true;
    else this.#owe(client, this.#nextTry());
  }

  #nextTry(): number {
    this.#failures += 1;
    return policyDelay(ASK_AGAIN, this.#failures, this.#options.rng);
  }

  #owe(client: NatsClient, ms: number): void {
    if (this.#stopped) return;
    this.#owed?.();
    this.#owed = this.#options.schedule(() => {
      // With the connection away it stays owed, and the one that comes back pays it.
      if (client.connected) this.#look(client);
    }, ms);
  }
}

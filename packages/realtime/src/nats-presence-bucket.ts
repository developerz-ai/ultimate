// Single responsibility: WHEN a `NatsTransport` asserts its presence KV bucket, and for how long a
// life. `'dial'` (a node that serves presence) asserts it on every dial and every reconnect;
// `'first-use'` (a process that only publishes) asserts it once per client, the first time `shared`
// is read — so a server without JetStream, or without the bucket, never costs a publisher the bus.
//
// What it was told is never good for ever: a raise that did not go through is asked again, also with
// nobody writing, and a limit that held is asked about now and then, since an operator may lower it.
//
// None of that is needed to read or write a key. Once the bucket has been seen, a question that fails
// refuses nobody: it is asked again later.
//
// Questions cross, and so do their answers. What is left to do is settled by the last one asked, and
// for the longest key there is by then.

import type { Clock } from '@ultimat3/core';
import { POSITION_RETENTION_MS } from './channel-position';
import type { NatsClient } from './nats-client';
import { holdKvBucket, type KvBucketHold, LONGEST_TTL_MS, sayShort } from './nats-kv-bucket';
import { policyDelay, type ReconnectBackoff, type Rng, type Scheduler } from './thundering-herd';

/** How long a limit that covered everything is taken for granted by a process that goes on writing. */
const TRUST_MS = 5 * 60_000;
/** A raise that did not go through. Spread, so a fleet does not ask a server coming back all at once. */
const ASK_AGAIN: ReconnectBackoff = { base: 5_000, max: TRUST_MS, factor: 2, jitter: 'equal' };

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
  /** When it was last asked about, whatever came of that. */
  at: number;
}

export class NatsPresenceBucket {
  readonly #options: NatsPresenceBucketOptions;
  /** The longest life asked of a key so far. The framework's own longest is a channel position. */
  #longestMs: number;
  /** Per client, and forgotten when it reconnects. */
  readonly #asserted = new WeakMap<NatsClient, Asserted>();
  /** Clients that were answered once: the bucket was there. */
  readonly #seen = new WeakSet<NatsClient>();
  /** How many questions were put. An answer to any but the last leaves nothing to do. */
  #asks = 0;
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
    this.#longestMs = Math.min(
      Math.max(options.presenceTtlMs, POSITION_RETENTION_MS),
      LONGEST_TTL_MS,
    );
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
        if (old && this.#owed === undefined && !this.#forbidden) {
          asserted.at = this.#clock();
          this.#look(client);
        }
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
    const ask = ++this.#asks;
    const covers = this.#hold(client)
      .then((held) => this.#settle(client, held, ask))
      .catch((error: unknown) => {
        if (!this.#seen.has(client)) throw error;
        this.#failed(client, error, ask);
        return Number.POSITIVE_INFINITY;
      });
    const asserted: Asserted = { covers, at: this.#clock() };
    this.#asserted.set(client, asserted);
    // With no bucket ever seen there is nothing to go by: the next caller asks again.
    asserted.covers.catch(() => {
      if (this.#asserted.get(client) === asserted) this.#asserted.delete(client);
    });
    return asserted;
  }

  /** Asked beside the reads and writes, which go on under the last answer until there is a new one. */
  #look(client: NatsClient): void {
    const ask = ++this.#asks;
    const before = this.#asserted.get(client);
    const at = this.#clock();
    void this.#hold(client)
      .then((held) => {
        const coversMs = this.#settle(client, held, ask);
        // Asserted meanwhile, by a longer key or a reconnect: that is the later answer.
        if (this.#asserted.get(client) !== before) return;
        this.#asserted.set(client, { covers: Promise.resolve(coversMs), at });
      })
      .catch((error: unknown) => this.#failed(client, error, ask));
  }

  /** Nobody was refused for it, so it is reported here, and asked again unless something was since. */
  #failed(client: NatsClient, error: unknown, ask: number): void {
    if (ask === this.#asks) this.#owe(client, this.#nextTry());
    this.#options.failed(error);
  }

  async #hold(client: NatsClient): Promise<KvBucketHold> {
    const held = await holdKvBucket(client, this.#options.bucket, this.#longestMs, {
      raise: !this.#forbidden,
    });
    this.#seen.add(client);
    return held;
  }

  /**
   * What the answer leaves to do, and the TTL a put need not wait for. It never waits for a raise:
   * its key outlives the delay.
   */
  #settle(client: NatsClient, { short, coversMs }: KvBucketHold, ask: number): number {
    const covers = short === undefined && !this.#forbidden ? coversMs : Number.POSITIVE_INFINITY;
    if (ask !== this.#asks) return covers;
    this.#owed?.();
    this.#owed = undefined;
    if (short === undefined) {
      this.#failures = 0;
      this.#said = false;
      // A longer key was put since it was asked, on the word of the answer before.
      if (covers < this.#longestMs) this.#owe(client, this.#nextTry());
      return covers;
    }
    if (!this.#said || short.forbidden) sayShort(this.#options.bucket, short);
    this.#said = true;
    if (short.forbidden) this.#forbidden = true;
    else this.#owe(client, this.#nextTry());
    return covers;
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

// Single responsibility: WHEN a `NatsTransport` asserts its presence KV bucket. `'dial'` (a node
// that serves presence) asserts it on every dial and every reconnect; `'first-use'` (a process that
// only publishes) asserts it once per client, the first time `shared` is read — so a server
// without JetStream, or without the bucket, never costs a publisher the bus.

import type { NatsClient } from './nats-client';
import { ensureKvBucket } from './nats-jetstream';

export interface NatsPresenceBucketOptions {
  readonly bucket: string;
  /**
   * Presence TTL, only as the floor for the bucket's whole-stream age limit. Screened finite where
   * its default is taken (`nats-transport.ts`), the one caller.
   */
  readonly presenceTtlMs: number;
  readonly when: 'dial' | 'first-use';
}

export class NatsPresenceBucket {
  readonly #bucket: string;
  readonly #ttlMs: number;
  readonly #lazy: boolean;
  /** Under `'first-use'`: the clients whose bucket has been asserted since they last connected. */
  readonly #asserted = new WeakSet<NatsClient>();

  constructor(options: NatsPresenceBucketOptions) {
    this.#bucket = options.bucket;
    this.#ttlMs = options.presenceTtlMs;
    this.#lazy = options.when === 'first-use';
  }

  /** A dial is about to publish its client: asserted here unless the bucket waits for first use. */
  async onDial(client: NatsClient): Promise<void> {
    if (!this.#lazy) await this.#assert(client);
  }

  /** `shared` is about to read through `client`: under `'first-use'`, asserted once per client. */
  async onUse(client: NatsClient): Promise<void> {
    if (!this.#lazy || this.#asserted.has(client)) return;
    await this.#assert(client);
    this.#asserted.add(client);
  }

  /**
   * A reconnect may have landed on a different cluster — a restarted single node, or a failover to
   * one that never held this bucket — and the bucket is the one thing the library knows nothing
   * about. Re-asserted (idempotent), never awaited: the library calls this from its status loop. A
   * lazy bucket is forgotten instead, and asserted again by whoever next reads `shared`.
   */
  onReconnect(client: NatsClient, failed: (error: unknown) => void): void {
    if (this.#lazy) this.#asserted.delete(client);
    else void this.#assert(client).catch(failed);
  }

  #assert(client: NatsClient): Promise<void> {
    return ensureKvBucket(client, this.#bucket, this.#ttlMs);
  }
}

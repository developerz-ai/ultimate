// NATS provisions only the KV buckets each role uses. A reconnect can land on a different cluster,
// so a lazy assertion is valid only until the client reconnects.

import { POSITION_KEY_PREFIX, POSITION_RETENTION_MS } from './channel-position';
import { TransportProtocolError } from './errors';
import type { TransportSet } from './fanout';
import type { NatsClient } from './nats-client';
import {
  assertBucket,
  assertBucketName,
  ensureKvBucket,
  ensureRetainedKvBucket,
} from './nats-jetstream';
import { NatsKvSet, type NatsKvSetOptions } from './nats-kv';

class BucketAssertion {
  readonly #asserted = new WeakMap<NatsClient, Promise<void>>();

  constructor(
    private readonly assert: (client: NatsClient) => Promise<void>,
    private readonly lazy: boolean,
  ) {}

  async onDial(client: NatsClient): Promise<void> {
    if (!this.lazy) await this.assert(client);
  }

  async onUse(client: NatsClient): Promise<void> {
    if (!this.lazy) return;
    const existing = this.#asserted.get(client);
    if (existing !== undefined) return existing;
    const pending = this.assert(client);
    this.#asserted.set(client, pending);
    try {
      await pending;
    } catch (error) {
      if (this.#asserted.get(client) === pending) this.#asserted.delete(client);
      throw error;
    }
  }

  onReconnect(client: NatsClient, failed: (error: unknown) => void): void {
    if (this.lazy) this.#asserted.delete(client);
    else void this.assert(client).catch(failed);
  }
}

interface NatsBucketOptions extends NatsKvSetOptions {
  readonly retainedBucket?: string | undefined;
  readonly presenceTtlMs: number;
  readonly when: 'dial' | 'first-use';
}

export class NatsPresenceBucket {
  readonly shared: TransportSet;
  readonly #presence: BucketAssertion;
  readonly #retained: BucketAssertion;

  constructor(options: NatsBucketOptions) {
    const { bucket, presenceTtlMs } = options;
    assertBucket(bucket);
    const companion = options.retainedBucket ?? `${bucket}_retained`;
    assertBucketName(companion, true);
    if (companion === bucket) {
      throw new TransportProtocolError({
        transport: 'nats',
        stage: 'retained bucket',
        detail: `presence and channel positions cannot share bucket ${bucket}`,
        fix: 'export NATS_RETAINED_KV_BUCKET=channel_positions   # choose a distinct bucket and set it on every position reader and writer',
      });
    }
    this.#presence = new BucketAssertion(
      (client) => ensureKvBucket(client, bucket, presenceTtlMs),
      options.when === 'first-use',
    );
    this.#retained = new BucketAssertion(
      (client) => ensureRetainedKvBucket(client, companion, POSITION_RETENTION_MS),
      true,
    );
    const set = (name: string, assertion: BucketAssertion) =>
      new NatsKvSet({
        ...options,
        bucket: name,
        client: async () => {
          const client = await options.client();
          await assertion.onUse(client);
          return client;
        },
      });
    const presence = set(bucket, this.#presence);
    const retained = set(companion, this.#retained);
    const route = (key: string) => (key.startsWith(POSITION_KEY_PREFIX) ? retained : presence);
    this.shared = {
      put: (key, member, value, ttlMs) => route(key).put(key, member, value, ttlMs),
      touch: (key, member, ttlMs) => route(key).touch(key, member, ttlMs),
      drop: (key, member) => route(key).drop(key, member),
      entries: (key) => route(key).entries(key),
    };
  }

  onDial(client: NatsClient): Promise<void> {
    return this.#presence.onDial(client);
  }

  onReconnect(client: NatsClient, failed: (error: unknown) => void): void {
    this.#retained.onReconnect(client, failed);
    this.#presence.onReconnect(client, failed);
  }
}

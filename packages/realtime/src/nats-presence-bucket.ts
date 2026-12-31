// NATS provisions only the KV buckets each role uses. Retained reads revalidate configuration:
// a live stream edit must fail explicitly rather than look like an expired position.

import { renderFixShellArg } from '@ultimat3/core';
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

  constructor(options: NatsBucketOptions) {
    const { bucket, presenceTtlMs } = options;
    assertBucket(bucket);
    const companion = options.retainedBucket ?? `${bucket}_retained`;
    assertBucketName(companion, true, bucket);
    if (companion === bucket) {
      throw new TransportProtocolError({
        transport: 'nats',
        stage: 'retained bucket',
        detail: `presence and channel positions cannot share bucket ${bucket}`,
        fix: `export NATS_RETAINED_KV_BUCKET=${renderFixShellArg(`${bucket}_retained`, 'channel_positions_retained')}   # verify this bucket is unused; set it on every position reader and writer`,
      });
    }
    this.#presence = new BucketAssertion(
      (client) => ensureKvBucket(client, bucket, presenceTtlMs),
      options.when === 'first-use',
    );
    const set = (name: string, retained = false) =>
      new NatsKvSet({
        ...options,
        bucket: name,
        client: async () => {
          const client = await options.client();
          if (retained) await ensureRetainedKvBucket(client, name, POSITION_RETENTION_MS);
          else await this.#presence.onUse(client);
          return client;
        },
      });
    const presence = set(bucket);
    const retained = set(companion, true);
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
    this.#presence.onReconnect(client, failed);
  }
}

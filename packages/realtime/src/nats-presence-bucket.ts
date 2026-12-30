// Assert each KV bucket once per connection generation, without making core-only roles need KV.
import { TransportProtocolError } from './errors';
import type { NatsClient } from './nats-client';
import { ensureKvMaxAgeMs } from './nats-jetstream';

interface NatsBucketOptions {
  readonly bucket: string;
  readonly ttlMs: number;
  readonly when: 'dial' | 'first-use';
  readonly minimumAgeMs?: number;
}

export class NatsBucket {
  readonly #options: NatsBucketOptions;
  readonly #assertions = new WeakMap<NatsClient, Promise<number>>();

  constructor(options: NatsBucketOptions) {
    this.#options = options;
  }

  async onDial(client: NatsClient): Promise<void> {
    if (this.#options.when === 'dial') await this.onUse(client);
  }

  async onUse(client: NatsClient): Promise<number> {
    for (;;) {
      const assertion = this.#assertions.get(client) ?? this.#start(client);
      const age = await assertion;
      // A reconnect during INFO may have invalidated this result on the same client object.
      if (this.#assertions.get(client) === assertion) return age;
    }
  }

  onReconnect(client: NatsClient, failed: (error: unknown) => void): void {
    this.#assertions.delete(client);
    if (this.#options.when === 'dial') void this.onUse(client).catch(failed);
  }

  #start(client: NatsClient): Promise<number> {
    const assertion = this.#assert(client).catch((error: unknown) => {
      if (this.#assertions.get(client) === assertion) this.#assertions.delete(client);
      throw error;
    });
    this.#assertions.set(client, assertion);
    return assertion;
  }

  async #assert(client: NatsClient): Promise<number> {
    const { bucket, ttlMs, minimumAgeMs } = this.#options;
    const age = await ensureKvMaxAgeMs(client, bucket, ttlMs);
    if (minimumAgeMs !== undefined && age < minimumAgeMs) {
      throw new TransportProtocolError({
        transport: 'nats',
        stage: 'jetstream',
        detail: `retained bucket ${bucket} has a maximum age of ${age} ms, below ${minimumAgeMs} ms`,
        fix: `nats stream edit KV_${bucket} --max-age ${minimumAgeMs}ms`,
      });
    }
    return age;
  }
}

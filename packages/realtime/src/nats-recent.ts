// Single responsibility: what a stream's configuration said, good for a second. A write asks for it
// before it goes out, and asked each time it was half of what 1,000 presence writes a second cost the
// server: `STREAM.INFO` is a call of JetStream's management API, and no cheaper than the write.

import type { Clock } from '@ultimat3/core';
import type { NatsClient } from './nats-client';

/** How late an edit of the stream may be noticed by a process that wrote just before it. */
export const STREAM_ANSWER_MS = 1_000;

/** One question about a stream, asked at most once a second of each client, whoever wants to know. */
export class RecentAnswer<T> {
  readonly #held = new WeakMap<NatsClient, { readonly at: number; readonly said: Promise<T> }>();
  readonly #clock: Clock;
  readonly #ask: (client: NatsClient) => Promise<T>;

  constructor(clock: Clock, ask: (client: NatsClient) => Promise<T>) {
    this.#clock = clock;
    this.#ask = ask;
  }

  /** `serves` turns down an answer its caller would refuse something by: that one is asked for anew. */
  async get(client: NatsClient, serves: (said: T) => boolean = () => true): Promise<T> {
    const held = this.#held.get(client);
    if (held !== undefined && this.#clock.monotonic() - held.at < STREAM_ANSWER_MS) {
      const said = await held.said;
      if (serves(said)) return said;
      // Whoever turned it down first has asked anew, since this call came: that answer is as fresh as its own.
      const next = this.#held.get(client);
      if (next !== undefined && next !== held) return await next.said;
    }
    return await this.#fresh(client);
  }

  #fresh(client: NatsClient): Promise<T> {
    const held = { at: this.#clock.monotonic(), said: this.#ask(client) };
    this.#held.set(client, held);
    // No answer is not one to keep. Its caller hears of it through the promise they were handed.
    held.said.catch(() => {
      if (this.#held.get(client) === held) this.#held.delete(client);
    });
    return held.said;
  }
}

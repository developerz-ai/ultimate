// Single responsibility: a `NatsTransport`'s own re-dial loop — the first dial of a process that
// does not wait for the bus, and the replacement of a client the library gave up on. One loop
// however many callers ask, bounded by our backoff between attempts, cut short by `close()`.

import { renderThrowable } from '@ultimat3/core';
import type { NatsClient } from './nats-client';
import type { Scheduler } from './thundering-herd';

export interface NatsRedialDeps {
  /** One dial, shared with every other caller racing it. */
  readonly dial: () => Promise<NatsClient>;
  /** True once the loop has nothing left to do: a client is held, or the transport is closed. */
  readonly done: () => boolean;
  readonly closed: () => boolean;
  /** A dial landed: re-bind, report, announce. Never awaited. */
  readonly landed: (client: NatsClient) => void;
  /** A dial was refused; the loop waits `delay(attempt)` and tries again. */
  readonly refused: (error: unknown) => void;
  readonly delay: (attempt: number) => number;
  readonly schedule: Scheduler;
}

export class NatsRedial {
  readonly #deps: NatsRedialDeps;
  #attempt: number | undefined;
  #loop: Promise<void> | undefined;
  #lastFailure: string | undefined;
  #wake: (() => void) | undefined;

  constructor(deps: NatsRedialDeps) {
    this.#deps = deps;
  }

  /** The attempt in flight while no client is held and one is being dialled; else undefined. */
  get attempt(): number | undefined {
    return this.#attempt;
  }

  /** The last attempt's own refusal, for the cause of a `connect({ withinMs })` that gave up. */
  get lastFailure(): string | undefined {
    return this.#lastFailure;
  }

  /**
   * Dial until a client is up or the transport is closed. A long outage costs one dial per
   * backoff interval (capped at the policy's `max`), never a spin.
   */
  run(): Promise<void> {
    this.#loop ??= this.#untilUp();
    return this.#loop;
  }

  /** Ends a backoff wait at once, so a closed transport never holds a timer for `max`. */
  wake(): void {
    this.#wake?.();
  }

  async #untilUp(): Promise<void> {
    const deps = this.#deps;
    try {
      for (let attempt = 1; !deps.done(); attempt += 1) {
        this.#attempt = attempt;
        try {
          const client = await deps.dial();
          this.#lastFailure = undefined;
          deps.landed(client);
        } catch (error) {
          if (deps.closed()) return;
          this.#lastFailure = renderThrowable(error);
          deps.refused(error);
          await this.#pause(deps.delay(attempt));
        }
      }
    } finally {
      // Both, HERE, in the loop's own last synchronous step — never in a reaction to its promise.
      // A reaction runs a microtask later, and a client lost in that gap was handed the finished
      // loop back: nothing dialled again and its subscriptions stayed orphaned.
      this.#attempt = undefined;
      this.#loop = undefined;
    }
  }

  #pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        cancel();
        this.#wake = undefined;
        resolve();
      };
      const cancel = this.#deps.schedule(done, ms);
      this.#wake = done;
    });
  }
}

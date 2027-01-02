// Whose allowance a request to `POST /mcp` spends, once its token is somebody's: it pays for everything it
// sends, off its own and off nobody else's. Who is asked that far is `transport-http-door.ts`.

import type { Actor, Clock, ErrorAudience } from '@ultimat3/core';
import type { Bucket, RateLimitDecision, RateLimitStore } from '@ultimat3/http';
import { rateLimitHeaders } from '@ultimat3/http';
import type { McpVerbClass } from './registry';
import { throttled } from './transport-http-answers';

export interface MeterInput {
  /**
   * What every key of this endpoint opens with. Two endpoints may count in one store, and each has numbers
   * of its own: `/mcp` is `mcp`, and any other names its path.
   */
  readonly scope: string;
  readonly store: RateLimitStore;
  readonly clock: Clock;
  readonly audience: ErrorAudience;
}

/** `answer`, and on it what is left of the allowance it was charged to. */
type Charge = (answer: Response) => Response;

export const chargeOf =
  (decision: RateLimitDecision, nowMs: number): Charge =>
  (answer) => {
    for (const [name, value] of Object.entries(rateLimitHeaders(decision, nowMs))) {
      answer.headers.set(name, value);
    }
    return answer;
  };

export interface Spent {
  readonly charge: Charge;
  /** The 429, where this one did not fit. */
  readonly refused: Response | undefined;
}

/** What one caller may send, by class. */
export function callerMeter(
  { scope, store, clock, audience }: MeterInput,
  buckets: Readonly<Record<McpVerbClass, Bucket>>,
) {
  const spend = async (actor: Actor, verbClass: McpVerbClass): Promise<Spent> => {
    const bucket = buckets[verbClass];
    const nowMs = clock.now().getTime();
    // `<route>|<subject>`, the shape `@ultimat3/http`'s own keys take, spelled here rather than
    // borrowed: that package's key builder answers "actor, else org, else the connection address", a
    // precedence with nothing to decide where there is ALWAYS an actor. The route half carries the
    // CLASS because `read` and `write` are two allowances, and charging both to one key would let a
    // handshake burst close the writes behind it.
    // A person's token is refused here, and their id may be an agent's too: it is not charged for that.
    const whose = actor.kind === 'agent' ? 'actor' : 'not-agent';
    const key = `${scope}:${verbClass}|${whose}:${actor.id}`;
    const decision = await store.take(key, bucket, 1, nowMs);
    const charge = chargeOf(decision, nowMs);
    return {
      charge,
      refused: decision.allowed
        ? undefined
        : charge(throttled(verbClass, bucket.capacity, decision.retryAfterSeconds, audience)),
    };
  };
  return {
    spend,
    /** `answer` to a request that is refused before its class is known: a read, or that one's 429. */
    async refusing(actor: Actor, answer: Response): Promise<Response> {
      const { charge, refused } = await spend(actor, 'read');
      return refused ?? charge(answer);
    },
  };
}

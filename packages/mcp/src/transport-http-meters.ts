// Whose allowance a request to `POST /mcp` spends. A caller whose token resolves pays for everything it
// sends, off its own. What nobody signed is held by where it came from, and by nothing else: an office and
// a hosted client are one address to many callers, and they do not refuse each other.

import type { Actor, Clock, ErrorAudience } from '@ultimat3/core';
import { addressNetwork } from '@ultimat3/core';
import type { Bucket, RateLimitDecision, RateLimitStore } from '@ultimat3/http';
import { rateLimitHeaders } from '@ultimat3/http';
import type { McpVerbClass } from './registry';
import { throttled } from './transport-http-answers';

interface MeterInput {
  readonly store: RateLimitStore;
  readonly clock: Clock;
  readonly audience: ErrorAudience;
}

/** `answer`, and on it what is left of the allowance it was charged to. */
type Charge = (answer: Response) => Response;

const chargeOf =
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
  { store, clock, audience }: MeterInput,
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
    const key = `mcp:${verbClass}|actor:${actor.id}`;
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

/** Tokens held by `failureMeter` as known, the last used ones: about a megabyte. */
const KNOWN_TOKENS = 10_000;

/**
 * The failures of one address. Past its allowance it is refused before the credential store is asked, a
 * right guess like a wrong one, so the answer says nothing about the token.
 *
 * A token that has worked from there is no guess, as a device that signed in before is none to OWASP's
 * device cookies. It is not refused for its neighbours' failures. And the call that finds it over is no
 * failure: access tokens run out every hour, and the callers of one hosted client would close their
 * address by that alone, to each other's fresh ones. It is let past this door and through no other: it is
 * resolved on every call, and known no more once it is refused. Of each a digest is held, in this
 * process: another replica asks the address, until it has seen the token itself.
 */
export function failureMeter({ store, clock, audience }: MeterInput, bucket: Bucket) {
  // The NETWORK, as `@ultimat3/http`'s limiter keys it: one IPv6 host holds a /64, and keying the full
  // address handed it ~2^64 allowances of guesses.
  const keyOf = (address: string): string => `mcp:unauthenticated|ip:${addressNetwork(address)}`;
  const refusal = (retryAfterSeconds: number): Response =>
    throttled('unauthenticated', bucket.capacity, retryAfterSeconds, audience);

  /** The longest unused first, as a `Set` keeps the order its members were added in. */
  const known = new Set<string>();
  const knownAs = (address: string, token: string): string =>
    `${addressNetwork(address)}|${new Bun.CryptoHasher('sha256').update(token).digest('base64url')}`;

  return {
    /** The 429 of an address with no failure left, or `undefined`: carry on. */
    async refusing(
      address: string | undefined,
      token: string | null,
    ): Promise<Response | undefined> {
      if (address === undefined) return undefined;
      if (token !== null && known.has(knownAs(address, token))) return undefined;
      // READ ONLY: a write here would be a Postgres upsert on the first call of every agent.
      const peek = await store.peek(keyOf(address), bucket, clock.now().getTime());
      return peek.remaining >= 1 ? undefined : refusal(peek.retryAfterSeconds);
    },
    /** One failure, or `undefined`: no address to charge it to, or a known token that is over. */
    async spend(address: string | undefined, token: string | null): Promise<Spent | undefined> {
      if (address === undefined) return undefined;
      if (token !== null && known.delete(knownAs(address, token))) return undefined;
      const nowMs = clock.now().getTime();
      const decision = await store.take(keyOf(address), bucket, 1, nowMs);
      const charge = chargeOf(decision, nowMs);
      return {
        charge,
        refused: decision.allowed ? undefined : charge(refusal(decision.retryAfterSeconds)),
      };
    },
    /** `token` resolved to a caller, from here. */
    worked(address: string | undefined, token: string): void {
      if (address === undefined) return;
      const key = knownAs(address, token);
      known.delete(key);
      known.add(key);
      if (known.size <= KNOWN_TOKENS) return;
      for (const oldest of known) {
        known.delete(oldest);
        break;
      }
    },
  };
}

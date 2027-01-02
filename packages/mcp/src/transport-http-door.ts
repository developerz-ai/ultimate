// Who is let in to `POST /mcp`, before it costs anything: a token looked up, a body read, an event told. A
// token this process knows is held by how much it sends. Everybody else stands in the line of their
// address, where no more are looked up at once than it has failures left, and an address with none left is
// told so from memory. So a flood costs next to nothing, and nobody whose token works pays for a neighbour.

import { addressNetwork } from '@ultimat3/core';
import type { Bucket, RateLimitDecision } from '@ultimat3/http';
import { memoryRateLimitStore, metBeforeWork, outageFix } from '@ultimat3/http';
import { throttled } from './transport-http-answers';
import { chargeOf, type MeterInput } from './transport-http-meters';

/** The answer of a request that is not let in, and what the audit hears of it. */
export interface TurnedAway {
  readonly answer: Response;
  /** `none`: one more of a flood whose first was heard, or a caller that is known and too fast. */
  readonly event: 'refused' | 'throttled' | 'none';
}

/** A request whose token may be looked up. What became of it is told once, by one of the three. */
export interface Place {
  /** The token is somebody's. */
  worked(): void;
  /** It is nobody's: `answer`, or the 429 where its address has no failure left. */
  failed(answer: Response): Promise<TurnedAway>;
  /** The look-up threw `error`, which is handed back to be thrown. */
  broke(error: unknown): Promise<unknown>;
}

/** Where the caller is: as the host resolved it, `null` where that is nowhere, `undefined` unsaid. */
type Address = string | null | undefined;

/** Those being looked up from one address, and those who wait until one of them is done. */
interface Line {
  looking: number;
  /** Everybody in here, waiting or not: at none the line is gone. */
  inside: number;
  readonly waiting: { readonly go: () => void; readonly fail: (error: unknown) => void }[];
}

/** Past these an address's next one is told to come back in a second. */
const MAX_WAITING = 1_000;
/** Tokens held as known, and addresses as closed, the last used ones: about a megabyte each. */
const MAX_KEPT = 10_000;

/** An address nobody can tell, and the loopback one a stranger claims: all of them are one. */
const NOWHERE = '::';

const trim = (kept: Map<string, unknown> | Set<string>): void => {
  if (kept.size <= MAX_KEPT) return;
  for (const oldest of kept.keys()) {
    kept.delete(oldest);
    return;
  }
};

/**
 * `failures` is one address's, in the store every replica counts in. `perToken` is this process's alone,
 * and several times what a caller may send in all: it is no allowance, and only who is refused over and
 * over meets it.
 */
export function mcpDoor(
  { store, clock, audience, scope }: MeterInput,
  failures: Bucket,
  perToken: Bucket,
) {
  const nowMs = (): number => clock.now().getTime();

  // ---- an address with no failure left
  const closed = new Map<string, { readonly untilMs: number; readonly forMs: number }>();

  const full = (untilMs: number, event: TurnedAway['event']): TurnedAway => {
    const now = nowMs();
    const retryAfterSeconds = Math.max(1, Math.ceil((untilMs - now) / 1000));
    const spent: RateLimitDecision = {
      allowed: false,
      limit: failures.capacity,
      remaining: 0,
      resetAtMs: untilMs,
      retryAfterSeconds,
    };
    const answer = throttled('unauthenticated', failures.capacity, retryAfterSeconds, audience);
    return { answer: chargeOf(spent, now)(answer), event };
  };

  /** From memory: a bucket is never fuller before the time it gave. */
  const stillClosed = (key: string): TurnedAway | undefined => {
    const shut = closed.get(key);
    if (shut === undefined) return undefined;
    const left = shut.untilMs - nowMs();
    // Longer than it was closed for is a clock that stepped back.
    if (left > 0 && left <= shut.forMs) return full(shut.untilMs, 'none');
    closed.delete(key);
    return undefined;
  };

  const close = (key: string, line: Line, retryAfterSeconds: number): TurnedAway => {
    // Those who wait find it closed, without a question to the store.
    for (const one of line.waiting.splice(0)) one.go();
    const already = stillClosed(key);
    if (already !== undefined) return already;
    const forMs = retryAfterSeconds * 1000;
    const untilMs = nowMs() + forMs;
    closed.set(key, { untilMs, forMs });
    trim(closed);
    return full(untilMs, 'throttled');
  };

  // ---- the line of an address
  const lines = new Map<string, Line>();

  const out = (key: string, line: Line): void => {
    line.inside -= 1;
    if (line.inside === 0) lines.delete(key);
  };

  /** What one of them met that each of the others would meet too, one after the other. */
  const failAll = (line: Line, error: unknown): void => {
    for (const one of line.waiting.splice(0)) one.fail(error);
  };

  const leave = (key: string, line: Line): void => {
    line.looking -= 1;
    line.waiting.shift()?.go();
    out(key, line);
  };

  /**
   * The line, once this one may look: no more than the address has failures left, so a burst of guesses is
   * held to the same number as a walk of them. Its place is taken BEFORE the store is asked: whoever was in
   * front is either still counted here or already in what the store says. One that finds the rest taken
   * waits, and is not refused: the others may all be right, as in an office where the day begins.
   *
   * Held PER REPLICA. What is spent is one number for all of them, and what is being looked up is not: with
   * one failure left, two replicas may each look up one token before either is charged. So N replicas look
   * up at most N times the allowance, and then the store says closed to all. That is accepted: the limit
   * bounds work, for tokens nobody can guess, and a place held in the store would need one to be given back,
   * which `RateLimitStore`, written by apps too, has no way to do.
   */
  const standIn = async (key: string): Promise<Line | TurnedAway> => {
    const line = lines.get(key) ?? { looking: 0, inside: 0, waiting: [] };
    lines.set(key, line);
    line.inside += 1;
    let isIn = false;
    try {
      for (;;) {
        const shut = stillClosed(key);
        if (shut !== undefined) return shut;
        if (line.looking < failures.capacity) {
          line.looking += 1;
          const place = line.looking;
          const left = await store.peek(key, failures, nowMs()).catch((error: unknown) => {
            line.looking -= 1;
            // Of any kind: the store was asked about the address, and not about this one's token.
            failAll(line, error);
            throw error;
          });
          if (left.remaining >= place) {
            isIn = true;
            return line;
          }
          line.looking -= 1;
          if (left.remaining < 1) return close(key, line, left.retryAfterSeconds);
          // The ones in front are all done by now: there is nobody to wait for.
          if (line.looking === 0) continue;
        }
        if (line.waiting.length >= MAX_WAITING) return full(nowMs() + 1000, 'none');
        await new Promise<void>((go, fail) => line.waiting.push({ go, fail }));
      }
    } finally {
      if (!isIn) out(key, line);
    }
  };

  /** One failure of the address, by one that stands in its line: `answer`, or the 429. */
  const charge = async (key: string, line: Line, answer: Response): Promise<TurnedAway> => {
    try {
      const now = nowMs();
      const decision = await store.take(key, failures, 1, now);
      if (!decision.allowed) return close(key, line, decision.retryAfterSeconds);
      return { answer: chargeOf(decision, now)(answer), event: 'refused' };
    } finally {
      leave(key, line);
    }
  };

  // ---- the tokens that have worked
  /**
   * `<network>|<digest>`, the longest unused first. A token that has worked from an address is no guess, as
   * a device that signed in before is none to OWASP's device cookies: it stands in no line. It is let past
   * this door and through no other: it is resolved on every call, and known no more once that fails.
   */
  const known = new Set<string>();
  const sent = memoryRateLimitStore();

  const knownPlace = async (id: string, digest: string): Promise<Place | TurnedAway> => {
    const now = nowMs();
    const decision = await sent.take(digest, perToken, 1, now);
    if (!decision.allowed) {
      const answer = throttled('token', decision.limit, decision.retryAfterSeconds, audience);
      return { answer: chargeOf(decision, now)(answer), event: 'none' };
    }
    return {
      worked: () => {
        known.delete(id);
        known.add(id);
      },
      // It ran out, which is no failure of the address: access tokens do every hour, and the callers of one
      // hosted client would close it to each other's fresh ones.
      failed: async (answer) => {
        known.delete(id);
        return { answer, event: 'refused' };
      },
      broke: async (error) => error,
    };
  };

  const networkOf = (address: string | null): string => addressNetwork(address ?? NOWHERE);

  return {
    /** A request that has nothing to look up: no token, or a browser page that is not this app's. */
    async refuse(
      why: 'no-token' | 'foreign-origin',
      address: Address,
      answer: Response,
    ): Promise<TurnedAway> {
      if (address === undefined) return { answer, event: 'refused' };
      // An allowance of its own: any page a person opens can send those, and would close the office to
      // everybody's next token.
      const of = why === 'no-token' ? 'unauthenticated' : 'foreign-origin';
      const key = `${scope}:${of}|ip:${networkOf(address)}`;
      const line = await standIn(key);
      return 'answer' in line ? line : charge(key, line, answer);
    },

    async admit(address: Address, token: string): Promise<Place | TurnedAway> {
      const digest = new Bun.CryptoHasher('sha256').update(token).digest('base64url');
      const network = address === undefined ? '' : networkOf(address);
      const id = `${network}|${digest}`;
      if (known.has(id)) return knownPlace(id, digest);
      const worked = (): void => {
        known.add(id);
        trim(known);
      };
      if (address === undefined) {
        const failed = async (answer: Response): Promise<TurnedAway> => ({
          answer,
          event: 'refused',
        });
        return { worked, failed, broke: async (error) => error };
      }
      const key = `${scope}:unauthenticated|ip:${network}`;
      const line = await standIn(key);
      if ('answer' in line) return line;
      return {
        worked: () => {
          worked();
          leave(key, line);
        },
        failed: (answer) => charge(key, line, answer),
        broke: async (error) => {
          // The database is away: those who wait would each meet it, one after the other.
          if (outageFix(metBeforeWork(error)) !== undefined) {
            failAll(line, error);
            leave(key, line);
            return error;
          }
          // Else it may be the token that breaks it, and then it is a guess like any other. Where that cannot
          // be counted either, `error` is still the one to tell.
          await charge(key, line, new Response()).catch(() => undefined);
          return error;
        },
      };
    },
  };
}

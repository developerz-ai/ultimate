// Token-bucket rate limiting. The store is an interface so the same limiter runs in-memory in
// dev/tests and against a shared tier in a multi-replica deployment — named as `rateLimitStore` in
// `apps/<app>/runtime.ts`, and refused at boot when its scope cannot keep the app's declaration;
// the bucket maths lives here so every driver agrees on the numbers.
import { addressNetwork, type Clock, liveClock } from '@ultimat3/core';
import { httpCountInvalid } from './errors';
import { RATE_LIMIT_CLOCK_SLACK_MS } from './rate-limit-clock';
import { DEFAULT_RATE_LIMIT } from './rate-limit-config';
import { rateLimited, rateLimitNotShared } from './rate-limit-errors';
import { rateLimitHeaders } from './rate-limit-headers';
import { type RateLimitPeek, rateLimitPeek, refilledTokens } from './rate-limit-peek';

/**
 * Where a limiter's counters live. A store says which it provides; `RateLimitConfig` says which
 * the deployment requires, and the two are checked against each other once, at boot.
 */
export type RateLimitScope = 'process' | 'shared';

export interface Bucket {
  /** Burst size. */
  readonly capacity: number;
  readonly refillPerSecond: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetAtMs: number;
  readonly retryAfterSeconds: number;
}

export interface RateLimitStore {
  /** Declared, never inferred: a driver knows where its counters live; nothing else does. */
  readonly scope: RateLimitScope;
  take(key: string, bucket: Bucket, cost: number, nowMs: number): Promise<RateLimitDecision>;
  /**
   * What `key` holds NOW, refill applied — READ ONLY: no write, no row, no entry created. A key
   * never taken is full. Required, because the `auth` stage asks it on every request to a required
   * route, and a zero-cost `take` there was a Postgres upsert on every signed-in page.
   */
  peek(key: string, bucket: Bucket, nowMs: number): Promise<RateLimitPeek>;
  reset(key: string): Promise<void>;
}

export interface RateLimitConfig {
  readonly enabled: boolean;
  /** Named buckets; a route selects one via `meta.rateLimit`. `default` is required. */
  readonly buckets: Readonly<Record<string, Bucket>>;
  readonly defaultBucket: string;
  /**
   * The bucket a whole TENANT spends, beside — never instead of — the caller's own, or `null` for
   * an app with no per-tenant allowance.
   *
   * `null` by default because no number is defensible without being told: one tenant is a person
   * and the next is five thousand seats, so a framework-chosen allowance would throttle a real
   * deployment on the day it installed the framework (axiom 8). It is still the one knob that
   * answers the failure it exists for — `rateLimitKey` was `actor > org > ip`, EXCLUSIVE, so an
   * authenticated request never touched an org bucket at all: a tenant with 8,000 seats whose
   * integration entered a retry loop spent 8,000 per-actor bursts against one shared pool, every
   * one of them under its own limit, and nothing an operator could set would have refused it.
   */
  readonly tenantBucket: string | null;
  /**
   * What this deployment requires of the store. `'shared'` says these numbers are the whole
   * fleet's allowance, and a per-process store then refuses to boot — because N replicas each
   * holding their own counters enforce N × every number here, silently and only in production.
   */
  readonly scope: RateLimitScope;
}

interface BucketState {
  tokens: number;
  lastMs: number;
  /**
   * The instant this entry becomes indistinguishable from a missing one: a bucket back at
   * capacity answers exactly as a first-ever request does. `Infinity` for a bucket that never
   * refills — only the cap can forget that one.
   */
  forgetAtMs: number;
}

const forgetAt = (state: BucketState, bucket: Bucket, nowMs: number): number => {
  const toFull = bucket.capacity - state.tokens;
  if (toFull <= 0) return nowMs;
  if (bucket.refillPerSecond <= 0) return Number.POSITIVE_INFINITY;
  return nowMs + Math.ceil((toFull / bucket.refillPerSecond) * 1000);
};

/**
 * The numbers a caller is owed, given what the bucket holds AFTER the take. Exported because a
 * store that keeps its counters in Postgres does the refill and the spend in SQL and has nothing
 * left to compute them with — and two drivers deriving `retryAfterSeconds` separately is two
 * answers to "when may I come back", one of which is wrong. `allowed` is passed rather than
 * inferred: `tokens` alone cannot tell a spend that landed at 0.5 from a refusal with 0.5 left.
 */
export const rateLimitDecision = (
  bucket: Bucket,
  tokens: number,
  cost: number,
  allowed: boolean,
  nowMs: number,
): RateLimitDecision => {
  const deficit = allowed ? bucket.capacity - tokens : cost - tokens;
  // A bucket that never refills would give an infinite reset; clamp to a day so the
  // Retry-After header stays a number a client can act on.
  const secondsToRefill =
    bucket.refillPerSecond > 0 ? Math.min(86_400, deficit / bucket.refillPerSecond) : 86_400;
  return {
    allowed,
    limit: bucket.capacity,
    remaining: Math.floor(tokens),
    resetAtMs: nowMs + Math.ceil(secondsToRefill * 1000),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(secondsToRefill)),
  };
};

const decide = (
  state: BucketState,
  bucket: Bucket,
  cost: number,
  nowMs: number,
): RateLimitDecision => {
  const tokens = refilledTokens(bucket, state.tokens, state.lastMs, nowMs);
  // Forward only, as Postgres's `greatest` and Redis's `math.max(last, now)`: a clock that stepped
  // back and wrote its earlier instant here credited the same seconds twice. One that stepped back
  // for good starts over from where it is now.
  const steppedBack = state.lastMs - nowMs > RATE_LIMIT_CLOCK_SLACK_MS;
  state.lastMs = steppedBack ? nowMs : Math.max(state.lastMs, nowMs);
  const allowed = tokens >= cost;
  state.tokens = allowed ? tokens - cost : tokens;
  // From the refill's own instant, not the backward `nowMs`: earlier would forget a spent bucket
  // before it refilled, and a forgotten bucket answers full.
  state.forgetAtMs = forgetAt(state, bucket, state.lastMs);
  return rateLimitDecision(bucket, state.tokens, cost, allowed, nowMs);
};

/**
 * Hard bound on tracked keys. A key is `route|subject`, so one subject throttled on N routes is
 * N entries — a higher natural cardinality than an identity table, which is why this cap is
 * larger than `@ultimat3/auth`'s. At ~200 bytes an entry that is a few megabytes, held.
 */
export const DEFAULT_MAX_RATE_LIMIT_KEYS = 20_000;

/** An idle store still sweeps this often, so a burst's state does not sit until the next one. */
const SWEEP_EVERY_MS = 60_000;

export interface MemoryRateLimitStore extends RateLimitStore {
  /** Entries tracked right now — the bound, observable. */
  readonly size: number;
}

/** A whole positive count, or the config refusal that names it. */
const assertFiniteKeyCap = (option: string, value: number): number => {
  if (Number.isSafeInteger(value) && value >= 1) return value;
  throw httpCountInvalid(
    `rate limit store ${option}`,
    value,
    'a whole number of at least 1',
    `maxKeys: ${DEFAULT_MAX_RATE_LIMIT_KEYS}`,
  );
};

/**
 * Default driver: correct for one process, which is exactly dev and tests.
 *
 * Bounded, because the key falls back to the connection address: a scan rotating through
 * IPv6 /64s (one key each since v31, core's `addressNetwork`) mints a fresh key per prefix, and an
 * unbounded map turns that into an OOM. Two
 * rules keep it flat. A refilled bucket is *forgotten*, not evicted — it answers exactly as a
 * missing one, so dropping it costs nothing and a scanner's one-request buckets qualify within
 * a second. Only if that is not enough does the cap evict live state, and then the entries
 * closest to full go first: throwing away a spent bucket is what would hand the scanner a free
 * reset, so the most-throttled key is the last one to go.
 */
export const memoryRateLimitStore = (
  options: { readonly maxKeys?: number | undefined } = {},
): MemoryRateLimitStore => {
  // Screened, not clamped. `Math.max(1, Math.floor(x))` was the guard, and `Math.floor(NaN)` is
  // `NaN`: `buckets.size > maxKeys` in `take` is then false so the sweep never runs, and
  // `buckets.size <= maxKeys` in the sweep is false so it would evict nothing if it did. The cap
  // is the only thing between a rotating-address scan and this process's memory, and the keys are
  // addresses the caller chooses — a clamp that quietly answers `NaN` removes it.
  const maxKeys = assertFiniteKeyCap('maxKeys', options.maxKeys ?? DEFAULT_MAX_RATE_LIMIT_KEYS);
  const evictTo = Math.max(1, Math.floor(maxKeys * 0.9));
  const buckets = new Map<string, BucketState>();
  let lastSweepMs = Number.NEGATIVE_INFINITY;

  const sweep = (nowMs: number): void => {
    lastSweepMs = nowMs;
    for (const [key, state] of buckets) {
      if (state.forgetAtMs <= nowMs) buckets.delete(key);
    }
    if (buckets.size <= maxKeys) return;
    // Batched down to `evictTo` so this sort is paid once per 10% of the cap, not per request.
    const nearestFull = [...buckets.entries()].sort((a, b) => a[1].forgetAtMs - b[1].forgetAtMs);
    for (const [key] of nearestFull) {
      if (buckets.size <= evictTo) break;
      buckets.delete(key);
    }
  };

  return {
    scope: 'process',
    get size() {
      return buckets.size;
    },
    take(key, bucket, cost, nowMs) {
      const state = buckets.get(key) ?? {
        tokens: bucket.capacity,
        lastMs: nowMs,
        forgetAtMs: nowMs,
      };
      buckets.set(key, state);
      const decision = decide(state, bucket, cost, nowMs);
      if (buckets.size > maxKeys || nowMs - lastSweepMs >= SWEEP_EVERY_MS) sweep(nowMs);
      return Promise.resolve(decision);
    },
    peek(key, bucket, nowMs) {
      const state = buckets.get(key);
      const tokens =
        state === undefined
          ? bucket.capacity
          : refilledTokens(bucket, state.tokens, state.lastMs, nowMs);
      return Promise.resolve(rateLimitPeek(bucket, tokens));
    },
    reset(key) {
      buckets.delete(key);
      return Promise.resolve();
    },
  };
};

export interface RateLimitKeyParts {
  readonly actorId: string | null;
  readonly orgId: string | null;
  readonly ip: string | null;
  readonly routeName: string;
  /**
   * The subject when there is no actor, no org AND no address. Defaults to `ip:unknown` — every
   * such request shares it, which is what the pipeline has always done. A caller that can name a
   * narrower population (a job run nobody attributed) passes its own, so it does not share one
   * bucket with every anonymous request whose address could not be read.
   */
  readonly unattributed?: string | undefined;
}

/**
 * The namespace the tenant allowance is counted in. Deliberately NOT the route name the caller's
 * own key carries: a per-route tenant bucket would give one org its whole allowance once per
 * route, which is not a tenant cap at all — it is the same number multiplied by the route table.
 */
export const TENANT_SCOPE = 'tenant';

/** One key and the bucket it is spent from. A request spends a LIST of these, never one. */
export interface RateLimitSpend {
  readonly key: string;
  /** A name resolved against `config.rateLimit.buckets` by the limiter, never a `Bucket`. */
  readonly bucket: string;
}

/**
 * Every bucket one request spends, in the order it spends them.
 *
 * The CALLER's key first — actor > org > ip, so an authenticated actor gets its own bucket and an
 * anonymous request falls back to the connection address — and then, when the app declared a
 * tenant bucket and this caller has an org, that org's own key.
 *
 * The second entry is the finding this function was rewritten for. The precedence used to be
 * EXCLUSIVE: `orgId` was consulted only when `actorId` was null, which `actorView` makes
 * unreachable for every authenticated request, so no request ever touched an org bucket. A tenant
 * with 8,000 seats therefore had 8,000 × the per-actor burst against one shared connection pool,
 * with every individual bucket comfortably inside its limit.
 *
 * The caller's key is spent FIRST so a single hostile actor is refused by its own allowance before
 * it can spend its tenant's — and, because the stage stops at the first refusal, a throttled
 * caller costs the tenant nothing.
 */
export const rateLimitSpends = (
  parts: RateLimitKeyParts,
  // `route: null` — the route's own limit is spent by its handler (`RouteMeta.rateLimitedBy`), so
  // the caller key is not spent here at all; only the tenant allowance is.
  buckets: { readonly route: string | null; readonly tenant: string | null },
): readonly RateLimitSpend[] => {
  const subject =
    parts.actorId !== null
      ? `actor:${parts.actorId}`
      : parts.orgId !== null
        ? `org:${parts.orgId}`
        : parts.ip !== null
          ? `ip:${addressNetwork(parts.ip)}`
          : (parts.unattributed ?? 'ip:unknown');
  const spends: RateLimitSpend[] =
    buckets.route === null ? [] : [{ key: `${parts.routeName}|${subject}`, bucket: buckets.route }];
  if (buckets.tenant !== null && parts.orgId !== null) {
    spends.push({ key: `${TENANT_SCOPE}|org:${parts.orgId}`, bucket: buckets.tenant });
  }
  return spends;
};

export interface RateLimiter {
  /** The store's scope, carried up so the boot check has one thing to read. */
  readonly scope: RateLimitScope;
  /**
   * The table this limiter resolves a bucket NAME against. Declared, never inferred — the same
   * rule as `RateLimitStore.scope` and `@ultimat3/auth`'s `AuthLimiter.policy`, and for the same
   * reason: `rateLimiter` closes over its config, so nothing outside can see which buckets
   * it actually holds. `httpPipeline` compares this against the buckets the ROUTES declare, and
   * an unknown name is refused instead of falling through `bucketFor` to `default`.
   *
   * Optional only so an existing external implementation still type-checks; an absent table
   * cannot be checked, so it is refused exactly as a wrong one is.
   */
  readonly buckets?: Readonly<Record<string, Bucket>> | undefined;
  check(key: string, bucketName: string, cost?: number): Promise<RateLimitDecision>;
  /** The store's read-only `peek`, against the named bucket. Spends nothing, writes nothing. */
  peek(key: string, bucketName: string): Promise<RateLimitPeek>;
  headers(decision: RateLimitDecision): Record<string, string>;
  /** Throws `X_RATE_LIMITED` when the bucket is empty. */
  assert(key: string, bucketName: string, cost?: number): Promise<RateLimitDecision>;
}

export const rateLimiter = (options: {
  config: RateLimitConfig;
  store?: RateLimitStore;
  /**
   * The one source of "now" for the bucket maths. `Date.now()` used to be read inline here, and
   * BOTH production call sites (`server.ts`, `pipeline.ts`) build their limiter without an
   * override — so the limiter that actually throttles requests could not be frozen by any test,
   * while `@ultimat3/auth`'s credential limiter has taken an injected `Clock` since it shipped.
   * Defaulted rather than required, the same shape as `requestContext`'s `init.clock`;
   * `PipelineDeps.limiter` stays the one seam for handing the pipeline a limiter of your own,
   * because a second `clock` beside it would be a second way to set one number.
   */
  clock?: Clock;
}): RateLimiter => {
  const store = options.store ?? memoryRateLimitStore();
  // Read at each call, never captured: with no clock passed, the limiter follows the `clock` port
  // (`runtime.ts`, a test's `installClock`) even when that is installed after it was built.
  const now = (): number => (options.clock ?? liveClock).now().getTime();
  // `Object.hasOwn`, never `buckets[name]` — the same read `error-map.ts`'s `statusFor` and
  // `naming.ts` already take for a table of this shape. `buckets` is a plain object literal, so it
  // holds every name on `Object.prototype`: `rateLimit: 'constructor'` read `Object` itself out of
  // it, and a `Bucket` whose `capacity` is `undefined` is a limiter that decides nothing. Author-
  // controlled, and still the one form — a table indexed by a name is indexed through `hasOwn`.
  const declared = (name: string): Bucket | undefined =>
    Object.hasOwn(options.config.buckets, name) ? options.config.buckets[name] : undefined;
  const bucketFor = (name: string): Bucket =>
    declared(name) ??
    declared(options.config.defaultBucket) ??
    DEFAULT_RATE_LIMIT.buckets['default'] ?? { capacity: 60, refillPerSecond: 1 };

  const check: RateLimiter['check'] = (key, bucketName, cost = 1) =>
    store.take(key, bucketFor(bucketName), cost, now());

  return {
    scope: store.scope,
    // Published, not private: this is the table `bucketFor` above reads, and the boot check has
    // no other way to learn what this limiter can enforce.
    buckets: options.config.buckets,
    check,
    peek: (key, bucketName) => store.peek(key, bucketFor(bucketName), now()),
    headers: (decision) => rateLimitHeaders(decision, now()),
    async assert(key, bucketName, cost = 1) {
      const decision = await check(key, bucketName, cost);
      if (!decision.allowed) throw rateLimited(key, decision.retryAfterSeconds);
      return decision;
    },
  };
};

/**
 * Boot, never the first request. A per-node store under a `'shared'` declaration is a limit that
 * is quietly N × what the config says — the kind of wrong answer that only shows up as a flood
 * nobody was throttling, at the worst hour. A process that cannot enforce what it was configured
 * to enforce must not start; `enabled: false` is checked too, because a limit declared fleet-wide
 * and then switched off is the same claim with nothing behind it.
 */
export const assertRateLimitScope = (config: RateLimitConfig, limiter: RateLimiter): void => {
  if (config.scope !== 'shared') return;
  if (!config.enabled) throw rateLimitNotShared('disabled');
  if (limiter.scope !== 'shared') throw rateLimitNotShared('process');
};

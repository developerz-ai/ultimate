// Single responsibility: throttling and lockout for credential paths, plus the one generic
// failure every login path must throw. Two independent buckets — per IP (stops a spray across
// many accounts) and per account (stops a spray against one) — because either alone is
// bypassable. `loginFailed()` lives here so the throttle and the message can never drift apart.

import { addressNetwork, type Clock } from '@ultimat3/core';
import { normaliseEmail } from './email';
import {
  AuthError,
  accountLocked,
  authLimiterNotShared,
  authLimiterPolicyMismatch,
  ORG_KEY_PREFIX,
} from './errors';
import { assertFiniteAuthCount } from './policy-numbers';
import { AUTH_CLOCK_SLACK_MS } from './store-clock';

/**
 * Where a limiter's counters live. A limiter says which it provides; `AuthRateLimitPolicy` says
 * which the deployment requires, and the two are checked against each other once, at `defineAuth`.
 */
export type AuthLimiterScope = 'process' | 'shared';

/**
 * Hard bound on tracked keys. A key is one identity — `account:<email>` or `ip:<addr>` — so the
 * natural cardinality is lower than `@ultimat3/http`'s per-route buckets, and so is the cap.
 */
export const DEFAULT_MAX_AUTH_LIMIT_KEYS = 10_000;

export interface AuthRateLimitPolicy {
  /** Failures inside `windowMs` before the key is locked. */
  readonly maxAttempts: number;
  readonly windowMs: number;
  readonly lockoutMs: number;
  /**
   * The third bucket: failures inside `windowMs` against one TENANT, across every member and
   * every source address. Per-IP buckets each grant their own quota and per-account buckets
   * protect one person, so a misconfigured integration spraying one org's logins from 400
   * addresses is capped by neither — it saturates the shared limiter and every other tenant's
   * logins slow down behind it.
   *
   * A separate number and not `maxAttempts`, because a whole tenant sharing five attempts is a
   * denial of service against that tenant. Defaults to `maxAttempts * ORG_ATTEMPT_FACTOR`.
   */
  readonly orgMaxAttempts?: number | undefined;
  /** Bound on the in-memory table. Defaults to `DEFAULT_MAX_AUTH_LIMIT_KEYS`. */
  readonly maxKeys?: number | undefined;
  /**
   * What this deployment requires of the limiter. `'shared'` says `maxAttempts` is the whole
   * fleet's allowance, and a per-process limiter then refuses to build — because N replicas each
   * counting their own failures let an account survive `maxAttempts × N` guesses, and a lockout
   * one replica established is invisible to the rest.
   */
  readonly scope: AuthLimiterScope;
}

/** One tenant is worth this many individuals' allowances before it is throttled as a tenant. */
export const ORG_ATTEMPT_FACTOR = 20;

export const DEFAULT_AUTH_RATE_LIMIT: AuthRateLimitPolicy = Object.freeze({
  maxAttempts: 5,
  windowMs: 15 * 60 * 1000,
  lockoutMs: 15 * 60 * 1000,
  orgMaxAttempts: 5 * ORG_ATTEMPT_FACTOR,
  maxKeys: DEFAULT_MAX_AUTH_LIMIT_KEYS,
  // One process is the only thing this package can promise without being told.
  scope: 'process',
});

/** One counted attempt, as `reserve` took it — what `refund` gives back, and nothing else. */
export interface AuthReservation {
  readonly key: string;
  /** The limiter's own clock at the take. It identifies the entry inside the window. */
  readonly atMs: number;
}

/**
 * Async on every member, so a shared implementation can exist at all: a lockout that holds across
 * replicas is a network round trip, and a synchronous signature has no way to wait for one. The
 * in-memory limiter below answers immediately — the cost is one already-settled promise per call,
 * on a path that is about to run a KDF.
 *
 * The allowance is RESERVED, never checked: `reserve` counts the attempt in the same step that
 * decides whether it may run, so N concurrent guesses spend N of the allowance before any of them
 * reaches the KDF. A check followed later by a record let every one of them pass the check.
 */
export interface AuthLimiter {
  /**
   * The limits this limiter actually enforces, including where it keeps its counters. Stated
   * rather than assumed, because `defineAuth` compares it against the app's declaration: a
   * limiter counting to 50 under a policy that says 5 makes `Auth.rateLimit` a number the
   * operator reads and nothing enforces.
   */
  readonly policy: AuthRateLimitPolicy;
  /**
   * Count one attempt against the key, atomically, BEFORE any KDF work. Rejects with
   * `X_ACCOUNT_LOCKED` — counting nothing — while the key is inside a lockout; the attempt that
   * fills the window is admitted and starts the lockout. A failed attempt needs no further call:
   * the reservation IS the recorded failure.
   */
  reserve(key: string): Promise<AuthReservation>;
  /**
   * Give one reservation back — the attempt succeeded, or never reached a verdict. Removes that
   * one entry and lifts a lockout the window no longer justifies. Never clears the key.
   */
  refund(reservation: AuthReservation): Promise<void>;
  /** A success clears the window: a legitimate user is not punished for a typo yesterday. */
  recordSuccess(key: string): Promise<void>;
  lockedUntil(key: string): Promise<Date | null>;
  reset(): Promise<void>;
  /**
   * Drop every expired row this limiter is keeping, and answer how many went. Optional because a
   * limiter that bounds itself has nothing to sweep — `memoryAuthLimiter` evicts on write, so it
   * omits this and `purgeAuthLimits()` skips it. A limiter backed by a table declares it, and
   * that is what makes the framework's purge job able to reach one without knowing it is Postgres.
   */
  purgeExpired?(): Promise<number>;
}

/** What `memoryAuthLimiter` returns: the interface, plus the bound it keeps, observable. */
export interface MemoryAuthLimiter extends AuthLimiter {
  readonly size: number;
}

/**
 * The SAME normalisation the lookup uses, from the one declaration — a bucket keyed differently
 * from the row it protects hands a sprayer a fresh attempt budget per spelling of one address.
 */
export const accountKey = (email: string): string => `account:${normaliseEmail(email)}`;

/**
 * The bucket counts a NETWORK, by core's `addressNetwork`: IPv4 whole, an IPv4-mapped IPv6 as that
 * IPv4, any other IPv6 as its /64. One subscriber is handed a /64, so keying on the full address
 * gave every holder 2^64 fresh budgets. Text that is no address literal stays as it is.
 */
export const ipKey = (ip: string): string => `ip:${addressNetwork(ip)}`;

/**
 * The tenant bucket's key shape, declared here even though the general noisy-neighbour case lives
 * in `@ultimat3/http` and `@ultimat3/jobs`: three limiters that spell one tenant three ways cannot
 * be read together during an incident.
 */
export const orgKey = (orgId: string): string => `${ORG_KEY_PREFIX}${orgId}`;

/**
 * The policy the tenant limiter enforces — the same window and lockout, a wider allowance. One
 * derivation, read by `defineAuth` when it builds the limiter and again when it checks an
 * injected one, so the two cannot disagree about what was declared.
 */
export function orgRateLimit(policy: AuthRateLimitPolicy): AuthRateLimitPolicy {
  return {
    ...policy,
    maxAttempts: policy.orgMaxAttempts ?? policy.maxAttempts * ORG_ATTEMPT_FACTOR,
  };
}

interface Bucket {
  failures: number[];
  lockedUntilMs: number;
  /**
   * The instant this entry becomes indistinguishable from a missing one: the window has emptied
   * and any lockout has expired, so it answers exactly as a first-ever attempt does.
   */
  forgetAtMs: number;
}

/** An idle limiter still sweeps this often, so one spray's state does not sit until the next. */
const SWEEP_EVERY_MS = 60_000;

/**
 * Sliding window over an injected `Clock` — never `Date.now()`, so a lockout test is
 * deterministic instead of a sleep. In-memory per process; a multi-process deployment passes
 * a shared implementation of the same interface.
 *
 * Bounded, because half the keys are attacker-chosen: `ipKey` mints one per source address, so
 * a spray from an IPv6 /64 is a fresh key per attempt and an unbounded map is an OOM. Two rules
 * keep it flat. An entry whose window has emptied and whose lockout has expired is *forgotten*,
 * not evicted — it answers exactly as a missing one, so dropping it changes no decision. Only if
 * that is not enough does the cap evict live state, and then the entries nearest to being
 * forgotten anyway go first: a locked account is the last key to go, so filling the table is not
 * a way to buy back attempts against one.
 */
export function memoryAuthLimiter(
  clock: Clock,
  policy: AuthRateLimitPolicy = DEFAULT_AUTH_RATE_LIMIT,
): MemoryAuthLimiter {
  const buckets = new Map<string, Bucket>();
  // Screened, not clamped: `Math.floor(NaN)` is `NaN`, so `buckets.size > maxKeys` is false and
  // the sweep that bounds this table never runs. Half these keys are attacker-chosen (`ipKey`),
  // which is what makes the ceiling the only thing between a spray and this process's memory.
  const maxKeys = assertFiniteAuthCount(
    'rateLimit.maxKeys',
    policy.maxKeys ?? DEFAULT_MAX_AUTH_LIMIT_KEYS,
    'the in-memory table has no ceiling, so a spray of distinct keys is memory the attacker chooses',
    1,
  );
  const evictTo = Math.max(1, Math.floor(maxKeys * 0.9));
  let lastSweepMs = Number.NEGATIVE_INFINITY;

  const bucketFor = (key: string): Bucket => {
    const existing = buckets.get(key);
    if (existing !== undefined) return existing;
    const fresh: Bucket = { failures: [], lockedUntilMs: 0, forgetAtMs: 0 };
    buckets.set(key, fresh);
    return fresh;
  };

  /**
   * What the clock wrote before it was set back, made an instant of now: the shared limiter's rule
   * (`rate-limit-postgres.ts`). Missing would be a fresh allowance, as it says an hour more locked out.
   */
  const settle = (bucket: Bucket, nowMs: number): void => {
    const { windowMs, lockoutMs } = policy;
    const ahead = (atMs: number): boolean => atMs > nowMs + AUTH_CLOCK_SLACK_MS;
    if (!ahead(bucket.lockedUntilMs - lockoutMs) && !bucket.failures.some(ahead)) return;
    if (ahead(bucket.lockedUntilMs - lockoutMs)) bucket.lockedUntilMs = nowMs + lockoutMs;
    bucket.failures = bucket.failures.map((atMs) => (ahead(atMs) ? nowMs : atMs));
    bucket.forgetAtMs = Math.max(bucket.lockedUntilMs, nowMs + windowMs);
  };

  const sweep = (nowMs: number): void => {
    lastSweepMs = nowMs;
    for (const [key, bucket] of buckets) {
      if (bucket.forgetAtMs <= nowMs) buckets.delete(key);
    }
    if (buckets.size <= maxKeys) return;
    // Batched down to `evictTo` so this sort is paid once per 10% of the cap, not per failure.
    // A live lockout outranks its deadline: two entries recorded a second apart are otherwise
    // ordered by recency, which would let a spray evict the account it just locked.
    const locked = (bucket: Bucket): number => (bucket.lockedUntilMs > nowMs ? 1 : 0);
    const nearestForgotten = [...buckets.entries()].sort(
      (a, b) => locked(a[1]) - locked(b[1]) || a[1].forgetAtMs - b[1].forgetAtMs,
    );
    for (const [key] of nearestForgotten) {
      if (buckets.size <= evictTo) break;
      buckets.delete(key);
    }
  };

  return {
    // The resolved policy, not the argument: `maxKeys` is normalized above, and a limiter that
    // reported an unresolved bound would be reporting something it does not enforce.
    policy: { ...policy, maxKeys, scope: 'process' },
    get size() {
      return buckets.size;
    },
    // No `await` anywhere in the body: the check and the count are one synchronous step, which
    // is the whole guarantee — concurrent callers are admitted one at a time, in order.
    async reserve(key) {
      const nowMs = clock.now().getTime();
      const existing = buckets.get(key);
      if (existing !== undefined) settle(existing, nowMs);
      if (existing !== undefined && existing.lockedUntilMs > nowMs) {
        throw accountLocked(key, Math.ceil((existing.lockedUntilMs - nowMs) / 1000));
      }
      const bucket = bucketFor(key);
      bucket.failures = bucket.failures.filter((at) => at > nowMs - policy.windowMs);
      bucket.failures.push(nowMs);
      if (bucket.failures.length >= policy.maxAttempts) {
        bucket.lockedUntilMs = nowMs + policy.lockoutMs;
      }
      // The newest attempt leaves the window last, so that is the earliest this entry is free —
      // unless a lockout outlives it. Recorded here because this is the only growth path.
      bucket.forgetAtMs = Math.max(bucket.lockedUntilMs, nowMs + policy.windowMs);
      if (buckets.size > maxKeys || nowMs - lastSweepMs >= SWEEP_EVERY_MS) sweep(nowMs);
      return { key, atMs: nowMs };
    },
    async refund(reservation) {
      const bucket = buckets.get(reservation.key);
      if (bucket === undefined) return;
      const index = bucket.failures.indexOf(reservation.atMs);
      if (index < 0) return;
      bucket.failures.splice(index, 1);
      const nowMs = clock.now().getTime();
      const live = bucket.failures.filter((at) => at > nowMs - policy.windowMs).length;
      // A lockout this reservation completed is not one the remaining failures justify.
      if (live < policy.maxAttempts) bucket.lockedUntilMs = 0;
      if (bucket.failures.length === 0 && bucket.lockedUntilMs === 0)
        buckets.delete(reservation.key);
    },
    async recordSuccess(key) {
      buckets.delete(key);
    },
    async lockedUntil(key) {
      const bucket = buckets.get(key);
      const nowMs = clock.now().getTime();
      if (bucket !== undefined) settle(bucket, nowMs);
      if (bucket === undefined || bucket.lockedUntilMs <= nowMs) return null;
      return new Date(bucket.lockedUntilMs);
    },
    async reset() {
      buckets.clear();
    },
  };
}

/**
 * The numbers a limiter is compared on. `maxKeys` is absent deliberately: it bounds one process'
 * table, so a shared limiter has no opinion on it and comparing it would refuse a correct pairing.
 */
const ENFORCED_LIMITS = ['maxAttempts', 'windowMs', 'lockoutMs'] as const;

/**
 * At `defineAuth`, never at the first login. Two ways the declared policy and the limiter in use
 * can disagree, and both end the same way — an operator reading `Auth.rateLimit` and believing a
 * number nothing enforces:
 *
 * - a per-node limiter under a `'shared'` declaration is a lockout worth `maxAttempts × replicas`;
 * - a limiter counting to its own numbers makes every other field of the policy decorative.
 *
 * The declaration stays the app's — this package cannot see how many processes the image runs,
 * and inferring it would be wrong the first time the app scaled — so the framework's job is to
 * refuse the pairing, not to guess either half of it.
 */
export function assertAuthLimiterPolicy(declared: AuthRateLimitPolicy, limiter: AuthLimiter): void {
  if (declared.scope === 'shared' && limiter.policy.scope !== 'shared') {
    throw authLimiterNotShared(limiter.policy.scope);
  }
  for (const field of ENFORCED_LIMITS) {
    if (declared[field] !== limiter.policy[field]) {
      throw authLimiterPolicyMismatch(field, declared[field], limiter.policy[field]);
    }
  }
}

/**
 * The single generic failure. Every credential path — unknown email, wrong password, disabled
 * account, unverified address — throws exactly this object shape, so the rendered error is
 * byte-identical and account existence is unobservable. Do not add a parameter to it.
 */
export function loginFailed(): AuthError {
  return new AuthError({
    code: 'X_UNAUTHENTICATED',
    cause:
      'the email and password combination did not match an account — re-enter them before ' +
      'issuing the reset below, which mails a single-use token',
    fix: "issueVerification(runtime, { purpose: 'password-reset', identifier: email, locale })",
  });
}

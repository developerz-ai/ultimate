// Single responsibility: session lifetime and the cookie that carries it. Two expiries are
// evaluated independently — `absoluteExpiresAt` is a ceiling activity can never push out, and
// `idleTtlMs` measures from `lastSeenAt` — because sliding-only expiry means a stolen session lives
// forever.
//
// `RequestLike`/`CookieJar` are structural on purpose: `@ultimat3/http` binds to them without this
// package importing it (same-tier packages must not depend on each other).

import type { Clock } from '@ultimat3/core';
import { readCookie, serializeSetCookie, timingSafeEqual } from '@ultimat3/core';
import type { AuthSession, SessionStore } from './adapter';
import { heldByTransaction, noteOpened, tellRotated } from './after-commit';
import { AuthError, sessionExpired, sessionUnknown } from './errors';
import { assertFiniteAuthCount } from './policy-numbers';
import { endSession, endUserSessions, hasSessionListeners } from './session-events';
import { byOldCookie, heirOf, heirOfId, markOldCookie } from './session-grace';
import { randomToken, sha256Hex } from './tokens';

export interface SessionPolicy {
  /** Hard ceiling from creation. Never extended. */
  readonly absoluteTtlMs: number;
  /** Measured from `lastSeenAt`, refreshed at most once per `idleSlideMs`. */
  readonly idleTtlMs: number;
  /**
   * How stale `lastSeenAt` may get before a verified request writes it forward. Absent means
   * `idleTtlMs / IDLE_SLIDE_DIVISOR`, derived rather than a constant so an app that shortens
   * `idleTtlMs` does not silently get a slide longer than its own idle window — which would
   * pin every session to its creation time and expire it on the dot.
   *
   * It exists because `verifySession` used to write on EVERY authenticated request: one request
   * was a SELECT, an `UPDATE … RETURNING *` and a second SELECT, before the app's own first
   * query. At 20k rps that is 20k writes a second on one hot table, autovacuum falls behind, and
   * the incident reads as "the database is slow" rather than "authentication is a write path".
   * The trade is bounded: idle expiry is now precise to within one `idleSlideMs`.
   */
  readonly idleSlideMs?: number | undefined;
  readonly cookieName: string;
  /** Mint a new session id whenever roles/scopes change — closes session fixation. */
  readonly rotateOnPrivilegeChange: boolean;
  /**
   * How long the cookie such a renewal replaced still opens the session, for a request already on its way with
   * it: a second tab, an island. Absent or `0`, it is refused at once. At most `MAX_ROTATION_GRACE_MS`.
   *
   * Never after a new password, an authenticator, a disable or a revocation, and what it lets in gets no cookie,
   * renews nothing and makes no credential. Whoever holds a copy of the old cookie has these seconds too.
   */
  readonly rotationGraceMs?: number | undefined;
}

/** 20 → roughly 5% of the idle window, so the write rate falls ~20× and the drift stays small. */
export const IDLE_SLIDE_DIVISOR = 20;

/** The resolved slide, wherever it is read. One derivation, so the two readers cannot disagree. */
export function idleSlideMs(policy: SessionPolicy): number {
  return Math.max(0, policy.idleSlideMs ?? Math.floor(policy.idleTtlMs / IDLE_SLIDE_DIVISOR));
}

export const DEFAULT_SESSION_POLICY: SessionPolicy = Object.freeze({
  absoluteTtlMs: 30 * 24 * 60 * 60 * 1000,
  idleTtlMs: 7 * 24 * 60 * 60 * 1000,
  // `__Host-` is a browser-enforced contract: the cookie must be Secure, Path=/ and carry no
  // Domain. A subdomain (or an XSS on one) therefore cannot overwrite it — session fixation.
  cookieName: '__Host-x_session',
  rotateOnPrivilegeChange: true,
});

export interface SessionRuntime {
  readonly store: SessionStore;
  readonly policy: SessionPolicy;
  readonly clock: Clock;
}

export interface RequestLike {
  readonly headers: { get(name: string): string | null };
}

export interface CookieJar {
  get(name: string): string | undefined;
  set(name: string, value: string, attributes?: Readonly<Record<string, unknown>>): void;
  delete(name: string): void;
}

export interface SessionExpiry {
  readonly absoluteExpired: boolean;
  readonly idleExpired: boolean;
}

export interface IssuedSession {
  readonly session: AuthSession;
  /** Shown once, set as a cookie, never stored. Only its SHA-256 reaches the row. */
  readonly token: string;
}

export interface CreateSessionInput {
  readonly userId: string;
  readonly ip?: string | null | undefined;
  readonly userAgent?: string | null | undefined;
  readonly mfaSatisfied?: boolean | undefined;
  /**
   * The lifetime a rotation inherits. Absent means a new login: born now, ceiling one
   * `absoluteTtlMs` away. Either way the ceiling is clamped to `createdAt + absoluteTtlMs` and
   * `createdAt` to now, so an inherited value can only ever shorten a session — never buy it time.
   */
  readonly createdAt?: Date | undefined;
  readonly absoluteExpiresAt?: Date | undefined;
}

/**
 * An inherited instant that is not one. `X_CONFIG_INVALID`, core's code borrowed as
 * `authPolicyNumberInvalid` borrows it: a caller handed this package a value it cannot honour. An
 * Invalid Date ceiling is not a short session but one that never ends — `now >= NaN` is false.
 */
const inheritedInstantInvalid = (field: 'createdAt' | 'absoluteExpiresAt'): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause: `createSession({ ${field} }) is an Invalid Date, and stored as a ceiling it would never expire, because every comparison against NaN is false`,
    fix: `createSession(runtime, { userId, createdAt: session.createdAt, absoluteExpiresAt: session.absoluteExpiresAt }) with the Dates read off a live session, or omit both for a new login`,
    meta: { field },
  });

const inheritedMs = (
  field: 'createdAt' | 'absoluteExpiresAt',
  value: Date | undefined,
): number | undefined => {
  if (value === undefined) return undefined;
  const ms = value.getTime();
  if (!Number.isFinite(ms)) throw inheritedInstantInvalid(field);
  return ms;
};

/** `<id>.<secret>`: the id is the row key, the secret is the half that is hashed. */
export function parseSessionToken(token: string): { id: string; secret: string } | null {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return null;
  return { id: token.slice(0, dot), secret: token.slice(dot + 1) };
}

/**
 * Asked right before a session is opened that an identity provider ends at `endsAt`, and again once it is
 * written: the assertion was judged as it arrived, and what came between took time. Let stand, it would be a
 * sign-in that worked and a cookie the browser drops at once: `Max-Age` counts whole seconds, so with less
 * than one left it is over too.
 */
export function refuseEnded({ clock }: SessionRuntime, endsAt: Date | undefined): void {
  if (endsAt === undefined || !(endsAt.getTime() - clock.now().getTime() < 1000)) return;
  throw new AuthError({
    code: 'X_UNAUTHENTICATED',
    cause:
      'the session at the identity provider ended while this sign-in was under way, so there is none to open here',
    fix: 'identityProviderRoutes(auth, { … }).start   // send the person through it again: the provider signs them in anew',
    callerFix: 'sign in again',
  });
}

/** A session and its token, stored nowhere yet: for a write that stores it in one step with something else. */
export function newSession(runtime: SessionRuntime, input: CreateSessionInput): IssuedSession {
  const now = runtime.clock.now();
  // Screened ABOVE the write: `Math.min(NaN, …)` is NaN, so an Invalid Date stored a ceiling
  // nothing ever reaches.
  const inheritedBorn = inheritedMs('createdAt', input.createdAt);
  const inheritedCeiling = inheritedMs('absoluteExpiresAt', input.absoluteExpiresAt);
  const id = randomToken(12);
  const secret = randomToken(32);
  const born = Math.min(inheritedBorn ?? now.getTime(), now.getTime());
  const ceiling = born + runtime.policy.absoluteTtlMs;
  const session: AuthSession = {
    id,
    userId: input.userId,
    tokenHash: sha256Hex(secret),
    createdAt: new Date(born),
    absoluteExpiresAt: new Date(Math.min(inheritedCeiling ?? ceiling, ceiling)),
    lastSeenAt: now,
    ip: input.ip ?? null,
    userAgent: input.userAgent ?? null,
    mfaSatisfied: input.mfaSatisfied ?? false,
  };
  return { session, token: `${id}.${secret}` };
}

export async function createSession(
  runtime: SessionRuntime,
  input: CreateSessionInput,
): Promise<IssuedSession> {
  const { session: made, token } = newSession(runtime, input);
  const session = await runtime.store.createSession(made);
  noteOpened(session);
  return { session, token };
}

/** The two clocks are computed separately; neither can mask the other. */
export function sessionExpiry(
  session: AuthSession,
  policy: SessionPolicy,
  now: Date,
): SessionExpiry {
  return {
    absoluteExpired: now.getTime() >= session.absoluteExpiresAt.getTime(),
    idleExpired: now.getTime() - session.lastSeenAt.getTime() >= policy.idleTtlMs,
  };
}

/**
 * Resolve a cookie value to a live session, sliding the idle window forward. Throws
 * `X_SESSION_EXPIRED` for either clock and `X_UNAUTHENTICATED` for anything unknown —
 * a forged id and a deleted session are indistinguishable to the caller.
 */
export async function verifySession(
  runtime: SessionRuntime,
  token: string,
  observed?: { readonly ip?: string | null | undefined; readonly userAgent?: string | null },
): Promise<AuthSession> {
  const parsed = parseSessionToken(token);
  if (parsed === null) throw sessionUnknown();
  const session = await runtime.store.getSession(parsed.id);
  const heir = session === null ? await heirOf(runtime, parsed) : null;
  if (heir !== null) return admitHeir(runtime, await runtime.store.getSession(heir));
  return await admitSession(runtime, parsed.secret, session, observed);
}

/**
 * `verifySession` on a row already read — by `getSession`, or by the join `authenticate` prefers
 * (`session-user.ts`). One copy of the checks, so the two reads cannot admit different sessions:
 * the secret half, both clocks, then the slide.
 */
export async function admitSession(
  runtime: SessionRuntime,
  secret: string,
  session: AuthSession | null,
  observed?: { readonly ip?: string | null | undefined; readonly userAgent?: string | null },
): Promise<AuthSession> {
  if (session === null) throw sessionUnknown();
  if (!timingSafeEqual(sha256Hex(secret), session.tokenHash)) throw sessionUnknown();

  const now = runtime.clock.now();
  const expiry = sessionExpiry(session, runtime.policy, now);
  if (expiry.absoluteExpired || expiry.idleExpired) {
    await endSession(runtime.store, session);
    throw sessionExpired(expiry.absoluteExpired ? 'absolute' : 'idle', session.id);
  }

  // `??` collapsed two different statements. `null` is an OBSERVATION — this request had no
  // client address, or no user agent — and `undefined` is silence, so an explicit null could
  // never clear a stale stored value: the address from an earlier request was written forward on
  // every verify, and the device list a user checks for a session they do not recognise showed it
  // as current. Absent still keeps what the row holds; only silence does.
  const ip = observed === undefined || observed.ip === undefined ? session.ip : observed.ip;
  const userAgent =
    observed === undefined || observed.userAgent === undefined
      ? session.userAgent
      : observed.userAgent;
  // The window slides only when it has actually moved. A second request inside the slide issues
  // no write at all — the read path stays a read — while a changed address or user agent is
  // written immediately, because that is the row a device list and an incident review read.
  const stale = now.getTime() - session.lastSeenAt.getTime() >= idleSlideMs(runtime.policy);
  if (!stale && ip === session.ip && userAgent === session.userAgent) return session;

  const touched = await runtime.store.updateSession(session.id, {
    lastSeenAt: stale ? now : session.lastSeenAt,
    ip,
    userAgent,
  });
  return touched ?? session;
}

/**
 * The session that goes on, for a request that carries the cookie before it (`rotationGraceMs`). Both its clocks
 * are asked and neither is moved: nothing this request does shows in, or prolongs, what the other cookie opens.
 */
export function admitHeir(runtime: SessionRuntime, session: AuthSession | null): AuthSession {
  if (session === null) throw sessionUnknown();
  const { policy, clock } = runtime;
  const { absoluteExpired, idleExpired } = sessionExpiry(session, policy, clock.now());
  if (absoluteExpired || idleExpired) throw sessionUnknown();
  return markOldCookie(session);
}

/** What a rotation puts in the place of `session`: a new id and secret, and the lifetime it had. */
export const replacing = (
  session: AuthSession,
  patch?: { readonly mfaSatisfied?: boolean | undefined },
): CreateSessionInput => ({
  userId: session.userId,
  ip: session.ip,
  userAgent: session.userAgent,
  mfaSatisfied: patch?.mfaSatisfied ?? session.mfaSatisfied,
  createdAt: session.createdAt,
  absoluteExpiresAt: session.absoluteExpiresAt,
});

/**
 * Privilege change (role grant, MFA satisfied, password change) must not reuse the old id:
 * whoever already holds the old cookie would inherit the new privileges.
 *
 * A new id, never a new lifetime: `createdAt` and the absolute ceiling carry over. Minting them
 * fresh let a session rotated often enough (a weekly role toggle) live forever, and hid it from
 * `revokeSessionsCreatedBefore` — the sweep run after a leak, keyed on exactly that column.
 */
export async function rotateSession(
  runtime: SessionRuntime,
  session: AuthSession,
  patch?: { readonly mfaSatisfied?: boolean | undefined },
): Promise<IssuedSession> {
  // Let in by the cookie before this one: a new one is for whoever holds the session's own.
  if (byOldCookie(session)) throw sessionUnknown();
  // S' is minted first so `rotated` is announced while S still stands. A listener that fails to
  // move a device is logged by the announce, not fatal: undoing a mint here cannot undo a row an
  // earlier listener already moved, and the caller's S is invalidated by the delete below.
  const issued = await createSession(runtime, replacing(session, patch));
  // The same sign-in under a new id: what hung off the old one (a push device) moves with it, or
  // a privilege change would orphan it where no sign-out can find it. Inside a transaction it is said
  // once that is committed, and so after the claim: a rotation that lost it has nothing to say then.
  const event = { userId: session.userId, from: session.id, to: issued.session.id };
  const held = heldByTransaction(runtime.store);
  if (!held) await tellRotated(runtime.store, event);
  // The delete IS the claim, in one atomic step — the `consumeRecoveryCode` contract. Ignoring its
  // answer resurrected a session revoked between verify and rotate, and let two concurrent
  // rotations fork one session into two live ones. The caller whose delete did not land ends its
  // S' — and with it what the announce moved there — so only one replacement survives.
  if (!(await runtime.store.deleteSession(session.id))) {
    await endSession(runtime.store, issued.session);
    throw sessionUnknown();
  }
  if (held) await tellRotated(runtime.store, event);
  return issued;
}

/**
 * `Max-Age` for a cookie carrying `session`: the seconds left until its absolute ceiling, never
 * below zero. A rotated session's cookie needs this rather than the policy's full TTL, or the
 * client keeps the cookie for weeks after the server stopped honouring it.
 */
export function remainingMaxAgeSeconds(session: AuthSession, now: Date): number {
  return Math.max(0, Math.floor((session.absoluteExpiresAt.getTime() - now.getTime()) / 1000));
}

/**
 * The row is read first only when something listens (`onSessionEvent`): the event names the user,
 * and an id alone does not.
 */
export async function revokeSession(runtime: SessionRuntime, sessionId: string): Promise<boolean> {
  const session = hasSessionListeners() ? await runtime.store.getSession(sessionId) : null;
  if (session !== null) return await endSession(runtime.store, session);
  if (await runtime.store.deleteSession(sessionId)) return true;
  // Renewed a moment ago, and named as the list on somebody's screen still shows it.
  const heir = await heirOfId(runtime, sessionId);
  return heir === null ? false : await revokeSession(runtime, heir);
}

export async function revokeOtherSessions(
  runtime: SessionRuntime,
  userId: string,
  keepSessionId: string,
): Promise<number> {
  return await endUserSessions(runtime.store, userId, keepSessionId);
}

export interface SessionCookieOptions {
  readonly name?: string | undefined;
  readonly maxAgeSeconds?: number | undefined;
}

/**
 * The cookie of a sign-in whose session may have been given an end of its own (`endsAt`: an identity
 * provider's): it lives what is left of that session. With none it is the policy's, as ever.
 */
export function signInCookie(
  { session, token }: IssuedSession,
  runtime: SessionRuntime,
  endsAt: Date | undefined,
): string {
  if (endsAt === undefined) return sessionCookie(token, runtime.policy);
  const maxAgeSeconds = remainingMaxAgeSeconds(session, runtime.clock.now());
  return sessionCookie(token, runtime.policy, { maxAgeSeconds });
}

/**
 * Every attribute is load-bearing:
 * - `HttpOnly`  — script cannot read it, so an XSS cannot exfiltrate the session.
 * - `Secure`    — never sent over plaintext, so a network attacker cannot lift it.
 * - `SameSite=Lax` — not attached to cross-site POSTs, which is CSRF's whole mechanism.
 * - `Path=/`, no `Domain` — required by `__Host-`; a sibling subdomain cannot set or read it.
 * - `Max-Age`   — the client drops it at the absolute expiry, matching the server's ceiling.
 *
 * The two numbers behind that last attribute are screened here rather than merged first, because
 * they are two different options and an error naming the one the caller did not pass is a `fix:`
 * nobody can follow. `Max-Age` is `delta-seconds` — digits — so `NaN`, `Infinity` and `1.5` are
 * attributes a browser DISCARDS: the cookie then lives until the tab closes, which is the client
 * half of the session ceiling gone with no error anywhere. Zero is legitimate and stays legal, at
 * both ends: it means "expire now", which is exactly what `clearSessionCookie` emits.
 */
export function sessionCookie(
  token: string,
  policy: SessionPolicy,
  options?: SessionCookieOptions,
): string {
  const name = options?.name ?? policy.cookieName;
  const maxAge =
    options?.maxAgeSeconds === undefined
      ? Math.floor(
          assertFiniteAuthCount(
            'session.absoluteTtlMs',
            policy.absoluteTtlMs,
            'the cookie carries `Max-Age=NaN`, which is not delta-seconds, so the browser drops the attribute and keeps the session cookie for the whole browsing session',
            1,
          ) / 1000,
        )
      : assertFiniteAuthCount(
          'session.cookie.maxAgeSeconds',
          options.maxAgeSeconds,
          'the cookie carries an attribute that is not delta-seconds, so the browser drops it and keeps the session cookie for the whole browsing session',
          0,
        );
  return serializeSetCookie(name, token, { maxAge });
}

/**
 * Same attributes, empty value, `Max-Age=0` — a mismatched attribute set leaves a live twin. Both
 * go through core's `serializeSetCookie`, whose defaults ARE `Path=/; HttpOnly; Secure;
 * SameSite=Lax`, so the two lines cannot drift apart by one hand-edited attribute.
 */
export function clearSessionCookie(policy: SessionPolicy, name?: string): string {
  return serializeSetCookie(name ?? policy.cookieName, '', { maxAge: 0 });
}

/**
 * The session token off the request, through core's `readCookie` — the oauth handshake reads
 * through the same one, so neither throws: a missing or unreadable cookie is `null` or the raw value.
 */
export function readSessionCookie(request: RequestLike, policy: SessionPolicy): string | null {
  return readCookie(request.headers.get('cookie'), policy.cookieName);
}

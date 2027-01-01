// Single responsibility: the one configuration entry point and the credential flows built on
// it. The output of authentication is an `Actor` from `@ultimat3/core` — every surface
// (http, actions, jobs, MCP) authorizes on that and never on a session row, so there is one
// identity shape in the framework and `@ultimat3/policy` is the only thing that reads it.

import { type Clock, systemClock, timingSafeEqual, uuidV7 } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { AuthAdapter, AuthSession, AuthUser } from './adapter';
import { warnAdapterGaps } from './adapter-gaps';
import { limiterPort, totpReplayPort } from './auth-ports';
import { normaliseEmail } from './email';
import { mfaRequiredUnenforceable, sessionUnknown } from './errors';
import { openLoginAttempt } from './login-attempt';
import { type HandleDirectory, loginIdentity } from './login-identity';
import type { TotpReplayGuard } from './mfa';
import { mfaChallengeRequired } from './mfa-challenge';
import { actorOf, type MfaRequiredFor, mfaRequiredForInvalid, owesFactor } from './mfa-enrolment';
import type { OAuthProviderId } from './oauth';
import {
  type PasskeyPolicy,
  type PasskeyPolicyInput,
  resolvePasskeyPolicy,
} from './passkey-config';
import {
  checkPasswordStrength,
  DEFAULT_PASSWORD_POLICY,
  hashPassword,
  type PasswordPolicy,
  verifyPassword,
} from './password';
import { stillProven, strengthenHash } from './password-proof';
import { type PolicyActor, resolveActor } from './policy-bridge';
import { assertPasswordPolicy, assertRateLimitPolicy, assertSessionPolicy } from './policy-numbers';
import {
  type AuthLimiter,
  type AuthRateLimitPolicy,
  DEFAULT_AUTH_RATE_LIMIT,
  loginFailed,
  orgRateLimit,
} from './rate-limit';
import {
  DEFAULT_SESSION_POLICY,
  parseSessionToken,
  revokeSession,
  type SessionPolicy,
  type SessionRuntime,
  sessionCookie,
} from './session';
import { endSession } from './session-events';
import { assertGracePossible, heirOf } from './session-grace';
import { verifySessionWithUser } from './session-user';
import { openSignIn } from './sign-in-session';
import { sha256Hex } from './tokens';

// The projections safe to hand to a client or an MCP tool: no password hash, no TOTP secret,
// no token hash. The private columns live in `adapter.ts` and never leave the server.
export const UserSchema = t.object({
  id: t.uuid,
  email: t.email,
  emailVerifiedAt: t.optional(t.date),
  orgId: t.optional(t.uuid),
  roles: t.array(t.string),
  permissions: t.array(t.string),
  scopes: t.array(t.string),
  externalId: t.optional(t.string),
  mfaEnrolled: t.boolean,
  createdAt: t.date,
});

export const SessionSchema = t.object({
  id: t.string,
  userId: t.uuid,
  createdAt: t.date,
  absoluteExpiresAt: t.date,
  lastSeenAt: t.date,
  ip: t.optional(t.string),
  userAgent: t.optional(t.string),
  mfaSatisfied: t.boolean,
});

export const AccountSchema = t.object({
  id: t.uuid,
  userId: t.uuid,
  // Any registered provider id, not the two built-ins: an app that registers its own OP has
  // account rows carrying that id, and an enum of three would refuse to parse its own data.
  provider: t.string,
  providerAccountId: t.string,
  expiresAt: t.optional(t.date),
  createdAt: t.date,
});

export const VerificationSchema = t.object({
  id: t.string,
  // Open: any `defineVerificationPurpose` name, so a declared invite row parses as its own data.
  purpose: t.string,
  identifier: t.email,
  expiresAt: t.date,
  consumedAt: t.optional(t.date),
  createdAt: t.date,
});

/**
 * When a provider identity with no linked account is allowed to become an EXISTING local user.
 *
 * There are two values and there is deliberately no third. The dangerous one an app would reach
 * for — "link on whatever address the provider sent" — is not spelled here at all, because a
 * provider that does not verify addresses turns it into account takeover: register the victim's
 * address at a sloppy provider, press the button, inherit the account. Unrepresentable beats
 * explicit, the same way `PkcePair.method` is the literal `'S256'` and never `'plain'`.
 *
 * | value | a provider identity becomes an existing user when |
 * |---|---|
 * | `'verified-email'` (default) | the provider asserted the address verified AND that user had verified it too |
 * | `'never'` | never — an address collision is refused and the caller signs in with their own credentials |
 *
 * An app that genuinely wants something else composes it: wrap `signInWithOAuth` and resolve the
 * user yourself. That is the seam, and it keeps the framework from shipping the loose default.
 */
export type OAuthLinkPolicy = 'verified-email' | 'never';

/** The product name an authenticator app shows when the app declared none. */
export const DEFAULT_MFA_ISSUER = 'Ultimate';

export interface AuthMfaPolicy {
  /**
   * Shown in the authenticator app. Usually the product name, and `enrolTotp(auth, …)` reads it
   * from here so it is written once — a call may still name its own for the one enrolment.
   */
  readonly issuer: string;
  /**
   * The literal `false`, so `required: true` is a type error rather than a comment — the shape
   * `OAuthProvider.usesPkce` has, and for the same reason: the value nothing enforces has to be
   * unrepresentable, not discouraged: no sign-in is refused for want of a factor, because the person
   * it refused could never enrol one. `requiredFor` is the rule that works, `() => true` for everybody.
   */
  readonly required: false;
  /**
   * Who must have an authenticator. Somebody it names who has none is signed in, and holds no role,
   * permission or scope until they enrol; `owesMfaEnrolment(actor)` tells the app to send them there.
   * `confirmTotpEnrolment` opens the session that showed the code, and ends every other one.
   */
  readonly requiredFor?: MfaRequiredFor | undefined;
}

export interface AuthConfigInput {
  readonly adapter: AuthAdapter;
  readonly clock?: Clock | undefined;
  readonly session?: Partial<SessionPolicy> | undefined;
  readonly password?: Partial<PasswordPolicy> | undefined;
  readonly rateLimit?: Partial<AuthRateLimitPolicy> | undefined;
  /**
   * Where failed attempts are counted. Omitted means `memoryAuthLimiter`, which is one process'
   * worth of state — correct for dev and tests, and `maxAttempts × N` for N replicas. An app that
   * runs more than one declares `rateLimit.scope: 'shared'` and passes a limiter that says the
   * same, or `defineAuth` refuses here rather than at 3am on the first spray.
   */
  readonly limiter?: AuthLimiter | undefined;
  /**
   * Where the per-TENANT counters live. Same rule as `limiter`, and a separate instance because
   * it enforces a separate `maxAttempts` — `rateLimit.orgMaxAttempts`, which a whole org shares.
   */
  readonly orgLimiter?: AuthLimiter | undefined;
  readonly mfa?: Partial<AuthMfaPolicy> | undefined;
  /**
   * Which TOTP steps have been spent, claimed by `completeMfa`. Omitted means the guard the host
   * installed (`installTotpReplay`; a framework boot's is `postgresTotpReplayGuard`), then
   * `memoryTotpReplayGuard()` — one process' worth of memory, so a code is single-use per replica.
   */
  readonly totpReplay?: TotpReplayGuard | undefined;
  /**
   * The OAuth providers this app serves login routes for. Defaults to `[]` — an empty list is
   * "no OAuth", and every `/auth/sso/<id>` answers `X_OAUTH_PROVIDER_UNKNOWN`. Never the live
   * registry, which a dependency can write into.
   */
  readonly providers?: readonly OAuthProviderId[] | undefined;
  /** Defaults to `'verified-email'` — both halves proven. See `OAuthLinkPolicy`. */
  readonly link?: OAuthLinkPolicy | undefined;
  /**
   * How `login(auth, { handle })` finds its user: the app's lookup from a normalised handle to the
   * auth user's id. Absent means logins are by email only, and a handle login is refused
   * (`X_CONFIG_INVALID`). For an app that keeps handles in a table of its own, linked to `x_users`
   * by id — `register(auth, { id })` creates the auth user under the app's id.
   */
  readonly handles?: HandleDirectory | undefined;
  /**
   * The relying party passkeys are verified against: `{ rpId: 'example.com', origins:
   * ['https://example.com'] }`. Absent means no passkeys — `passkeyLogin(auth)` and
   * `passkeyStepUp(auth)` refuse at definition (`X_CONFIG_INVALID`), as does a block whose
   * origins are not on its rp id.
   */
  readonly passkeys?: PasskeyPolicyInput | undefined;
}

export interface Auth {
  readonly adapter: AuthAdapter;
  readonly clock: Clock;
  readonly sessions: SessionRuntime;
  readonly password: PasswordPolicy;
  readonly rateLimit: AuthRateLimitPolicy;
  readonly limiter: AuthLimiter;
  /** The tenant bucket's own policy — `rateLimit` with `orgMaxAttempts` as its `maxAttempts`. */
  readonly orgRateLimit: AuthRateLimitPolicy;
  readonly orgLimiter: AuthLimiter;
  readonly mfa: AuthMfaPolicy;
  readonly totpReplay: TotpReplayGuard;
  readonly providers: readonly OAuthProviderId[];
  readonly link: OAuthLinkPolicy;
  readonly handles?: HandleDirectory | undefined;
  readonly passkeys?: PasskeyPolicy | undefined;
}

export function defineAuth(config: AuthConfigInput): Auth {
  const clock = config.clock ?? systemClock;
  const session: SessionPolicy = { ...DEFAULT_SESSION_POLICY, ...config.session };
  const password: PasswordPolicy = { ...DEFAULT_PASSWORD_POLICY, ...config.password };
  const rateLimit: AuthRateLimitPolicy = { ...DEFAULT_AUTH_RATE_LIMIT, ...config.rateLimit };
  // Screened on the MERGED policy, before anything is built from it: an override is spread over
  // defaults the author never restated, so the resolved object is the only one that can be judged
  // — the same reason `defineHttpConfig` judges the merged `cors` rather than the input.
  assertSessionPolicy(session);
  assertGracePossible(config.adapter, session);
  assertPasswordPolicy(password);
  assertRateLimitPolicy(rateLimit);
  // Three answers in precedence order, and the middle one is why the seam exists: what this call
  // passed, then what the HOST installed (`installAuthLimiters`, filled by the boot that owns
  // the database connection), then one process' worth of state. Without the middle arm a
  // scaffolded app had to remember to build a shared limiter itself, which is the opposite of
  // what this framework promises — and `x new` scaffolds two replicas.
  const limiter = limiterPort(config.limiter, rateLimit, clock, false);
  const orgLimits = orgRateLimit(rateLimit);
  const orgLimiter = limiterPort(config.orgLimiter, orgLimits, clock, true);
  // Read through a widened local on purpose: the field's type is the literal `false`, so this
  // branch is unreachable from TypeScript and reachable from every JS caller and every config
  // parsed out of JSON — the same split `invariantColumns()` keeps its Proxy behind a compile
  // error for. A declaration this package cannot enforce is refused where it is written.
  const declaredMfa: { readonly required?: unknown } = config.mfa ?? {};
  if (declaredMfa.required === true) throw mfaRequiredUnenforceable();
  const requiredFor = config.mfa?.requiredFor;
  if (requiredFor !== undefined && typeof requiredFor !== 'function') throw mfaRequiredForInvalid();
  const mfa: AuthMfaPolicy = {
    issuer: config.mfa?.issuer ?? DEFAULT_MFA_ISSUER,
    required: false,
    ...(requiredFor === undefined ? {} : { requiredFor }),
  };
  // Each port is read where it is used (`auth-ports.ts`): the boot installs them after `runtime.ts`
  // loads, so one captured here would be the per-process default for the app's whole life.
  const totpReplay = totpReplayPort(config.totpReplay);
  const passkeys =
    config.passkeys === undefined ? undefined : resolvePasskeyPolicy(config.passkeys);
  void warnAdapterGaps(config.adapter);
  return Object.freeze({
    adapter: config.adapter,
    clock,
    sessions: { store: config.adapter, policy: session, clock },
    password,
    rateLimit,
    get limiter(): AuthLimiter {
      return limiter();
    },
    // What the limiter in use actually enforces, not the derivation — the two differ in `scope`
    // exactly when the app declared 'shared' and left this limiter to the default.
    get orgRateLimit(): AuthRateLimitPolicy {
      return orgLimiter().policy;
    },
    get orgLimiter(): AuthLimiter {
      return orgLimiter();
    },
    mfa,
    get totpReplay(): TotpReplayGuard {
      return totpReplay();
    },
    // BREAKING (majors only): the default is `[]`, never the live registry.
    //
    // It was `oauthProviderIds()`, so `defineAuth({ providers })`'s own documented purpose — the
    // uniform 404 for a provider this app "left out" — could never fire: nothing was ever left
    // out. Worse, a registry any dependency writes into with `registerOAuthProvider` decided which
    // login endpoints an app serves. A capability is DECLARED, never inherited.
    //
    // Migration is one line: `defineAuth({ providers: ['github', 'google'] })`, naming what the app
    // actually enabled. Nothing else changes — an unnamed provider is the 404 it was always meant
    // to be.
    providers: config.providers ?? [],
    link: config.link ?? 'verified-email',
    ...(config.handles === undefined ? {} : { handles: config.handles }),
    ...(passkeys === undefined ? {} : { passkeys }),
  });
}

export interface RegisterInput {
  /**
   * The user's id, when the app already chose one — its own `users` row's, so the two link by id.
   * Omit it and one is minted.
   */
  readonly id?: string | undefined;
  readonly email: string;
  readonly password: string;
  readonly orgId?: string | null | undefined;
  readonly roles?: readonly string[] | undefined;
}

/** Strength is checked before the KDF runs — a weak password should not cost 100ms to reject. */
export async function register(auth: Auth, input: RegisterInput): Promise<AuthUser> {
  checkPasswordStrength(input.password, { policy: auth.password });
  return await auth.adapter.createUser({
    id: input.id ?? uuidV7(auth.clock),
    email: normaliseEmail(input.email),
    passwordHash: await hashPassword(input.password, auth.password.params),
    orgId: input.orgId ?? null,
    roles: input.roles ?? [],
    createdAt: auth.clock.now(),
  });
}

interface LoginCredentials {
  readonly password: string;
  readonly ip?: string | null | undefined;
  readonly userAgent?: string | null | undefined;
}

/**
 * By email, or by handle when `defineAuth({ handles })` names the lookup — one or the other, and
 * every failure of either is the same `loginFailed()`.
 */
export type LoginInput = LoginCredentials &
  (
    | { readonly email: string; readonly handle?: undefined }
    | { readonly handle: string; readonly email?: undefined }
  );

export interface LoginResult {
  readonly actor: PolicyActor;
  readonly session: AuthSession;
  /** Shown once — put it in the cookie below and forget it. */
  readonly token: string;
  readonly cookie: string;
}

/**
 * Every failure path here throws `loginFailed()` — unknown address, wrong password and
 * disabled account are indistinguishable in both message and duration. The only paths that
 * throw something else are lockout (before any work) and MFA (after the password is proven).
 *
 * The attempt is RESERVED against every bucket before the KDF and settled after it: a burst of
 * concurrent guesses spends the allowance as it arrives, so at most `maxAttempts` of them ever
 * reach the hash. A failure leaves its reservations standing — they are the recorded failure.
 */
export async function login(auth: Auth, input: LoginInput): Promise<LoginResult> {
  const ip = input.ip ?? null;
  const identity = loginIdentity(auth, input);
  const attempt = await openLoginAttempt(auth, identity.key, ip);

  let user: AuthUser | null;
  let verification: Awaited<ReturnType<typeof verifyPassword>>;
  try {
    user = await identity.find();
    // The tenant bucket can only be joined once the address resolves to an org, which is still
    // before the KDF runs — the expensive half of this function — and it caps a spray that
    // per-IP and per-account buckets both let through.
    await attempt.reserveOrg(user?.orgId ?? null);
    verification = await verifyPassword({
      hash: user !== null && user.disabledAt === null ? user.passwordHash : null,
      password: input.password,
      params: auth.password.params,
    });
  } catch (thrown) {
    // No verdict — a shed KDF, a store that is down, a tenant cap — is not a failed guess.
    await attempt.release();
    throw thrown;
  }

  if (!verification.ok || user === null || user.passwordHash === null) throw loginFailed();

  // ONLY the account bucket is cleared, and only once nothing more is owed. The ACCOUNT window
  // belongs to one person, so a success proves the typos before it were theirs. The address and
  // the tenant count traffic from a SHARED source, so a success is not evidence the failures
  // beside it were benign — clearing the address bucket made it inert against stuffing (`4 wrong
  // guesses + 1 login to an account the attacker owns, repeat` never locked).
  //
  // With a second factor still owed NOTHING is cleared: a caller holding the password would
  // otherwise wipe the count of wrong codes with every repeat of this first leg.
  if (user.mfaSecret === null) await attempt.succeed();
  else await attempt.release();

  // Parameters were raised since this hash was written: upgrade it now, while we hold the plaintext.
  const userId = user.id;
  const account = { id: userId, now: () => identity.again(userId) };
  const proven = verification.needsRehash
    ? await strengthenHash(auth, account, input.password, user.passwordHash)
    : user.passwordHash;

  // Password proven, second factor not. No half-authenticated session is written: the sealed
  // challenge in the error is the only thing that carries the first leg to `completeMfa`.
  if (user.mfaSecret !== null) {
    const passwordHashes = [user.passwordHash, proven];
    throw await mfaChallengeRequired(auth, userId, {}, { passwordHashes });
  }

  const { issued, actor } = await openSignIn(auth, user, {
    ip,
    userAgent: input.userAgent,
    passwordHashes: [user.passwordHash, proven],
    // One read for both questions: whether the password still is one, and whether a code is owed by now.
    again: account.now,
    still: (now) => stillProven(auth, { id: userId, now: async () => now }, input.password, proven),
  });
  return {
    actor,
    session: issued.session,
    token: issued.token,
    cookie: sessionCookie(issued.token, auth.sessions.policy),
  };
}

/**
 * The http auth stage. A missing cookie is anonymous, not an error — `meta.auth` decides
 * whether anonymous is acceptable, and it does that in one place.
 */
export async function authenticate(auth: Auth, token: string | null): Promise<PolicyActor> {
  if (token === null || token.length === 0) return resolveActor({ kind: 'anonymous' });
  const { session, user } = await verifySessionWithUser(auth.sessions, auth.adapter, token);
  if (user === null || user.disabledAt !== null) {
    await endSession(auth.adapter, session);
    throw sessionUnknown();
  }
  return actorOf(user, session, await owesFactor(auth.mfa, user));
}

/**
 * The SECRET half is checked before the row is deleted, exactly as `verifySession` checks it. The
 * id half is not a credential — it is in a device list, in a log line and in an audit row — so
 * deleting on it alone made "sign this person out" an unauthenticated write for anyone who had
 * ever seen one. Constant-time, and `false` for every failure, so it stays a poor oracle too.
 */
export async function logout(auth: Auth, token: string): Promise<boolean> {
  const parsed = parseSessionToken(token);
  if (parsed === null) return false;
  const session = await auth.adapter.getSession(parsed.id);
  if (session === null) {
    // Pressed in a tab whose session was renewed a moment ago: it is that one the person signs out of.
    const heir = await heirOf(auth.sessions, parsed);
    return heir === null ? false : await revokeSession(auth.sessions, heir);
  }
  if (!timingSafeEqual(sha256Hex(parsed.secret), session.tokenHash)) return false;
  return await endSession(auth.adapter, session);
}

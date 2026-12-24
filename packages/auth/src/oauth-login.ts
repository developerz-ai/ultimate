// Single responsibility: the last leg — a verified provider identity becomes the same
// `LoginResult` a password login produces. One session shape, one `Actor`, one MFA rule, no
// matter which door the user came through. `completeOAuthLogin` is the blessed entry point;
// the three steps under it are exported because a custom flow needs the seams, not a second path.

import {
  ConfigInvalidError,
  isUltimateError,
  logger,
  renderFixLiteral,
  uuidV7,
} from '@ultimat3/core';
import type { AuthAccount, AuthUser } from './adapter';
import type { Auth, LoginResult } from './auth';
import { normaliseEmail } from './email';
import { AuthError, authWriteFailed } from './errors';
import type { IdTokenKeys } from './jwks';
import { UNVERIFIED_ACCOUNT_RECOVERY_FIX } from './link-login';
import { mfaChallengeRequired } from './mfa-challenge';
import type { OAuthCallback, OAuthHandshake } from './oauth';
import { oauthExchangeFailed, restartAt } from './oauth-errors';
import {
  exchangeOAuthCode,
  type OAuthClientCredentials,
  type OAuthFetch,
  type OAuthTokens,
  oauthCredentials,
} from './oauth-exchange';
import { type OAuthGrantContext, oauthGrantContext } from './oauth-grant-context';
import {
  clearUnproven,
  isRegisteredIssuer,
  isUnscopedIssuer,
  mayOpenHeld,
  oauthAddressHeld,
  oauthIssuerUnscoped,
  unprovenEmailOf,
  unprovenMaker,
  unscopedIssuerMayLink,
} from './oauth-link-rules';
import { type OAuthProfile, readOAuthProfile } from './oauth-profile';
import { resolveActor } from './policy-bridge';
import { loginFailed } from './rate-limit';
import { createSession, sessionCookie } from './session';

/**
 * The address is proven to the provider, and an account that never proved it already holds it.
 * Naming that is not account enumeration — this caller just demonstrated they own the address —
 * and staying silent would leave them with a login that fails forever and no way out.
 *
 * The address itself rides in `meta`, never in `cause`: a log pipeline can redact a field by
 * key, and cannot redact an address that was already interpolated into a sentence.
 */
export const oauthAccountNotLinked = (
  provider: string,
  email: string,
  hasPassword = true,
): AuthError =>
  new AuthError({
    code: 'X_UNAUTHENTICATED',
    cause: `an account holds this ${provider} address but never verified it, so ${provider} may not claim it`,
    fix: hasPassword
      ? `await login(auth, { email, password })   // sign in with that account's password and confirm the email-verify link, then retry ${provider}`
      : UNVERIFIED_ACCOUNT_RECOVERY_FIX,
    meta: { provider, email },
  });

/**
 * `link: 'never'` and a local account already holds the address. Same code and same disclosure
 * rule as `oauthAccountNotLinked` — the caller proved to the provider that the address is theirs,
 * so naming the collision is not enumeration — and the address rides in `meta`, never in `cause`.
 */
export const oauthLinkingDisabled = (provider: string, email: string): AuthError =>
  new AuthError({
    code: 'X_UNAUTHENTICATED',
    cause: `an account already holds this address and defineAuth({ link: 'never' }) forbids ${provider} from claiming it`,
    fix: "defineAuth({ adapter, link: 'verified-email' })   // lets a provider-verified address claim a locally-verified account — or sign in with that account's own credentials",
    meta: { provider, email },
  });

/**
 * An adapter that drops `CreateUserInput.emailVerifiedAt` takes the stamp as a second write.
 * Falling back to the unstamped row would mint a session for a user every later login reads as
 * unverified — the exact state `resolveUser` refuses to link a provider to — so the flow fails
 * closed on an adapter that loses the stamp instead of half-succeeding.
 */
export const emailVerifiedNotStored = (provider: string, userId: string): AuthError =>
  new AuthError({
    // `X_AUTH_WRITE_FAILED`, the code for "an adapter write returned no row". It was
    // `X_NOT_IMPLEMENTED` — a 501 telling an operator a feature is missing, about an adapter that
    // implements `updateUser` and lost a write it accepted.
    code: 'X_AUTH_WRITE_FAILED',
    cause: `the adapter returned no row for new user ${userId}, so the ${provider}-verified address was never stamped verified`,
    fix: "grep -n -A16 'async updateUser' node_modules/@ultimat3/auth/src/memory-adapter.ts   # the reference implementation: AuthAdapter.updateUser returns the updated row",
    meta: { provider, userId },
  });

/**
 * What the IdP's answer entitles this identity to, in the app's own vocabulary. Which group maps
 * to which role is business convention and never ships (axiom 8) — this is the seam it arrives
 * through, and every field is independently optional so a seam that only knows the org says only
 * that.
 */
export interface OAuthGrants {
  readonly orgId?: string | null | undefined;
  readonly roles?: readonly string[] | undefined;
  readonly scopes?: readonly string[] | undefined;
  /**
   * The IdP's own stable id for this person, if the app has one. Deliberately NOT derived from
   * `profile.providerAccountId`: `x_users.external_id` is unique across the table, and two
   * different OPs are free to issue the same `sub`, so auto-filling it would make one tenant's
   * google login collide with another's okta login. The app knows which id its provisioning
   * system uses; the framework does not.
   */
  readonly externalId?: string | null | undefined;
}

/**
 * Called once per callback, after the profile is proven and before the session is minted. The
 * `context` is what the IdP said beyond the profile — the token set, every id-token claim, and a
 * lazy `userinfo()` — for an IdP that keeps its grants off the id token (#670).
 */
export type ResolveOAuthGrants = (
  profile: OAuthProfile,
  context: OAuthGrantContext,
) => Promise<OAuthGrants> | OAuthGrants;

export interface OAuthSignInInput {
  readonly profile: OAuthProfile;
  readonly tokens: OAuthTokens;
  readonly ip?: string | null | undefined;
  readonly userAgent?: string | null | undefined;
  /**
   * Authoritative on EVERY login, not only the first. The IdP is the source of truth for who is
   * in which group, so a member removed from a group there has to lose the role here on their
   * next sign-in — an apply-once-at-creation rule made "revoke in the IdP" a no-op, and left the
   * first-time user with `roles: []`, `orgId: null` and an actor every `can()` denies.
   *
   * Absent means "the app has no opinion": the stored row is left exactly as it is.
   */
  readonly grants?: OAuthGrants | undefined;
}

async function userForAccount(auth: Auth, account: AuthAccount): Promise<AuthUser> {
  const user = await auth.adapter.findUserById(account.userId);
  if (user === null || user.disabledAt !== null) throw loginFailed();
  return user;
}

/**
 * The grant seam applied to a row that already exists. Only the fields the seam actually returned
 * are written, and only when they differ — an unconditional `updateUser` would make every SSO
 * login a write, which is the same mistake `verifySession` used to make on every request.
 */
async function applyGrants(auth: Auth, user: AuthUser, grants: OAuthGrants): Promise<AuthUser> {
  const same = (a: readonly string[] | undefined, b: readonly string[]): boolean =>
    a === undefined || (a.length === b.length && a.every((one, index) => one === b[index]));
  const unchanged = (declared: string | null | undefined, stored: string | null): boolean =>
    declared === undefined || (declared ?? null) === stored;
  if (
    unchanged(grants.orgId, user.orgId) &&
    unchanged(grants.externalId, user.externalId) &&
    same(grants.roles, user.roles) &&
    same(grants.scopes, user.scopes)
  ) {
    return user;
  }
  const patched = await auth.adapter.updateUser(user.id, {
    ...(grants.orgId === undefined ? {} : { orgId: grants.orgId ?? null }),
    ...(grants.roles === undefined ? {} : { roles: grants.roles }),
    ...(grants.scopes === undefined ? {} : { scopes: grants.scopes }),
    ...(grants.externalId === undefined ? {} : { externalId: grants.externalId ?? null }),
  });
  // Failing closed rather than signing in with the stale row: the whole point of the seam is that
  // the session about to be minted carries what the IdP says today.
  if (patched === null) throw authWriteFailed('updateUser', 'x_users');
  return patched;
}

/**
 * The provider's address, put through the one normalisation every other door uses. Providers send
 * display casing (`Ada@Example.com`) and change it between logins, and `x_users.email` is a plain
 * case-sensitive `unique` column — so unnormalised, the lookup below missed the account the user
 * registered and `createUserFor` minted a second one at the same address, which `login()` could
 * then never reach. `MemoryAuthAdapter` used to fold case itself, which is why no test saw it.
 */
const profileEmail = (profile: OAuthProfile): string | null =>
  profile.email === null ? null : normaliseEmail(profile.email);

async function createUserFor(auth: Auth, input: OAuthSignInInput): Promise<AuthUser> {
  const email = profileEmail(input.profile);
  // The provider authenticated somebody and told us no address. There is nothing to create an
  // account from, and saying "wrong password" here would send the developer hunting the wrong bug.
  if (email === null) {
    throw oauthExchangeFailed({
      provider: input.profile.provider,
      stage: 'userinfo',
      detail: 'the provider returned an identity with no email address',
      fix: `beginOAuth({ provider: ${renderFixLiteral(input.profile.provider, "'<id>'")}, clientId, redirectUri, scopes: ['email', ...providerFor(${renderFixLiteral(input.profile.provider, "'<id>'")}).scopes] })   // request the email scope, then ${restartAt(input.profile.provider)}`,
    });
  }
  // The provider did not vouch for the address, so this caller has proven nothing about owning
  // it. Minting the account anyway is the pre-hijack: the real owner's `register()` then collides,
  // their verified-provider login is refused as "never verified", and the attacker's identity stays
  // linked to the row they later claim. Answered exactly as `resolveUser` answers the same
  // unverified address when it IS taken, so the two branches are no oracle for "is it taken?".
  if (!input.profile.emailVerified) throw loginFailed();
  const grants = input.grants ?? {};
  if ((grants.roles ?? []).length === 0 && (grants.orgId ?? null) === null) {
    // Not an error — an app may genuinely want a roleless account until somebody approves it —
    // but silent is how "SSO works and the user can do nothing" survives to production. Every
    // `can()` denies a roleless actor, and a tenant-scoped read throws before the query is built.
    logger.warn('auth.oauth.user_created_without_grants', {
      provider: input.profile.provider,
      seam: 'oauthLogin(auth, { resolveGrants })',
    });
  }
  const id = uuidV7(auth.clock);
  // The word of an issuer the app named no domains for makes an account for the people it signs in,
  // and proves the address to nobody else: unstamped, and said on the link.
  const proven = !isUnscopedIssuer(input.profile);
  if (!proven) {
    logger.warn('auth.oauth.user_created_without_email_domains', {
      provider: input.profile.provider,
      userId: id,
      seam: 'oidcLogin(auth, { emailDomains })',
    });
  }
  const created = await auth.adapter.createUser({
    id,
    email,
    // An OAuth-only account has no password to store, and must never be given a random one:
    // a hash nobody knows the input to is still a credential a reset flow could hand over.
    passwordHash: null,
    orgId: grants.orgId ?? null,
    roles: grants.roles ?? [],
    scopes: grants.scopes ?? [],
    externalId: grants.externalId ?? null,
    // Both in the creating write. Written second, a process that died between the two left a row
    // no door opens: no password to sign in with, and an address nobody may link to.
    emailVerifiedAt: proven ? auth.clock.now() : null,
    account: accountFor(auth, id, input, proven ? undefined : email),
    createdAt: auth.clock.now(),
  });
  return proven && created.emailVerifiedAt === null
    ? await stampVerified(auth, created, input.profile.provider)
    : created;
}

/** The stamp as its own write, failing closed: without it the next login would refuse to link. */
async function stampVerified(auth: Auth, user: AuthUser, provider: string): Promise<AuthUser> {
  const stamped = await auth.adapter.updateUser(user.id, { emailVerifiedAt: auth.clock.now() });
  if (stamped === null) throw emailVerifiedNotStored(provider, user.id);
  return stamped;
}

/**
 * A new user, or the one a concurrent first sign-in of this SAME identity (a second tab) created
 * between the read and this write. Only the linked account proves that: an address lost to anybody
 * else stays the refused write it is, and the next attempt meets the link rules.
 */
async function createOrJoin(auth: Auth, input: OAuthSignInInput): Promise<ResolvedUser> {
  try {
    return { user: await createUserFor(auth, input), made: true };
  } catch (error) {
    if (!isUltimateError(error) || error.code !== 'X_AUTH_WRITE_FAILED') throw error;
    const { provider, providerAccountId } = input.profile;
    // A failed read answers "no winner": the write's own error is the one worth reporting.
    const winner = await auth.adapter.findAccount(provider, providerAccountId).catch(() => null);
    if (winner === null) throw error;
    return { user: await userForAccount(auth, winner), made: true };
  }
}

interface ResolvedUser {
  readonly user: AuthUser;
  /** Whether this identity's own first sign-in made the account, rather than joining one. */
  readonly made: boolean;
}

/**
 * Resolve the identity to a user: an already-linked account first, then an existing account
 * with the same address, then a fresh user — and a fresh user only for a provider-verified address.
 *
 * An address alone is not proof of ownership on either side. Attaching a provider identity to a
 * local account that never verified its own email hands the login to whoever registered that
 * address first, so both halves must have proven it before they are treated as one person.
 *
 * An issuer the app gave no `emailDomains` proves less than that: it links to nothing another org or
 * another provider answers for, and an account it made is opened by nobody who only proved the
 * address (`oauth-link-rules.ts`).
 *
 * `auth.link` is the app's one say in that. `'never'` skips the address step entirely and refuses
 * a collision; `'verified-email'` — the default — is the both-halves-proven rule below.
 */
async function resolveUser(
  auth: Auth,
  input: OAuthSignInInput,
  linked: AuthAccount | null,
): Promise<ResolvedUser> {
  const { provider, emailVerified } = input.profile;
  const email = profileEmail(input.profile);
  if (linked !== null) return { user: await userForAccount(auth, linked), made: false };

  if (email === null) return { user: await createUserFor(auth, input), made: true };
  const existing = await auth.adapter.findUserByEmail(email);
  if (existing === null) return await createOrJoin(auth, input);
  if (existing.disabledAt !== null) throw loginFailed();
  // The provider did not vouch for the address, so nothing here proves the two are one person.
  if (!emailVerified) throw loginFailed();
  // Only past that line is the caller known to own the address, which is what makes naming the
  // collision safe. Refusing `'never'` any earlier answered an UNVERIFIED provider address with a
  // distinct code and a `meta.email` where `'verified-email'` answers `loginFailed()` — so the
  // strict policy confirmed an account exists at an address its caller never proved. `disabledAt`
  // above is generic and reveals nothing, which is why it can be asked first.
  if (auth.link === 'never') throw oauthLinkingDisabled(provider, email);
  const joined = { user: existing, made: false };
  const accounts = await auth.adapter.listAccounts(existing.id);
  // Whoever stamped the row since: an app's own "verify your email" is clicked by the address's
  // owner, on an account the issuer that made it still signs in to.
  const maker = unprovenMaker(existing, accounts);
  if (maker !== null) {
    if (mayOpenHeld(existing, maker, provider, input.grants)) return joined;
    throw oauthAddressHeld(maker, email);
  }
  // Its own account, made before the app named the domains that prove it now.
  const own = ({ provider: by, unprovenEmail }: AuthAccount): boolean =>
    by === provider && unprovenEmail === email;
  if (accounts.some(own)) return joined;
  // It did vouch, and the local account never did: say so, because this caller owns the address.
  // However empty the row looks. A sign-in cut before its stamp and an account whose owner signed
  // out read the same: sessions and passkeys are deleted, and nothing stored says they existed.
  if (existing.emailVerifiedAt === null) {
    throw oauthAccountNotLinked(provider, email, existing.passwordHash !== null);
  }
  if (!isUnscopedIssuer(input.profile)) return joined;
  if (!unscopedIssuerMayLink(existing, accounts, provider, input.grants)) {
    throw oauthIssuerUnscoped(provider, email);
  }
  logger.warn('auth.oauth.linked_without_email_domains', {
    provider,
    userId: existing.id,
    seam: 'oidcLogin(auth, { emailDomains })',
  });
  return joined;
}

function accountFor(
  auth: Auth,
  userId: string,
  input: OAuthSignInInput,
  unprovenEmail: string | undefined,
): AuthAccount {
  return {
    id: uuidV7(auth.clock),
    userId,
    provider: input.profile.provider,
    providerAccountId: input.profile.providerAccountId,
    // `null`, deliberately — this package does not persist a provider credential.
    //
    // `x_accounts.access_token` and `refresh_token` held live provider tokens in the CLEAR, under
    // a `tables.ts` header promising "no column holds a plaintext secret", and NOTHING read either
    // one back: `oauth-profile.ts` uses the token from the exchange, in flight, and
    // `packages/auth/CLAUDE.md` states that refresh is not implemented. Declared and never wired
    // — the same deletion this repo already ran for `jobs.driver`, except this one made a database
    // dump into a set of usable third-party credentials.
    //
    // The TYPE keeps both fields: `AuthAccount` is the documented adapter seam, and an app that
    // deliberately stores tokens implements `linkAccount` itself. What changed is what the
    // framework writes.
    accessToken: null,
    refreshToken: null,
    expiresAt: input.tokens.expiresAt,
    createdAt: auth.clock.now(),
    ...(unprovenEmail === undefined ? {} : { unprovenEmail }),
  };
}

/**
 * Mints the session for an identity the provider has already proven. MFA still applies: an
 * enrolled second factor is the user's rule, not the password path's rule.
 */
export async function signInWithOAuth(auth: Auth, input: OAuthSignInInput): Promise<LoginResult> {
  const provider = input.profile.provider;
  if (!auth.providers.includes(provider)) {
    throw new ConfigInvalidError({
      cause: `${provider} is not in defineAuth({ providers }), so a ${provider} identity cannot sign in`,
      fix: `defineAuth({ adapter, providers: [${renderFixLiteral(provider, "'<id>'")}] })   // beside the ids already there — or stop offering the ${provider} button`,
      meta: { provider, enabled: [...auth.providers] },
    });
  }

  const linked = await auth.adapter.findAccount(provider, input.profile.providerAccountId);
  const { user: resolved, made } = await resolveUser(auth, input, linked);
  const granted =
    input.grants === undefined ? resolved : await applyGrants(auth, resolved, input.grants);
  const unscoped = isUnscopedIssuer(input.profile);
  // This sign-in, for this address: what the app said since of the issuer that made the account is
  // proof from the next sign-in on, never of an address the row was given meanwhile.
  const proves =
    !unscoped && input.profile.emailVerified && profileEmail(input.profile) === granted.email;
  // An account just joined, or never stamped — or signed in to by an issuer the app may have named
  // the domains of since it was linked. A built-in needed none, so its sign-ins do not read for it.
  const mayBeHeld =
    linked === null || granted.emailVerifiedAt === null || isRegisteredIssuer(provider);
  if (proves && !made && mayBeHeld) await clearUnproven(auth, granted);
  const user =
    proves && granted.emailVerifiedAt === null
      ? await stampVerified(auth, granted, provider)
      : granted;
  let unproven: string | undefined;
  if (!proves && linked !== null) unproven = await unprovenEmailOf(auth, user, linked);
  else if (made && unscoped) unproven = user.email;
  // Linked before the MFA gate on purpose: the second factor is finished on another request,
  // and that request must find the identity already attached. A re-link refreshes the tokens
  // and keeps the row's own identity — the provider account never changes hands.
  const account = accountFor(auth, user.id, input, unproven);
  await auth.adapter.linkAccount(
    linked === null ? account : { ...account, id: linked.id, createdAt: linked.createdAt },
  );

  if (user.mfaSecret !== null) throw await mfaChallengeRequired(auth, user.id);

  const issued = await createSession(auth.sessions, {
    userId: user.id,
    ip: input.ip ?? null,
    userAgent: input.userAgent,
    mfaSatisfied: true,
  });
  return {
    actor: resolveActor({ kind: 'user', user, session: issued.session }),
    session: issued.session,
    token: issued.token,
    cookie: sessionCookie(issued.token, auth.sessions.policy),
  };
}

export interface CompleteOAuthLoginInput {
  readonly handshake: OAuthHandshake;
  readonly callback: OAuthCallback;
  /** Defaults to the two env vars named in the provider table. */
  readonly credentials?: OAuthClientCredentials | undefined;
  /** Injected in tests; production uses the global. */
  readonly fetch?: OAuthFetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly ip?: string | null | undefined;
  readonly userAgent?: string | null | undefined;
  /** The app's grant seam. Called once, after the profile is proven. */
  readonly resolveGrants?: ResolveOAuthGrants | undefined;
  /**
   * What the id token's signature is checked against — `exchangeOAuthCode`'s `keys`. Default:
   * the provider's published key set when it has a `jwksUri`, token-endpoint TLS when it has none.
   */
  readonly idTokenKeys?: IdTokenKeys | undefined;
}

/** Callback → session, in one call: exchange, identify, sign in. */
export async function completeOAuthLogin(
  auth: Auth,
  input: CompleteOAuthLoginInput,
): Promise<LoginResult> {
  const provider = input.handshake.provider;
  const tokens = await exchangeOAuthCode(input.handshake, input.callback, {
    credentials: input.credentials ?? oauthCredentials(provider),
    clock: auth.clock,
    fetch: input.fetch,
    timeoutMs: input.timeoutMs,
    keys: input.idTokenKeys,
  });
  const options = { fetch: input.fetch, timeoutMs: input.timeoutMs };
  const { profile, userinfo } = await readOAuthProfile(provider, tokens, options);
  const grants =
    input.resolveGrants === undefined
      ? undefined
      : await input.resolveGrants(profile, oauthGrantContext(profile, tokens, options, userinfo));
  return await signInWithOAuth(auth, {
    profile,
    tokens,
    ip: input.ip,
    userAgent: input.userAgent,
    ...(grants === undefined ? {} : { grants }),
  });
}

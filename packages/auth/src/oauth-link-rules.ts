// Single responsibility: whose word about an address counts. Whether an identity nobody linked yet
// may become an account that already holds its address, and — asked at every other door too, a mailed
// link, a reset, an invite — whether an account is one an unproven issuer made for itself.

import { renderCauseValue } from '@ultimat3/core';
import type { AuthAccount, AuthUser } from './adapter';
import type { Auth } from './auth';
import { AuthError } from './errors';
import { BUILTIN_OAUTH_PROVIDER_IDS } from './oauth-builtins';
import type { OAuthGrants } from './oauth-login';
import type { OAuthProfile } from './oauth-profile';
import { hasOAuthProvider, issuerProvenFor } from './oauth-registry';

/**
 * An issuer with no `emailDomains`, and an account another org or another issuer answers for. The
 * address rides in `meta`, never in `cause`, as in every refusal beside this one.
 */
export const oauthIssuerUnscoped = (provider: string, email: string): AuthError =>
  new AuthError({
    code: 'X_UNAUTHENTICATED',
    cause: `an account outside this sign-in's org, or of another identity provider, holds this address, and ${provider} was given no emailDomains, so nothing says ${provider} may vouch for it`,
    fix: "oidcLogin(auth, { issuer, emailDomains: ['corp.example'] })   // the exact domains this issuer owns; discoverOAuthProvider and oidcIdentityProvider take the same option — or return the account's own orgId from toActor",
    meta: { provider, email },
  });

/** An issuer the app registered itself: the only kind whose word is proven, or not, by a setting. */
export const isRegisteredIssuer = (provider: string): boolean =>
  hasOAuthProvider(provider) && !BUILTIN_OAUTH_PROVIDER_IDS.includes(provider);

/**
 * Whether the issuer's word about an address stands on nothing the app stated: one the app
 * registered itself, with no `emailDomains`. The two built-ins verify addresses for the public, and
 * a provider outside the OAuth registry (SAML) made its own statement before the profile existed.
 */
export const isUnscopedIssuer = (profile: OAuthProfile): boolean =>
  profile.emailDomains === undefined && isRegisteredIssuer(profile.provider);

/**
 * Whether an unscoped issuer may link to `user`. Its admin can assert any address, so it never
 * reaches an account somebody else answers for: one in an org this sign-in does not name, or one
 * with no org that another provider signs in. Nor does an issuer that signs people in to an org — a
 * customer's own, as a rule — reach an account outside every org: only the app's own sign-in, which
 * names none, does. An account it is already linked to is its own.
 */
export function unscopedIssuerMayLink(
  user: AuthUser,
  linked: readonly AuthAccount[],
  provider: string,
  grants: OAuthGrants = {},
): boolean {
  if (user.orgId !== null && user.orgId === grants.orgId) return true;
  if (linked.some((account) => account.provider === provider)) return true;
  return user.orgId === null && (grants.orgId ?? null) === null && linked.length === 0;
}

/**
 * An account whose address nothing proved but an issuer with no `emailDomains` for it, asked for by
 * somebody who proved the address another way. The issuer's admin can sign in to it, so the two are
 * not one person until the app says that issuer owns the domain. Named, as every refusal to a caller
 * who owns the address is; the address rides in `meta`.
 */
export const oauthAddressHeld = (issuer: string, email: string): AuthError =>
  new AuthError({
    code: 'X_UNAUTHENTICATED',
    cause: `the account at this address was made by ${renderCauseValue(issuer)}, which was given no emailDomains that cover it, so nothing says it belongs to the person asking`,
    fix: "oidcLogin(auth, { issuer, emailDomains: ['corp.example'] })   // on that issuer, when it owns the address's domain: its next sign-in proves the address, and every other way in opens. When it does not own it, the account is not this person's: wiki/Auth.md, \"An account an issuer made\", frees the address",
    callerFix: 'sign in the way this account was first opened, or ask the administrator',
    meta: { issuer, email },
  });

/** One sign-in wrote the user and then its link: an earlier release's two writes, one request apart. */
const MADE_TOGETHER_MS = 60_000;

/**
 * Whether `account` is the identity `user` was made by, on an unproven issuer's word alone. What the
 * app says of the issuer TODAY comes first, then what the link recorded, while the address is still
 * that one. A link made before that was recorded is judged by its age, and not at all once a proven
 * provider signs in to the account too. Never so for a recorded one: whoever holds the account may
 * have connected a provider of their own.
 */
const madeUnproven = (
  user: AuthUser,
  account: AuthAccount,
  linked: readonly AuthAccount[],
): boolean => {
  const proven = issuerProvenFor(account.provider, user.email);
  if (proven === true) return false;
  if (account.unprovenEmail !== undefined) return account.unprovenEmail === user.email;
  return (
    proven === false &&
    Math.abs(account.createdAt.getTime() - user.createdAt.getTime()) <= MADE_TOGETHER_MS &&
    !linked.some(({ provider }) => issuerProvenFor(provider, user.email) === true)
  );
};

/** The issuer that made `user` for itself, or `null` when more than its word says whose it is. */
export const unprovenMaker = (user: AuthUser, linked: readonly AuthAccount[]): string | null =>
  linked.find((account) => madeUnproven(user, account, linked))?.provider ?? null;

/**
 * Whether `provider` may open an account an unproven issuer made. Its maker may, under any subject:
 * a client re-registered at the IdP renames everyone. So may an issuer the app maps to the same org,
 * which moved to another IdP. A built-in never by its org: what the app grants a public sign-in may
 * be read off this very row.
 */
export const mayOpenHeld = (
  user: AuthUser,
  maker: string | null,
  provider: string,
  grants: OAuthGrants = {},
): boolean =>
  provider === maker ||
  (!BUILTIN_OAUTH_PROVIDER_IDS.includes(provider) &&
    user.orgId !== null &&
    user.orgId === grants.orgId);

/**
 * The address to record on an identity's link: the one its account was made with on an unproven
 * word, until its issuer is proven for it. An earlier release's link is judged once, here.
 */
export async function unprovenEmailOf(
  auth: Auth,
  user: AuthUser,
  account: AuthAccount,
): Promise<string | undefined> {
  if (account.unprovenEmail !== undefined) return account.unprovenEmail;
  // Only a registered issuer's link can be one; a built-in's sign-in is not made to read for it.
  if (issuerProvenFor(account.provider, user.email) !== false) return undefined;
  const linked = await auth.adapter.listAccounts(user.id);
  return madeUnproven(user, account, linked) ? user.email : undefined;
}

/** An identity proven for `user`'s address signed in: no link says otherwise from here on. */
export async function clearUnproven(auth: Auth, user: AuthUser): Promise<void> {
  for (const { unprovenEmail, ...account } of await auth.adapter.listAccounts(user.id)) {
    if (unprovenEmail === user.email) await auth.adapter.linkAccount(account);
  }
}

/** The refusal of every door that proves an address and holds no session on the account at it. */
export async function assertNotHeld(auth: Auth, user: AuthUser): Promise<void> {
  const issuer = unprovenMaker(user, await auth.adapter.listAccounts(user.id));
  if (issuer !== null) throw oauthAddressHeld(issuer, user.email);
}

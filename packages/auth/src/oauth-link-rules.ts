// Single responsibility: whether an identity nobody linked yet may become an account that already
// holds its address — the question `oauth-login.ts` asks past "both sides verified it": is the
// issuer one whose word about the address counts.

import type { AuthUser } from './adapter';
import type { Auth } from './auth';
import { AuthError } from './errors';
import { BUILTIN_OAUTH_PROVIDER_IDS } from './oauth-builtins';
import type { OAuthGrants } from './oauth-login';
import type { OAuthProfile } from './oauth-profile';
import { hasOAuthProvider } from './oauth-registry';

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

/**
 * Whether the issuer's word about an address stands on nothing the app stated: one the app
 * registered itself, with no `emailDomains`. The two built-ins verify addresses for the public, and
 * a provider outside the OAuth registry (SAML) made its own statement before the profile existed.
 */
export const isUnscopedIssuer = (profile: OAuthProfile): boolean =>
  profile.emailDomains === undefined &&
  hasOAuthProvider(profile.provider) &&
  !BUILTIN_OAUTH_PROVIDER_IDS.includes(profile.provider);

/**
 * Whether an unscoped issuer may link to `user`. Its admin can assert any address, so it never
 * reaches an account somebody else answers for: one in an org this sign-in does not name, or one
 * with no org that another provider signs in. Nor does an issuer that signs people in to an org — a
 * customer's own, as a rule — reach an account outside every org: only the app's own sign-in, which
 * names none, does. An account it is already linked to is its own.
 */
export async function unscopedIssuerMayLink(
  auth: Auth,
  user: AuthUser,
  provider: string,
  grants: OAuthGrants = {},
): Promise<boolean> {
  if (user.orgId !== null && user.orgId === grants.orgId) return true;
  const linked = await auth.adapter.listAccounts(user.id);
  if (linked.some((account) => account.provider === provider)) return true;
  return user.orgId === null && (grants.orgId ?? null) === null && linked.length === 0;
}

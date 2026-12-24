// Single responsibility: what the app's grant seam said at this sign-in, written to an account that
// already exists. Only what it named, and only when it differs; and when the sign-in takes the account
// out of the org it was in, nothing that was held there goes along.

import { logger } from '@ultimat3/core';
import type { AuthUser } from './adapter';
import type { Auth } from './auth';
import type { OAuthGrants } from './oauth-login';
import { removeFromOrg } from './org-removal';

/**
 * An unconditional `updateUser` would make every SSO login a write, which is the same mistake
 * `verifySession` used to make on every request. So the seam's fields are written when they differ,
 * and a field it left out stays as it is.
 *
 * One exception: a sign-in that takes the account OUT of the org it was in, to another or to none.
 * What it held there was that org's to give, so whatever the seam does not name is cleared, as an
 * invite clears it: the owner of one org is not the owner of the next. An account in no org yet that
 * joins its first keeps what it was given. Moved to ANOTHER org their keys for this one are refused, not
 * revoked: an app that takes them out of the next one by hand revokes those too (`wiki/Auth.md`).
 *
 * `null`: nothing was written, because the account is not in the org any more that `user` was read in
 * (an invite was accepted meanwhile, another tab signed in). What to clear was judged on that row, so
 * the caller reads again.
 */
export async function applyGrants(
  auth: Auth,
  user: AuthUser,
  provider: string,
  grants: OAuthGrants,
): Promise<AuthUser | null> {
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
  const left = user.orgId !== null && !unchanged(grants.orgId, user.orgId);
  const { roles = left ? [] : undefined, scopes = left ? [] : undefined } = grants;
  const patch = {
    ...(grants.orgId === undefined ? {} : { orgId: grants.orgId ?? null }),
    ...(roles === undefined ? {} : { roles }),
    ...(scopes === undefined ? {} : { scopes }),
    ...(left ? { permissions: [] } : {}),
    ...(grants.externalId === undefined ? {} : { externalId: grants.externalId ?? null }),
  };
  // Out of every org, and an owner in none is not refused by `verifyApiKey`: the keys end with the
  // membership, first and in its one statement. Stopped after it, the person is in no org with no
  // role, and the next sign-in writes what the seam names.
  const out = left && user.orgId !== null && (grants.orgId ?? null) === null;
  if (out && !(await removeFromOrg(auth, user.id, user.orgId))) return null;
  const patched = await auth.adapter.updateUser(user.id, patch, {
    orgId: out ? null : user.orgId,
  });
  if (left && (out || patched !== null)) warnCleared(user, provider, grants);
  return patched;
}

/** Somebody who could do something yesterday and can do nothing today asks why: the log says it. */
function warnCleared(user: AuthUser, provider: string, grants: OAuthGrants): void {
  const cleared = [
    ...(grants.roles === undefined && user.roles.length > 0 ? ['roles'] : []),
    ...(grants.scopes === undefined && user.scopes.length > 0 ? ['scopes'] : []),
    ...(user.permissions.length > 0 ? ['permissions'] : []),
  ];
  if (cleared.length === 0) return;
  logger.warn('auth.oauth.org_change_cleared_grants', {
    provider,
    userId: user.id,
    cleared,
    seam: 'oauthLogin(auth, { resolveGrants })',
  });
}

// Single responsibility: whether an account that never proved its address can already be signed in
// to. Whoever made it chose that way in, and nothing says the address is theirs, so a proof of the
// address that comes with no session on the account may not add a grant to it.

import type { AuthUser } from './adapter';
import type { Auth } from './auth';
import { sessionExpiry } from './session';

/** Any one of the ways in the operator's recovery closes (`wiki/Auth.md`), live right now. */
export async function unverifiedWithWayIn(auth: Auth, user: AuthUser): Promise<boolean> {
  if (user.emailVerifiedAt !== null) return false;
  if (user.passwordHash !== null) return true;
  const { adapter, sessions } = auth;
  const now = auth.clock.now();
  if ((await adapter.listPasskeys(user.id)).length > 0) return true;
  if ((await adapter.listAccounts(user.id)).length > 0) return true;
  // Ended ones are nobody's way in, and a row outlives its expiry until something purges it.
  const live = (await adapter.listSessions(user.id)).some((session) => {
    const { absoluteExpired, idleExpired } = sessionExpiry(session, sessions.policy, now);
    return !absoluteExpired && !idleExpired;
  });
  if (live) return true;
  return (await adapter.listApiKeys(user.id)).some(
    ({ revokedAt, expiresAt }) => revokedAt === null && (expiresAt === null || now < expiresAt),
  );
}

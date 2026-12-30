// Single responsibility: changing what a user may do, and ending the credentials issued under the
// old answer — the caller's session is rotated on any privilege change, and a changed password
// ends every other session the user holds.

import type { AuthUser, UserInOrg, UserPatch } from './adapter';
import { sweepAfterCommit, writesInTransaction } from './after-commit';
import type { Auth } from './auth';
import { authWriteFailed } from './errors';
import { assertNotHeld } from './oauth-link-rules';
import {
  type IssuedSession,
  remainingMaxAgeSeconds,
  rotateSession,
  sessionCookie,
} from './session';
import { endUserSessions } from './session-events';

/**
 * The fields whose change invalidates whatever the current cookie was issued under. `roles`,
 * `permissions` and `scopes` are what an actor is built from; `passwordHash` is the credential
 * itself; `orgId` moves every tenant-scoped read the session can perform.
 */
const PRIVILEGE_FIELDS = ['roles', 'permissions', 'scopes', 'orgId', 'passwordHash'] as const;

export interface UpdatePrivilegesResult {
  readonly user: AuthUser;
  /**
   * The replacement session, present only when a current session was passed AND a privilege field
   * actually changed. Set `cookie` on the response — the old id is already deleted, so a caller
   * that drops this signs the user out rather than leaving a stale-privilege cookie live.
   */
  readonly session?: IssuedSession | undefined;
  readonly cookie?: string | undefined;
  /** Which of `PRIVILEGE_FIELDS` the patch actually named. Empty means nothing rotated. */
  readonly changed: readonly string[];
  /**
   * Sessions a `passwordHash` change ended. Zero for every other patch. Inside a `withTransaction` the
   * ones opened beside it are ended once it has committed, too late to be counted here.
   */
  readonly sessionsRevoked: number;
}

const changedFields = (patch: UserPatch): readonly string[] =>
  PRIVILEGE_FIELDS.filter((field) => patch[field] !== undefined);

/**
 * Apply the patch, then mint a new session id for the caller's own session when the patch touched
 * privilege. Rotation is not about propagation — `authenticate` re-reads the user row on every
 * request, so a revoked role takes effect on the very next one with no token-expiry lag, which is
 * a better property than any claims-in-a-JWT design. It is about fixation: whoever planted or
 * lifted the old cookie before the grant must not inherit the grant with it.
 *
 * `session` is optional because the common caller is an admin changing somebody ELSE's roles, and
 * there is no cookie of theirs to rotate. That case wants `revokeUserSessions()` instead, and the
 * two are deliberately separate calls — silently killing an operator's own session mid-request is
 * not something a role edit should decide on its own.
 *
 * A `passwordHash` change is the exception, and it decides for itself: the password is what every
 * OTHER session of this user was issued under, so they all end here. The caller's own session —
 * passed in, and this user's — is the one that survives (rotated, or kept when rotation is off);
 * with no session of the user's own, as in a reset or an admin's change, none survives. A changed
 * password that left a lifted cookie working would not have changed anything for whoever holds it.
 */
export async function updatePrivileges(
  auth: Auth,
  userId: string,
  patch: UserPatch,
  session?: IssuedSession['session'] | undefined,
): Promise<UpdatePrivilegesResult> {
  const updated = await changePrivileges(auth, userId, { patch, session });
  if (updated === null) throw authWriteFailed('updateUser', 'x_users');
  return updated;
}

/**
 * `from` is the org the patch was decided for: the write is `updateUser`'s third argument's, and `null` where
 * the account has moved. Never with a password, by type: that one ends sessions before it is written, so a
 * write refused then would have signed the person out for nothing.
 */
export type PrivilegeChange = { readonly session?: IssuedSession['session'] | undefined } & (
  | { readonly patch: UserPatch; readonly from?: undefined }
  | {
      readonly patch: UserPatch & { readonly passwordHash?: undefined };
      readonly from: UserInOrg;
    }
);

/** `updatePrivileges` for a caller that reads `null`, nothing written, itself. Not on `index.ts`. */
export async function changePrivileges(
  auth: Auth,
  userId: string,
  { patch, session, from }: PrivilegeChange,
): Promise<UpdatePrivilegesResult | null> {
  const changed = changedFields(patch);
  const own = session !== undefined && session.userId === userId ? session : undefined;
  const credentialChanged = changed.includes('passwordHash');
  // A reset proves the inbox, not that the account at the address is its owner's: on one an unproven
  // issuer made, the new password would be a second key beside that issuer's. Signed in, it is theirs.
  if (typeof patch.passwordHash === 'string' && own === undefined) {
    const holder = await auth.adapter.findUserById(userId);
    if (holder !== null) await assertNotHeld(auth, holder);
  }
  let sessionsRevoked = 0;
  // With no transaction to hold them together the write and the sweep below are two commits, and a process
  // that died between them would leave every session of the old password good beside the new one. Ended before
  // it as well, what a crash leaves is people signed out. An adapter that cannot say it writes in a
  // transaction (a wrapper of the app's own) is swept here inside one too. That costs two deletes and one more
  // announcement, and it takes the sessions before the account: a password change and an enrolment of one
  // person in two such transactions can deadlock, where Postgres breaks one off (`X_DB_SERIALIZATION_FAILURE`).
  if (credentialChanged && !writesInTransaction(auth.adapter)) {
    sessionsRevoked += await endUserSessions(auth.adapter, userId, own?.id ?? null);
  }
  const user = await auth.adapter.updateUser(userId, patch, from);
  if (user === null) return null;
  if (changed.length === 0) return { user, changed, sessionsRevoked: 0 };
  // Said before the sweeps and the rotation: one of them may throw, and the caller commit all the same.
  if (credentialChanged) sweepAfterCommit(auth.adapter, userId, own?.id ?? null);

  // Every OTHER session ends BEFORE the rotation, keyed on the caller's current id (which the
  // rotation deletes anyway). Rotation refuses a session that is already gone, and a password
  // change must not leave the lifted cookies it was made to kill alive because of that refusal.
  if (credentialChanged) {
    sessionsRevoked += await endUserSessions(auth.adapter, userId, own?.id ?? null);
  }
  const issued =
    own !== undefined && auth.sessions.policy.rotateOnPrivilegeChange
      ? await rotateSession(auth.sessions, own)
      : undefined;
  // And once more AFTER it: a login that landed between the early sweep and the rotation was minted
  // under the old password too. The early sweep stays — it is what still runs when rotation
  // refuses a session that is already gone — and this one keeps only the replacement.
  if (credentialChanged && own !== undefined) {
    sessionsRevoked += await endUserSessions(auth.adapter, userId, issued?.session.id ?? own.id);
  }
  if (issued === undefined) return { user, changed, sessionsRevoked };
  return {
    user,
    changed,
    sessionsRevoked,
    session: issued,
    // The rotated session keeps the old ceiling, so the cookie's `Max-Age` counts down to it too.
    cookie: sessionCookie(issued.token, auth.sessions.policy, {
      maxAgeSeconds: remainingMaxAgeSeconds(issued.session, auth.sessions.clock.now()),
    }),
  };
}

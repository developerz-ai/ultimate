// Single responsibility: taking a credential away, at the three blast radii an incident actually
// has — one person, one tenant, everything issued before an instant.
//
// `deleteOtherSessions` was the only one of the three the seam could express, so "kill every
// session in this org, now" was a per-user loop over an enumeration the adapter could not do, or a
// `TRUNCATE` that killed every other tenant with it. Doing nothing meant thirty days, which is the
// absolute TTL.

import { logger } from '@ultimat3/core';
import type { AuthSession, AuthUser } from './adapter';
import type { Auth } from './auth';
import { authWriteFailed } from './errors';
import { announceSessionEvent, endUserSessions, hasSessionListeners } from './session-events';

/**
 * Every revocation is logged before it runs, with the reason the caller gave. An incident review
 * asks "who killed these sessions and why" and a `delete` with no line answers neither; the reason
 * is a required argument for the same rule `crossTenant()` requires one.
 */
const record = (operation: string, scope: string, reason: string): void => {
  logger.warn('auth.revocation', { operation, scope, reason });
};

/** Every session this user holds, their current one included. Returns how many died. */
export async function revokeUserSessions(
  auth: Auth,
  userId: string,
  reason: string,
): Promise<number> {
  record('revokeUserSessions', userId, reason);
  return await endUserSessions(auth.adapter, userId, null);
}

/**
 * Every session held by every member of one org. The 03:00 answer to a confirmed credential
 * compromise in one tenant, and the one thing the seam could not express at all.
 *
 * The `ended-for-org` event must precede the delete: a listener that fails there leaves every
 * session in the tenant alive for a retry. That event's membership read is a snapshot, so a user
 * joining after it would have their sessions deleted with no cleanup announced. Read membership
 * again after the delete and announce `ended-for-user` for only those late joiners: their
 * sessions have just gone, so a listener failing there cannot resurrect them.
 */
export async function revokeOrgSessions(
  auth: Auth,
  orgId: string,
  reason: string,
): Promise<number> {
  record('revokeOrgSessions', orgId, reason);
  const listening = hasSessionListeners();
  let announced: readonly string[] = [];
  if (listening) {
    const members = await auth.adapter.listUsersByOrg(orgId, { includeDisabled: true });
    announced = members.map((member) => member.id);
    await announceSessionEvent({ kind: 'ended-for-org', orgId, userIds: announced });
  }
  const deleted = await auth.adapter.deleteSessionsForOrg(orgId);
  if (listening && deleted > 0) {
    const current = await auth.adapter.listUsersByOrg(orgId, { includeDisabled: true });
    // Snapshot the second read too: a listener is awaited while membership can change again.
    const before = new Set(announced);
    const late = current.map((member) => member.id).filter((id) => !before.has(id));
    for (const userId of new Set(late)) {
      await announceSessionEvent({ kind: 'ended-for-user', userId, keepSessionId: null });
    }
  }
  return deleted;
}

/**
 * Everything minted before an instant. The sweep that follows a rotated `SESSION_SECRET` or a
 * suspected dump: it needs no enumeration of users, so it is the one that works when the list of
 * affected accounts is exactly what is not known yet.
 *
 * When the adapter can list the matching rows, the event names them before the delete, so a push
 * listener can remove exactly the devices on those sessions and leave live ones alone. A session
 * created between that read and the delete is named in a per-user follow-up before the delete, the
 * same fence `revokeOrgSessions` uses for a late joiner.
 */
export async function revokeSessionsCreatedBefore(
  auth: Auth,
  before: Date,
  reason: string,
): Promise<number> {
  record('revokeSessionsCreatedBefore', before.toISOString(), reason);
  const listening = hasSessionListeners();
  let announced: readonly AuthSession[] = [];
  if (listening && auth.adapter.listSessionsCreatedBefore !== undefined) {
    announced = await auth.adapter.listSessionsCreatedBefore(before);
  }
  const sessionIds = announced.map((session) => session.id);
  const userIds = [...new Set(announced.map((session) => session.userId))];
  await announceSessionEvent({
    kind: 'ended-before',
    before: new Date(before.getTime()),
    ...(auth.adapter.listSessionsCreatedBefore !== undefined ? { sessionIds, userIds } : {}),
  });
  if (listening && auth.adapter.listSessionsCreatedBefore !== undefined) {
    // Re-read after the announcement: a session minted while listeners ran was not in the first
    // snapshot, but the delete below will take it. Announce it per user before that delete, so a
    // failing listener leaves both the session and its device alive for a retry.
    const current = await auth.adapter.listSessionsCreatedBefore(before);
    const beforeIds = new Set(sessionIds);
    const late = current.filter((session) => !beforeIds.has(session.id));
    for (const userId of new Set(late.map((session) => session.userId))) {
      await announceSessionEvent({ kind: 'ended-for-user', userId, keepSessionId: null });
    }
  }
  return await auth.adapter.deleteSessionsCreatedBefore(before);
}

export interface DisabledUser {
  readonly user: AuthUser;
  readonly sessionsRevoked: number;
  /** Live api keys this user owned, now revoked. A key is the owner's credential too. */
  readonly apiKeysRevoked: number;
}

/**
 * `disabledAt` is read by `login`, by `authenticate`, by `verifyApiKey` and by the OAuth path.
 *
 * Stamping the column is not enough on its own: every one of those readers re-reads the user row,
 * so a disabled account stops working on its next request, but the live session rows are still
 * there and still slide, and the api keys still read as live in every listing. Both go in the
 * same call, in that order — stamp first, so a request racing the revocation finds the row
 * already disabled. Re-enabling restores neither.
 *
 * The log line is written before the first write, as every revocation's is: an incident review
 * must find the reason even when the write that followed it failed.
 */
export async function disableUser(
  auth: Auth,
  userId: string,
  reason: string,
): Promise<DisabledUser> {
  record('disableUser', userId, reason);
  const now = auth.clock.now();
  const user = await auth.adapter.updateUser(userId, { disabledAt: now });
  // No row came back: either there is no such user, or the adapter did not return the update.
  // Both mean the account is not known to be disabled, and reporting success would be a lie.
  if (user === null) throw authWriteFailed('updateUser', 'x_users');
  const sessionsRevoked = await endUserSessions(auth.adapter, userId, null);
  let apiKeysRevoked = 0;
  for (const key of await auth.adapter.listApiKeys(userId)) {
    if (key.revokedAt !== null) continue;
    if (await auth.adapter.revokeApiKey(key.id, now)) apiKeysRevoked += 1;
  }
  return { user, sessionsRevoked, apiKeysRevoked };
}

/** The inverse. No sessions are restored — a re-enabled account signs in again, deliberately. */
export async function enableUser(auth: Auth, userId: string): Promise<AuthUser | null> {
  return await auth.adapter.updateUser(userId, { disabledAt: null });
}

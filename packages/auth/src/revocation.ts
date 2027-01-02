// Single responsibility: taking a credential away, at the three blast radii an incident actually
// has — one person, one tenant, everything issued before an instant.
//
// `deleteOtherSessions` was the only one of the three the seam could express, so "kill every
// session in this org, now" was a per-user loop over an enumeration the adapter could not do, or a
// `TRUNCATE` that killed every other tenant with it. Doing nothing meant thirty days, which is the
// absolute TTL.

import { logger } from '@ultimat3/core';
import type { AuthSession, AuthUser } from './adapter';
import { writeEndingSessions } from './after-commit';
import type { Auth } from './auth';
import { authWriteFailed } from './errors';
import {
  announceSessionEvent,
  announceThen,
  endUserSessions,
  hasSessionListeners,
  inOneSweep,
  sessionIdsOf,
  sweptTwice,
} from './session-events';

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
  const { adapter } = auth;
  const end = () => sweptTwice(() => adapter.deleteSessionsForOrg(orgId));
  if (!hasSessionListeners()) return await end();
  const memberIds = async (): Promise<readonly string[]> =>
    (await adapter.listUsersByOrg(orgId, { includeDisabled: true })).map(({ id }) => id);
  const userIds = await memberIds();
  const deleted = await announceThen(
    { kind: 'ended-for-org', orgId, userIds },
    sessionIdsOf(adapter, userIds),
    end,
  );
  if (deleted > 0) {
    // Snapshot the second read too: a listener is awaited while membership can change again.
    const before = new Set(userIds);
    const late = (await memberIds()).filter((id) => !before.has(id));
    await inOneSweep(async () => {
      for (const userId of new Set(late)) {
        await announceSessionEvent(
          { kind: 'ended-for-user', userId, keepSessionId: null },
          { listSessionIds: sessionIdsOf(adapter, [userId]) },
        );
      }
    });
  }
  return deleted;
}

/**
 * Everything minted before an instant. The sweep that follows a rotated `SESSION_SECRET` or a
 * suspected dump: it needs no enumeration of users, so it is the one that works when the list of
 * affected accounts is exactly what is not known yet.
 *
 * Take `before` from the database (`select now()`). Its clock dates a session, and `new Date()` on a
 * machine that is behind it leaves the newest ones alive.
 *
 * When the adapter can list the matching rows, each one is announced as `ended` before the delete,
 * so a push listener removes exactly the devices on those sessions and leaves live ones alone. The
 * list is read again after the listeners ran: a session rotated meanwhile keeps its old `createdAt`,
 * so its new id is swept too, and is announced before the delete takes it. `ended-before` follows,
 * as it always has, for a listener that keys on the cutoff.
 */
export async function revokeSessionsCreatedBefore(
  auth: Auth,
  before: Date,
  reason: string,
): Promise<number> {
  record('revokeSessionsCreatedBefore', before.toISOString(), reason);
  const list = auth.adapter.listSessionsCreatedBefore?.bind(auth.adapter);
  await inOneSweep(async () => {
    if (list !== undefined && hasSessionListeners()) {
      const first = await list(before);
      await announceEnded(first);
      const named = new Set(first.map((session) => session.id));
      await announceEnded((await list(before)).filter((session) => !named.has(session.id)));
    }
    await announceSessionEvent({ kind: 'ended-before', before: new Date(before.getTime()) });
  });
  return await sweptTwice(() => auth.adapter.deleteSessionsCreatedBefore(before));
}

async function announceEnded(sessions: readonly AuthSession[]): Promise<void> {
  for (const session of sessions) {
    await announceSessionEvent({ kind: 'ended', userId: session.userId, sessionId: session.id });
  }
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
 * same call: the sessions with the stamp, in one write, so no crash leaves one that re-enabling would
 * bring back; the keys after it. Re-enabling restores neither.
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
  const ended = await writeEndingSessions(auth.adapter, userId, { disabledAt: now }, null);
  // No row came back: either there is no such user, or the adapter did not return the update.
  // Both mean the account is not known to be disabled, and reporting success would be a lie.
  if (ended === null) throw authWriteFailed('updateUser', 'x_users');
  let apiKeysRevoked = 0;
  for (const key of await auth.adapter.listApiKeys(userId)) {
    if (key.revokedAt !== null) continue;
    if (await auth.adapter.revokeApiKey(key.id, now)) apiKeysRevoked += 1;
  }
  return { user: ended.user, sessionsRevoked: ended.sessionsRevoked, apiKeysRevoked };
}

/** The inverse. No sessions are restored — a re-enabled account signs in again, deliberately. */
export async function enableUser(auth: Auth, userId: string): Promise<AuthUser | null> {
  return await auth.adapter.updateUser(userId, { disabledAt: null });
}

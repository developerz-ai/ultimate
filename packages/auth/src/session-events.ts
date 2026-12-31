// Single responsibility: what a higher package hears when a sign-in session ends or changes id.
// `auth` is tier 2; what a sign-in owns can live higher (a push device is `@ultimat3/pwa`'s, tier
// 4), so a session's end cannot reach it by import. The higher package registers a listener here
// and every function in this package that deletes or rotates a session calls it.
//
// A listener runs BEFORE the delete it announces: when it throws, the session is still there and
// the call that ended it fails, so retrying it ends both — never a session gone and a device left.
// `rotated` is the exception: after minting the replacement, a listener that fails to move a
// device cannot roll the mint back (the old id is claimed by the delete that follows), so the
// rotation completes and the failure is reported. Every other kind stays fail-closed.
//
// The other exception is what ends the sessions in the write that changes the account, and so announces after it
// (`writeEndingSessions`, where the adapter is one of ours).
// For a password change or a disable a throw still fails the call, and calling again tells the listener again.
// `confirmTotpEnrolment` and `saveTotpSecret` tell it again themselves and then report it.
//
// The listener set is PROCESS-wide, as the runtimes that register on it are (`installWebPush` holds
// one push store per process): a process running two `defineAuth` over two user tables whose ids
// collide hears both, and its listeners must tell them apart themselves.

import { logger } from '@ultimat3/core';
import type { SessionStore } from './adapter';

/**
 * One change to the sessions of one user, or to a set the deleting statement chose itself.
 *
 * - `ended`: one session, by `logout`, `revokeSession`, an expiry or a disabled account's request —
 *   and each session `revokeSessionsCreatedBefore` deletes, when the adapter can list them.
 * - `ended-for-user`: every session of the user but `keepSessionId` (`null`: every one) —
 *   `revokeUserSessions`, `revokeOtherSessions`, `disableUser`, a password change, an authenticator added, a member removed.
 * - `rotated`: `rotateSession` gave the session a new id; what hung off `from` belongs to `to`.
 * - `ended-for-org`: `revokeOrgSessions`, with `userIds`, every member (disabled ones included) as
 *   `listUsersByOrg` read them just before the delete: each one's sessions all end. A member who
 *   joined meanwhile is named after the delete, in an `ended-for-user` with `keepSessionId: null`.
 * - `ended-before`: `revokeSessionsCreatedBefore`, which deletes by creation instant. `before` is a
 *   copy; the cutoff the delete uses is the caller's. Announced after the `ended` of every session
 *   the adapter could name (`listSessionsCreatedBefore`); an adapter that cannot names none.
 */
export type SessionEvent =
  | { readonly kind: 'ended'; readonly userId: string; readonly sessionId: string }
  | {
      readonly kind: 'ended-for-user';
      readonly userId: string;
      readonly keepSessionId: string | null;
    }
  | {
      readonly kind: 'rotated';
      readonly userId: string;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly kind: 'ended-for-org';
      readonly orgId: string;
      readonly userIds: readonly string[];
    }
  | { readonly kind: 'ended-before'; readonly before: Date };

/** `endSession` supplies a lazy lookup of the affected user's stored session ids before deletion. */
export type SessionEventListener = (
  event: SessionEvent,
  listSessionIds?: () => Promise<readonly string[]>,
) => void | Promise<void>;

const listeners = new Set<SessionEventListener>();

/** Hear every session event in this process; answers the release, as every `install*` does. */
export function onSessionEvent(listener: SessionEventListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether anyone listens — a caller that must read a row to announce it skips the read. */
export const hasSessionListeners = (): boolean => listeners.size > 0;

/**
 * Every listener, in registration order, on a snapshot of the set: a listener that installs
 * another one hears nothing from it this time. An `ended*` failure fails the revocation; a
 * `rotated` failure is reported and absorbed so one stale push subscription cannot strand a
 * session that has already been minted.
 */
export async function announceSessionEvent(
  event: SessionEvent,
  listSessionIds?: () => Promise<readonly string[]>,
): Promise<void> {
  const snapshot = [...listeners];
  if (event.kind === 'rotated') {
    const settled = await Promise.allSettled(
      snapshot.map(async (listener) => {
        await listener(event);
      }),
    );
    for (const [listenerIndex, outcome] of settled.entries()) {
      if (outcome.status === 'rejected') {
        // Omit the entire rejection. Even an error's message or metadata can carry credentials.
        logger.warn('auth.session.listener_failed', {
          event: event.kind,
          listenerIndex,
          detail: 'Rotation cleanup listener failed',
        });
      }
    }
    return;
  }
  for (const listener of snapshot) {
    if (listSessionIds === undefined) await listener(event);
    else await listener(event, listSessionIds);
  }
}

/** One session ended: announced, then deleted. Answers whether this call deleted it. */
export async function endSession(
  store: Pick<SessionStore, 'deleteSession' | 'listSessions'>,
  session: { readonly id: string; readonly userId: string },
): Promise<boolean> {
  // Give cleanup a lazy, user-scoped lookup, not session rows with token hashes.
  await announceSessionEvent(
    { kind: 'ended', userId: session.userId, sessionId: session.id },
    async () => (await store.listSessions(session.userId)).map(({ id }) => id),
  );
  return await store.deleteSession(session.id);
}

/**
 * A sweep, run twice. One DELETE sees one snapshot: where an open transaction is rotating a session it
 * waits for the old row, finds it gone, and never saw the replacement. The second begins after that
 * transaction ended and does. Costs one indexed statement per revocation.
 */
export const sweptTwice = async (sweep: () => Promise<number>): Promise<number> =>
  (await sweep()) + (await sweep());

/** Every session of one user, `keepSessionId` excepted: announced, then deleted. */
export async function endUserSessions(
  store: Pick<SessionStore, 'deleteSessionsForUser' | 'deleteOtherSessions'>,
  userId: string,
  keepSessionId: string | null,
): Promise<number> {
  await announceSessionEvent({ kind: 'ended-for-user', userId, keepSessionId });
  return await sweptTwice(() =>
    keepSessionId === null
      ? store.deleteSessionsForUser(userId)
      : store.deleteOtherSessions(userId, keepSessionId),
  );
}

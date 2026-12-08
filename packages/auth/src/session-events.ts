// Single responsibility: what a higher package hears when a sign-in session ends or changes id.
// `auth` is tier 2; what a sign-in owns can live higher (a push device is `@ultimat3/pwa`'s, tier
// 4), so a session's end cannot reach it by import. The higher package registers a listener here
// and every function in this package that deletes or rotates a session calls it.
//
// A listener runs BEFORE the delete it announces: when it throws, the session is still there and
// the call that ended it fails, so retrying it ends both - never a session gone and a device left.
// `rotated` is the exception: the replacement is already committed when it is announced, so a
// listener failure is logged and non-fatal; the old id is deleted and the replacement survives.
//
// The listener set is PROCESS-wide, as the runtimes that register on it are (`installWebPush` holds
// one push store per process): a process running two `defineAuth` over two user tables whose ids
// collide hears both, and its listeners must tell them apart themselves.

import { logger, renderThrowable } from '@ultimat3/core';
import type { SessionStore } from './adapter';

/**
 * One change to the sessions of one user, or to a set the deleting statement chose itself.
 *
 * - `ended`: one session, by `logout`, `revokeSession`, an expiry or a disabled account's request.
 * - `ended-for-user`: every session of the user but `keepSessionId` (`null`: every one) —
 *   `revokeUserSessions`, `revokeOtherSessions`, `disableUser`, a password change, a member removed.
 * - `rotated`: `rotateSession` gave the session a new id; what hung off `from` belongs to `to`.
 * - `ended-for-org`: `revokeOrgSessions`, with `userIds`, every member (disabled ones included) as
 *   `listUsersByOrg` read them just before the delete: each one's sessions all end. Membership is
 *   re-read after the delete; anyone who joined meanwhile is named in a second event.
 * - `ended-before`: `revokeSessionsCreatedBefore`, which deletes by creation instant. `before` is
 *   a copy; the cutoff the delete uses is the caller's. When the adapter can name the rows, the
 *   event also carries the `sessionIds` and `userIds` it is about to delete.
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
  | {
      readonly kind: 'ended-before';
      readonly before: Date;
      /** The sessions the sweep is about to delete. Absent when the adapter cannot list them. */
      readonly sessionIds?: readonly string[];
      /** Actor ids of those sessions, for listeners that need a per-user cleanup. */
      readonly userIds?: readonly string[];
    };

export type SessionEventListener = (event: SessionEvent) => void | Promise<void>;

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
 * Every listener, in registration order, each awaited. For 'rotated', a listener failure
 * does NOT fail the revocation — the replacement session survives, the old session is ended,
 * and the failure is logged. For all other events, a listener failure fails the revocation.
 */
export async function announceSessionEvent(event: SessionEvent): Promise<void> {
  if (event.kind === 'rotated') {
    for (const listener of [...listeners]) {
      try {
        await listener(event);
      } catch (thrown) {
        // A failed device move cannot undo the committed replacement; log it with the ids a
        // higher tier needs to reconcile, and let rotation delete the old id as announced.
        logger.error('auth.rotation-listener-failed', {
          userId: event.userId,
          from: event.from,
          to: event.to,
          cause: renderThrowable(thrown),
        });
      }
    }
  } else {
    for (const listener of [...listeners]) await listener(event);
  }
}

/** One session ended: announced, then deleted. Answers whether this call deleted it. */
export async function endSession(
  store: Pick<SessionStore, 'deleteSession'>,
  session: { readonly id: string; readonly userId: string },
): Promise<boolean> {
  await announceSessionEvent({ kind: 'ended', userId: session.userId, sessionId: session.id });
  return await store.deleteSession(session.id);
}

/** Every session of one user, `keepSessionId` excepted: announced, then deleted. */
export async function endUserSessions(
  store: Pick<SessionStore, 'deleteSessionsForUser' | 'deleteOtherSessions'>,
  userId: string,
  keepSessionId: string | null,
): Promise<number> {
  await announceSessionEvent({ kind: 'ended-for-user', userId, keepSessionId });
  return keepSessionId === null
    ? await store.deleteSessionsForUser(userId)
    : await store.deleteOtherSessions(userId, keepSessionId);
}

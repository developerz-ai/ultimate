// Single responsibility: what a higher package hears when a sign-in session ends or changes id.
// `auth` is tier 2; what a sign-in owns can live higher (a push device is `@ultimat3/pwa`'s, tier
// 4), so a session's end cannot reach it by import. The higher package registers a listener here
// and every function in this package that deletes or rotates a session calls it.
//
// A listener runs BEFORE the delete it announces: when it throws, the session is still there and
// the call that ended it fails, so retrying it ends both — never a session gone and a device left.
// `rotated` is the exception: it is told once the old session is gone and the new one stands, of two
// renewals at once by the one that won, so a listener that fails to move a device cannot undo it: the
// rotation completes and the failure is reported. Every other kind stays fail-closed.
//
// The other exception is what ends the sessions in the write that changes the account, and so announces after it
// (`writeEndingSessions`, where the adapter is one of ours).
// For a password change or a disable a throw still fails the call, and calling again tells the listener again.
// `confirmTotpEnrolment` and `saveTotpSecret` tell it again themselves and then report it.
//
// One person's events are told one at a time, in their order (`inTurn`), within one process.
//
// The listener set is PROCESS-wide, as the runtimes that register on it are (`installWebPush` holds
// one push store per process): a process running two `defineAuth` over two user tables whose ids
// collide hears both, and its listeners must tell them apart themselves.

import { asyncContext, logger } from '@ultimat3/core';
import { liveTxConnection } from '@ultimat3/db';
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

/** The last thing asked for in each person's turn. Nobody here: nothing of theirs is being told. */
const turns = new Map<string, Promise<void>>();
const IN_TURN = asyncContext<true>('a session event being told');

/** A listener that never answers holds up what comes after it this long, and never keeps anybody signed in. */
const TURN_MS = 5_000;

async function turnOver(userId: string, before: Promise<void>): Promise<void> {
  const { promise: late, resolve } = Promise.withResolvers<true>();
  const timer = setTimeout(resolve, TURN_MS, true);
  try {
    if ((await Promise.race([before, late])) !== true) return;
  } finally {
    clearTimeout(timer);
  }
  logger.warn('auth.session.listener_slow', { userId, waitedMs: TURN_MS });
}

/**
 * `work` after everything asked for before it of the same person. A listener still moving a device to the session
 * that took the place of another would put it there after the next event, which looked for it there, had passed.
 */
export async function queued<T>(userId: string, work: () => Promise<T>): Promise<T> {
  const before = turns.get(userId);
  const mine = (async () => {
    if (before !== undefined) await turnOver(userId, before);
    return await IN_TURN.run(true, work);
  })();
  const over = mine.then(
    () => undefined,
    () => undefined,
  );
  turns.set(userId, over);
  try {
    return await mine;
  } finally {
    if (turns.get(userId) === over) turns.delete(userId);
  }
}

/**
 * `queued`, for a caller who waits for it. At once inside a turn, where a listener ends a session itself, and
 * inside a transaction: that may hold the one connection the listener before it needs.
 */
export const inTurn = <T>(userId: string, work: () => Promise<T>): Promise<T> =>
  IN_TURN.get() === true || liveTxConnection() !== undefined ? work() : queued(userId, work);

/** One event to everybody who listens, in the turn of the person it names. */
export const announceSessionEvent = (
  event: SessionEvent,
  listSessionIds?: () => Promise<readonly string[]>,
): Promise<void> =>
  'userId' in event
    ? inTurn(event.userId, () => toListeners(event, listSessionIds))
    : toListeners(event, listSessionIds);

/**
 * Every listener, in registration order, on a snapshot of the set: a listener that installs
 * another one hears nothing from it this time. An `ended*` failure fails the revocation; a
 * `rotated` failure is reported and absorbed so one stale push subscription cannot strand a
 * session that has already been minted.
 */
async function toListeners(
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

/** Every session of one user, `keepSessionId` excepted, and nobody told. */
export const deleteUserSessions = (
  store: Pick<SessionStore, 'deleteSessionsForUser' | 'deleteOtherSessions'>,
  userId: string,
  keepSessionId: string | null,
): Promise<number> =>
  sweptTwice(() =>
    keepSessionId === null
      ? store.deleteSessionsForUser(userId)
      : store.deleteOtherSessions(userId, keepSessionId),
  );

/** The same, announced first. */
export async function endUserSessions(
  store: Pick<SessionStore, 'deleteSessionsForUser' | 'deleteOtherSessions'>,
  userId: string,
  keepSessionId: string | null,
): Promise<number> {
  await announceSessionEvent({ kind: 'ended-for-user', userId, keepSessionId });
  return await deleteUserSessions(store, userId, keepSessionId);
}

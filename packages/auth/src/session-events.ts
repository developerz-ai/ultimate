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
// Nobody waits for a listener longer than `TURN_MS`: the session ends without its answer. What it is still doing
// then goes on, and may end after the next event of the same person was told. Where it fails then, it is told again
// (`AGAIN`): no call is left to fail, and nobody else comes back for a push device on a session that is over.
//
// The listener set is PROCESS-wide, as the runtimes that register on it are (`installWebPush` holds
// one push store per process): a process running two `defineAuth` over two user tables whose ids
// collide hears both, and its listeners must tell them apart themselves.

import { asyncContext, logger, retry, runToCompletion } from '@ultimat3/core';
import { liveTxConnection, outsideTransaction } from '@ultimat3/db';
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

/** Who was not done in time in the sweep that runs here, until they answer again. */
const SWEEP = asyncContext<Set<SessionEventListener>>('a sweep of many sessions');

/** `work` tells of many sessions: it waits for a late listener once, not once for each. Anybody else's event waits. */
export const inOneSweep = <T>(work: () => Promise<T>): Promise<T> => SWEEP.run(new Set(), work);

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

/** What an event waits for, those before it and its own listeners together: a hung one keeps nobody signed in. */
const TURN_MS = 5_000;
const LATE: unique symbol = Symbol('late');
type Late = Promise<typeof LATE>;

/** `work`, handed what settles once `TURN_MS` are over. */
async function timed<T>(work: (late: Late) => Promise<T>): Promise<T> {
  const { promise: late, resolve } = Promise.withResolvers<typeof LATE>();
  const timer = setTimeout(resolve, TURN_MS, LATE);
  try {
    return await work(late);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `work` after everything asked for before it of the same person. A listener still moving a device to the session
 * that took the place of another would put it there after the next event, which looked for it there, had passed.
 */
export const queued = <T>(userId: string, work: (late: Late) => Promise<T>): Promise<T> =>
  timed(async (late) => {
    const before = turns.get(userId);
    const mine = (async () => {
      if (before !== undefined) await Promise.race([before, late]);
      return await IN_TURN.run(true, () => work(late));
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
  });

/**
 * `queued`, for a caller who waits for it. At once inside a turn, where a listener ends a session itself, and
 * inside a transaction: that may hold the one connection the listener before it needs.
 */
export const inTurn = <T>(userId: string, work: (late: Late) => Promise<T>): Promise<T> =>
  IN_TURN.get() === true || liveTxConnection() !== undefined ? timed(work) : queued(userId, work);

/** One event to everybody who listens, in the turn of the person it names. */
export const announceSessionEvent = (
  event: SessionEvent,
  listSessionIds?: () => Promise<readonly string[]>,
): Promise<void> => {
  const tell = (late: Late): Promise<void> => toListeners(event, late, listSessionIds);
  return 'userId' in event ? inTurn(event.userId, tell) : timed(tell);
};

/** Without the rejection: even an error's message or metadata can carry credentials. */
const reportFailed = (event: SessionEvent, listenerIndex: number): void =>
  logger.warn('auth.session.listener_failed', {
    event: event.kind,
    listenerIndex,
    detail:
      event.kind === 'rotated'
        ? 'Rotation cleanup listener failed'
        : 'Listener failed after the session it was told of had ended without it',
  });

/** For a listener whose store was away: half a minute, 1, 2, 4, 8 and 16 seconds apart at most. */
const AGAIN = { attempts: 6, base: 1_000, max: 30_000, jitter: 'equal' } as const;

/** One listener told, and its answer while there is time. After that it works on by itself, and the log says so. */
async function told(
  listener: SessionEventListener,
  listenerIndex: number,
  event: SessionEvent,
  late: Late,
  listSessionIds?: () => Promise<readonly string[]>,
): Promise<void> {
  const slow = SWEEP.get();
  const tell = (): void | Promise<void> =>
    listSessionIds === undefined ? listener(event) : listener(event, listSessionIds);
  const answer = tell();
  if ((await Promise.race([answer, slow?.has(listener) === true ? LATE : late])) !== LATE) return;
  slow?.add(listener);
  logger.warn('auth.session.listener_slow', {
    event: event.kind,
    listenerIndex,
    ...('userId' in event ? { userId: event.userId } : {}),
  });
  void Promise.resolve(answer)
    .finally(() => slow?.delete(listener))
    .catch(async (failed: unknown) => {
      // A device moved again this late could follow its session past the event that ended it.
      if (event.kind === 'rotated') throw failed;
      // Neither the caller's transaction nor its request is there any more.
      await outsideTransaction(() => runToCompletion(() => retry(async () => tell(), AGAIN)));
    })
    .catch(() => reportFailed(event, listenerIndex));
}

/**
 * Every listener, in registration order, on a snapshot of the set: a listener that installs
 * another one hears nothing from it this time. An `ended*` failure fails the revocation; a
 * `rotated` failure is reported and absorbed so one stale push subscription cannot strand a
 * session that has already been minted.
 */
async function toListeners(
  event: SessionEvent,
  late: Late,
  listSessionIds?: () => Promise<readonly string[]>,
): Promise<void> {
  const snapshot = [...listeners];
  if (event.kind === 'rotated') {
    const settled = await Promise.allSettled(
      snapshot.map((listener, index) => told(listener, index, event, late)),
    );
    for (const [index, outcome] of settled.entries()) {
      if (outcome.status === 'rejected') reportFailed(event, index);
    }
    return;
  }
  for (const [index, listener] of snapshot.entries()) {
    await told(listener, index, event, late, listSessionIds);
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

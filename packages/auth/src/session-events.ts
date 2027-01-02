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
// then goes on, and may end after the next event of the same person was told. Where it fails then, or never answers,
// it is told again (`toldAgain`): no call is left to fail, and nobody else comes back for a push device on a session
// that is over. A process that is stopped waits for that as for a request; one that is killed does not.
//
// "Every session of this person" is over in one moment and told in another: whoever signs in between the two stays
// signed in. So a listener told after the end, or told again, can ask which sessions stand (`listSessionIds`).
//
// The listener set is PROCESS-wide, as the runtimes that register on it are (`installWebPush` holds
// one push store per process): a process running two `defineAuth` over two user tables whose ids
// collide hears both, and its listeners must tell them apart themselves.

import {
  asyncContext,
  beginWork,
  logger,
  mapBounded,
  retry,
  runToCompletion,
} from '@ultimat3/core';
import { currentTx, liveTxConnection, outsideTransaction } from '@ultimat3/db';
import type { SessionStore } from './adapter';
import { authWriteFailed } from './errors';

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

/**
 * `listSessionIds` reads the ids of the sessions that stand, of everybody the event names:
 *
 * - of `ended`, where the caller has the store: the one that ends is among them until it is deleted.
 * - of `ended-for-user` and `ended-for-org`, once those sessions are over, and only then. One it still names was
 *   opened since and goes on: what hangs off it stays. Without it, all there is of them goes.
 */
export type SessionEventListener = (
  event: SessionEvent,
  listSessionIds?: () => Promise<readonly string[]>,
) => void | Promise<void>;

type SessionIds = () => Promise<readonly string[]>;

/** What whoever tells an event knows beside it. */
export interface Telling {
  readonly listSessionIds?: SessionIds | undefined;
  /** Settles once the sessions it names are over. Absent, they are already. */
  readonly over?: Promise<void> | undefined;
  /** The end of the wait the teller is in already: none of its own. */
  readonly late?: Late | undefined;
}

/** The sessions of `userIds` that stand when it is asked. */
export const sessionIdsOf =
  (store: Pick<SessionStore, 'listSessions'>, userIds: readonly string[]): SessionIds =>
  async () =>
    (await mapBounded(userIds, (userId) => store.listSessions(userId), { width: 4 })).flatMap(
      (sessions) => sessions.map(({ id }) => id),
    );

const listeners = new Set<SessionEventListener>();

/** Who was not done in time in the sweep that runs here, and with how many events: with none, they are waited for. */
const SWEEP = asyncContext<Map<SessionEventListener, number>>('a sweep of many sessions');

/** `work` tells of many sessions: it waits for a late listener once, not once for each. Anybody else's event waits. */
export const inOneSweep = <T>(work: () => Promise<T>): Promise<T> => SWEEP.run(new Map(), work);

/** An adapter pinned to a transaction that is over sends on its pool in here (`clientNow`). */
export const LOOKING = asyncContext<true>('a look after a commit');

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
export const announceSessionEvent = (event: SessionEvent, telling: Telling = {}): Promise<void> => {
  const tell = (late: Late): Promise<void> => toListeners(event, late, telling);
  if (telling.late !== undefined) return tell(telling.late);
  return 'userId' in event ? inTurn(event.userId, tell) : timed(tell);
};

/**
 * `event`, and then `end`, which ends the sessions it names. Whoever is told again after that hears it once they are
 * over, and inside a transaction once that is: asked before, they would all stand still.
 */
export async function announceThen<T>(
  event: SessionEvent,
  listSessionIds: SessionIds,
  end: () => Promise<T>,
): Promise<T> {
  const over = Promise.withResolvers<void>();
  const tx = liveTxConnection() === undefined ? undefined : currentTx();
  tx?.onCommit(() => over.resolve());
  tx?.onRollback(() => over.resolve());
  try {
    await announceSessionEvent(event, { listSessionIds, over: over.promise });
    return await end();
  } finally {
    if (tx === undefined) over.resolve();
  }
}

/** Without the rejection: even an error's message or metadata can carry credentials. */
const reportFailed = (event: SessionEvent, listenerIndex: number): void =>
  logger.warn('auth.session.listener_failed', {
    event: event.kind,
    listenerIndex,
    detail:
      event.kind === 'rotated'
        ? 'Rotation cleanup listener failed'
        : 'Listener failed, or never answered, after the session it was told of had ended without it',
  });

/** For a listener whose store was away: half a minute, 1, 2, 4, 8 and 16 seconds apart at most. */
const AGAIN = { attempts: 6, base: 1_000, max: 30_000, jitter: 'equal' } as const;

/** One that nobody waits for and that has not answered after this long is told again: its statement may be lost. */
const HUNG_MS = 60_000;

/**
 * A listener whose answer nobody waits for any more, told again where that is a failure or never comes, until one of
 * its tellings is done. Neither the caller's transaction nor its request is there by then.
 */
async function toldAgain(first: Promise<void>, again: () => Promise<void>): Promise<void> {
  const done = Promise.withResolvers<void>();
  const answered = async (telling: Promise<void>): Promise<void> => {
    telling.then(done.resolve, () => undefined);
    const hung = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      hung.reject(authWriteFailed('a listener of onSessionEvent', 'its own store'));
    }, HUNG_MS);
    // A script may end before that. A server that is stopped waits for it (`beginWork`).
    timer.unref();
    try {
      await Promise.race([telling, done.promise, hung.promise]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    await answered(first);
  } catch {
    const untilDone = () => retry(() => answered(again()), AGAIN);
    await outsideTransaction(() => LOOKING.run(true, () => runToCompletion(untilDone)));
  }
}

/** One listener told, and its answer while there is time. After that it works on by itself, and the log says so. */
async function told(
  listener: SessionEventListener,
  listenerIndex: number,
  event: SessionEvent,
  late: Late,
  { listSessionIds, over }: Telling,
): Promise<void> {
  const slow = SWEEP.get();
  // While they all stand, the ones that are to end as well, the list would spare every one of them.
  const answer =
    listSessionIds === undefined || (over !== undefined && event.kind !== 'ended')
      ? listener(event)
      : listener(event, listSessionIds);
  if ((await Promise.race([answer, slow?.has(listener) === true ? LATE : late])) !== LATE) return;
  logger.warn('auth.session.listener_slow', {
    event: event.kind,
    listenerIndex,
    ...('userId' in event ? { userId: event.userId } : {}),
  });
  slow?.set(listener, (slow.get(listener) ?? 0) + 1);
  const first = Promise.resolve(answer).finally(() => {
    const open = (slow?.get(listener) ?? 0) - 1;
    if (open > 0) slow?.set(listener, open);
    else slow?.delete(listener);
  });
  const again = async (): Promise<void> => {
    await over;
    await (listSessionIds === undefined ? listener(event) : listener(event, listSessionIds));
  };
  const workedOff = beginWork();
  // A device moved again this late could follow its session past the event that ended it.
  void (event.kind === 'rotated' ? first : toldAgain(first, again))
    .catch(() => reportFailed(event, listenerIndex))
    .finally(workedOff);
}

/**
 * Every listener, in registration order, on a snapshot of the set: a listener that installs
 * another one hears nothing from it this time. An `ended*` failure fails the revocation; a
 * `rotated` failure is reported and absorbed so one stale push subscription cannot strand a
 * session that has already been minted.
 */
async function toListeners(event: SessionEvent, late: Late, telling: Telling): Promise<void> {
  const snapshot = [...listeners];
  if (event.kind === 'rotated') {
    const settled = await Promise.allSettled(
      snapshot.map((listener, index) => told(listener, index, event, late, telling)),
    );
    for (const [index, outcome] of settled.entries()) {
      if (outcome.status === 'rejected') reportFailed(event, index);
    }
    return;
  }
  for (const [index, listener] of snapshot.entries()) {
    await told(listener, index, event, late, telling);
  }
}

/** One session ended: announced, then deleted. Answers whether this call deleted it. */
export async function endSession(
  store: Pick<SessionStore, 'deleteSession' | 'listSessions'>,
  session: { readonly id: string; readonly userId: string },
): Promise<boolean> {
  const { id: sessionId, userId } = session;
  // Give cleanup a lazy, user-scoped lookup, not session rows with token hashes.
  return await announceThen(
    { kind: 'ended', userId, sessionId },
    sessionIdsOf(store, [userId]),
    () => store.deleteSession(sessionId),
  );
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
export const endUserSessions = (
  store: Pick<SessionStore, 'deleteSessionsForUser' | 'deleteOtherSessions' | 'listSessions'>,
  userId: string,
  keepSessionId: string | null,
): Promise<number> =>
  announceThen(
    { kind: 'ended-for-user', userId, keepSessionId },
    sessionIdsOf(store, [userId]),
    () => deleteUserSessions(store, userId, keepSessionId),
  );

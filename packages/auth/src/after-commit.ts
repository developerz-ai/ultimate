// Single responsibility: the look each side of a race takes once ITS OWN write is committed. A sign-in
// writes a session, then reads the account; a reset or a disable writes the account, then ends the
// sessions it finds. Both in that order, whichever is second sees the first: no lock, and nobody waits.
// Inside `withTransaction` a write is committed by the outermost one, so the look is taken there again.

import { asyncContext, isUltimateError, logger, retry, runToCompletion } from '@ultimat3/core';
import { currentTx, type DbClient, type DbTx, liveTxConnection } from '@ultimat3/db';
import type { AuthAdapter, AuthSession, AuthUser, SessionStore, UserPatch } from './adapter';
import {
  announceSessionEvent,
  deleteUserSessions,
  endSession,
  endUserSessions,
  inOneSweep,
  LOOKING,
  queued,
  type SessionEvent,
  sessionIdsOf,
  type Telling,
} from './session-events';

/** A look that fails is a session nobody ended: a store away for a moment is asked again. */
const AGAIN = { attempts: 4, base: 100, max: 2_000, jitter: 'full' } as const;

const isTransaction = (client: DbClient): client is DbTx =>
  'onCommit' in client && 'origin' in client;

/**
 * The client an adapter pinned to `client` sends on now. A transaction's own handle refuses everything
 * once it is over, and has to: a write somebody forgot to await must not land by itself. The look after
 * its commit alone goes to the client it was opened on.
 */
export const clientNow = (client: DbClient): DbClient =>
  LOOKING.get() === true && isTransaction(client) ? client.origin : client;

/** `look`, asked again while the store is away. The request's end does not end it, and a failure is the log's. */
async function insisted(userId: string, look: () => Promise<unknown>): Promise<void> {
  try {
    await runToCompletion(() => retry(() => inOneSweep(look), AGAIN));
  } catch (error) {
    logger.error('auth.session.check_after_commit_failed', {
      userId,
      // The code alone: a store's own words may carry what was asked of it.
      code: isUltimateError(error) ? error.code : undefined,
      fix: "await revokeUserSessions(auth, userId, '<why>')   // a session opened on the password or the account as it was may still be live, or what hung off one that ended",
    });
  }
}

/**
 * `look` once the transaction open here has committed: at once, in the order asked for, and never after
 * a rollback. Nothing with no transaction open, where the caller's own look came after its write. Nobody
 * awaits it.
 */
function afterCommit(userId: string, look: () => Promise<unknown>): void {
  currentTx()?.onCommit(() => {
    void LOOKING.run(true, () => insisted(userId, look));
  });
}

/** The same for a write sent on `client`, and now where that is no transaction: it cannot fail the write. */
export async function onceCommitted(
  client: DbClient,
  userId: string,
  look: () => Promise<unknown>,
): Promise<void> {
  if (isTransaction(client)) afterCommit(userId, look);
  else await insisted(userId, look);
}

/**
 * A look that waits for the open transaction, and the sessions of its user written there since: what a
 * sign-in's look ends, under every id it was given, and what the sweep after a change leaves alone.
 */
interface Look {
  readonly userId: string;
  readonly ids: Set<string>;
  readonly sweep: boolean;
}

/** By connection, which a savepoint shares with its root, and weakly: a lost COMMIT settles nothing. */
const LOOKS = new WeakMap<DbClient, Set<Look>>();

/** `look`, told of every session written here from now on. Answers all that wait here with it. */
function wait(tx: DbTx, look: Look): ReadonlySet<Look> {
  const connection = liveTxConnection();
  if (connection === undefined) return new Set([look]);
  const here = LOOKS.get(connection) ?? new Set();
  LOOKS.set(connection, here.add(look));
  tx.onRollback(() => here.delete(look));
  // What the next transaction on this connection writes is not theirs; they keep the set they have.
  tx.onCommit(() => LOOKS.delete(connection));
  return here;
}

/** A session written, on the transaction open here if there is one. */
export function noteOpened(session: Pick<AuthSession, 'id' | 'userId'>): void {
  const connection = liveTxConnection();
  if (connection === undefined) return;
  for (const { userId, ids } of LOOKS.get(connection) ?? []) {
    if (userId === session.userId) ids.add(session.id);
  }
}

/**
 * `check` again once the transaction that wrote `session` has committed. Where it answers `false` the
 * session ends under every id that transaction gave it, but for what a password change of its own was
 * told to keep: that stands on the new password.
 */
export function checkAfterCommit(
  store: Pick<SessionStore, 'listSessions' | 'deleteSession'>,
  { id, userId }: Pick<AuthSession, 'id' | 'userId'>,
  check: () => Promise<boolean>,
): void {
  const tx = currentTx();
  if (tx === undefined) return;
  const ids = new Set([id]);
  const here = wait(tx, { userId, ids, sweep: false });
  const kept = (one: string): boolean =>
    [...here].some((look) => look.sweep && look.userId === userId && look.ids.has(one));
  afterCommit(userId, async () => {
    if (await check()) return;
    for (const one of ids) if (!kept(one)) await endSession(store, { id: one, userId });
  });
}

/**
 * What stands after a change that ended the user's sessions: `keepSessionId`, and what the transaction open here
 * opens from now on (a reset that signs the person in). A sign-in of the same transaction looks again after the
 * commit, and leaves these alone.
 */
export function standsAfter(userId: string, keepSessionId: string | null): ReadonlySet<string> {
  const ids = new Set(keepSessionId === null ? [] : [keepSessionId]);
  const tx = currentTx();
  if (tx !== undefined) wait(tx, { userId, ids, sweep: true });
  return ids;
}

/**
 * The second sweep of a change that ends a user's sessions, for one made inside a transaction: whoever
 * signed in while it was open saw the account as it was, and no sweep inside it can count on seeing
 * them. It ends what its first statement finds, sent as the COMMIT is answered, but for what this
 * transaction opened after the change (a reset that signs the person in) and `keepSessionId`: a sign-in
 * with the new password comes after that statement.
 */
export function sweepAfterCommit(
  store: Pick<SessionStore, 'listSessions' | 'deleteSession'>,
  userId: string,
  keepSessionId: string | null,
): void {
  const ids = standsAfter(userId, keepSessionId);
  let found: readonly AuthSession[] | undefined;
  afterCommit(userId, async () => {
    found ??= await store.listSessions(userId);
    for (const session of found) if (!ids.has(session.id)) await endSession(store, session);
  });
}

/** What the one write does in the place of: with any of them replaced it would go past whoever replaced it. */
const STOOD_IN_FOR = [
  'updateUser',
  'createSession',
  'getSession',
  'getSessionWithUser',
  'listSessions',
  'deleteSession',
  'deleteOtherSessions',
  'deleteSessionsForUser',
] as const satisfies readonly (keyof AuthAdapter)[];

type OneWrite = (
  userId: string,
  patch: UserPatch,
  keepSessionId: string | null,
) => Promise<{ readonly user: AuthUser; readonly sessionsRevoked: number } | null>;

const ONE_WRITE = new WeakMap<object, { readonly write: OneWrite; readonly own: AuthAdapter }>();

/** `adapter` can write a patch and end the sessions before it at once, while its members are `own`'s. */
export const endsInOneWrite = (adapter: AuthAdapter, own: AuthAdapter, write: OneWrite): void =>
  void ONE_WRITE.set(adapter, { own, write });

/** Whoever keeps sessions elsewhere replaces these, or nothing would end there. One that only watches `createSession` does not. */
const ENDS_SESSIONS = ['deleteSession', 'deleteOtherSessions', 'deleteSessionsForUser'] as const;

/**
 * Which of them a subclass of ours replaces while `replaceSecondFactor` is still ours: that one ends the sessions
 * it knows of, and there it knows of none.
 */
export function sessionsElsewhere(adapter: AuthAdapter): readonly string[] {
  const own = ONE_WRITE.get(adapter)?.own;
  if (own === undefined || adapter.replaceSecondFactor !== own.replaceSecondFactor) return [];
  return ENDS_SESSIONS.filter((member) => adapter[member] !== own[member]);
}

/** What a write is watched for: whether an open transaction holds it, and may still take it back. */
const WATCHED = asyncContext<{ held: boolean }>('a write a session event tells of');

/**
 * `write`, and whether an open transaction holds what it wrote. By what was sent, and never by the adapter in
 * hand: a wrapper or a subclass of ours that replaces a member still sends through ours.
 */
export async function watched<T>(
  write: () => Promise<T>,
): Promise<{ readonly answer: T; readonly held: boolean }> {
  const seen = { held: false };
  const answer = await WATCHED.run(seen, write);
  return { answer, held: seen.held };
}

/** Said by our adapter as it sends one on `client`: pinned to another pool, it writes for good inside anybody's. */
export function noteWrite(client: DbClient): void {
  const seen = WATCHED.get();
  if (seen !== undefined && isTransaction(client) && currentTx() !== undefined) seen.held = true;
}

/**
 * `tell`, of a write a transaction holds, once that is committed: in the person's turn, told again while it fails,
 * and never after a rollback. A listener told before that took the push devices off sessions that went on, or moved
 * them to one that never was. It cannot fail the write any more, as it cannot where there is no transaction.
 */
function tellOnceCommitted(userId: string, tell: () => Promise<void>): void {
  currentTx()?.onCommit(() => {
    void LOOKING.run(true, () => queued(userId, () => insisted(userId, tell)));
  });
}

/** Every session of one person but one is over, or one goes on under a new id (what hung off `from` is `to`'s). */
type Told = Extract<SessionEvent, { readonly kind: 'ended-for-user' | 'rotated' }>;

/** `event`, of a write already made: now, or once the transaction that holds it is committed. */
export async function tellOf(event: Told, held: boolean, telling?: Telling): Promise<void> {
  // The caller's wait is over by the commit: a listener is given one of its own there.
  const then: Telling = { ...telling, late: undefined };
  if (held) tellOnceCommitted(event.userId, () => announceSessionEvent(event, then));
  else await announceSessionEvent(event, telling);
}

/** Every session of one person but one is over, and written so: who signed in since goes on, with what is theirs. */
const ended = (
  store: Pick<SessionStore, 'listSessions'>,
  userId: string,
  keepSessionId: string | null,
): readonly [Told, Telling] => [
  { kind: 'ended-for-user', userId, keepSessionId },
  { listSessionIds: sessionIdsOf(store, [userId]) },
];

/**
 * That, for an enrolment: a listener that fails is told again, and cannot fail it. Whoever enrolled still has to be
 * shown their codes.
 */
export async function insistedOnEnd(
  store: Pick<SessionStore, 'listSessions'>,
  userId: string,
  keepSessionId: string | null,
  held: boolean,
): Promise<void> {
  const [event, telling] = ended(store, userId, keepSessionId);
  if (held) await tellOf(event, held, telling);
  else await insisted(userId, () => announceSessionEvent(event, telling));
}

/** What a change that ended the user's sessions wrote. */
export interface Ended {
  readonly user: AuthUser;
  readonly sessionsRevoked: number;
  /** Only where it went member by member: the sweep once more, for who signed in since the first. */
  readonly again?: ((keepSessionId: string) => Promise<number>) | undefined;
}

/**
 * `patch`, and the end of every session of the user but `keepSessionId`, said to whoever listens. In one write
 * where the adapter is one of ours as it came: a crash leaves both or neither, and nobody has to look again. Any
 * other, a wrapper that keeps its sessions elsewhere or watches `updateUser` too, is asked member by member: the
 * write, then the sweeps, here and after the commit. `null`: nobody of that id, nothing written.
 */
export async function writeEndingSessions(
  adapter: AuthAdapter,
  userId: string,
  patch: UserPatch,
  keepSessionId: string | null,
): Promise<Ended | null> {
  const tellEnded = async (keep: string | null, held: boolean): Promise<void> => {
    const [event, telling] = ended(adapter, userId, keep);
    await tellOf(event, held, telling);
  };
  const one = ONE_WRITE.get(adapter);
  if (one !== undefined && STOOD_IN_FOR.every((member) => adapter[member] === one.own[member])) {
    const { answer, held } = await watched(() => one.write(userId, patch, keepSessionId));
    if (answer === null) return null;
    standsAfter(userId, keepSessionId);
    await tellEnded(keepSessionId, held);
    return answer;
  }
  const written = await watched(() => adapter.updateUser(userId, patch));
  if (written.answer === null) return null;
  // Said before the sweep: it may throw, and the caller commit all the same.
  sweepAfterCommit(adapter, userId, keepSessionId);
  const sweep = async (keep: string | null): Promise<number> => {
    // Told first, as of every revocation, but where the transaction that holds the patch may hold this as well.
    if (!written.held) return await endUserSessions(adapter, userId, keep);
    const { answer, held } = await watched(() => deleteUserSessions(adapter, userId, keep));
    await tellEnded(keep, held);
    return answer;
  };
  return { user: written.answer, sessionsRevoked: await sweep(keepSessionId), again: sweep };
}

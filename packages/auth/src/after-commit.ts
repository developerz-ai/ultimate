// Single responsibility: the look each side of a race takes once ITS OWN write is committed. A sign-in
// writes a session, then reads the account; a reset or a disable writes the account, then ends the
// sessions it finds. Both in that order, whichever is second sees the first: no lock, and nobody waits.
// Inside `withTransaction` a write is committed by the outermost one, so the look is taken there again.

import { asyncContext, isUltimateError, logger, retry, runToCompletion } from '@ultimat3/core';
import { currentTx, type DbClient, type DbTx, liveTxConnection } from '@ultimat3/db';
import type { AuthAdapter, AuthSession, AuthUser, SessionStore, UserPatch } from './adapter';
import { oursAsItCame } from './our-adapters';
import { announceSessionEvent, endSession, endUserSessions } from './session-events';

/** A look that fails is a session nobody ended: a store away for a moment is asked again. */
const AGAIN = { attempts: 4, base: 100, max: 2_000, jitter: 'full' } as const;

const LOOKING = asyncContext<true>('a look after a commit');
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
    await runToCompletion(() => retry(look, AGAIN));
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

/**
 * Whether what `store` writes now is an open transaction's, which may still take it back. Asked of the client it
 * sends on and never of the scope: an adapter pinned to another pool writes for good inside anybody's.
 */
export function heldByTransaction(store: object): boolean {
  const client = oursAsItCame(store)?.sendsOn?.();
  return client !== undefined && isTransaction(client) && currentTx() !== undefined;
}

/** What the COMMIT being answered right now made true, in the order it was written. */
let telling: (() => Promise<void>)[] | undefined;

/**
 * `tell`, of a write this transaction holds, once it is committed: one after the other, each told again while it
 * fails, and never after a rollback. A listener told before that took the push devices off sessions that went on,
 * or moved them to one that never was. It cannot fail the write any more, as it cannot where there is no transaction.
 */
export function tellOnceCommitted(userId: string, tell: () => Promise<void>): void {
  currentTx()?.onCommit(() => {
    if (telling === undefined) {
      const mine: (() => Promise<void>)[] = [];
      telling = mine;
      // The effects of one COMMIT run in one go: by the next turn every one of them is in the list.
      queueMicrotask(async () => {
        telling = undefined;
        for (const one of mine) await one();
      });
    }
    telling.push(() => insisted(userId, tell));
  });
}

/**
 * `patch`, and the end of every session of the user but `keepSessionId`, said to whoever listens. In one write
 * where the adapter is one of ours as it came: a crash leaves both or neither, and nobody has to look again. Any
 * other (`swept`), a wrapper that keeps its sessions elsewhere or watches `updateUser` too, is asked member by
 * member: the write, then the sweeps, here and after the commit. `null`: nobody of that id, nothing written.
 */
export async function writeEndingSessions(
  adapter: AuthAdapter,
  userId: string,
  patch: UserPatch,
  keepSessionId: string | null,
): Promise<{ user: AuthUser; sessionsRevoked: number; swept: boolean } | null> {
  const one = oursAsItCame(adapter);
  if (one !== undefined) {
    const held = heldByTransaction(adapter);
    const ended = await one.endSessions(userId, patch, keepSessionId);
    if (ended === null) return null;
    standsAfter(userId, keepSessionId);
    const tell = () => announceSessionEvent({ kind: 'ended-for-user', userId, keepSessionId });
    if (held) tellOnceCommitted(userId, tell);
    else await tell();
    return { ...ended, swept: false };
  }
  const user = await adapter.updateUser(userId, patch);
  if (user === null) return null;
  // Said before the sweep: it may throw, and the caller commit all the same.
  sweepAfterCommit(adapter, userId, keepSessionId);
  const sessionsRevoked = await endUserSessions(adapter, userId, keepSessionId);
  return { user, sessionsRevoked, swept: true };
}

/**
 * Says that every session of the user but `keepSessionId` is over, of an enrolment that ended them itself, now or
 * once it is committed. A listener that fails is told again, and cannot fail it: whoever enrolled still has to be
 * shown their codes.
 */
export async function tellEnded(
  adapter: AuthAdapter,
  userId: string,
  keepSessionId: string | null,
): Promise<void> {
  const tell = () => announceSessionEvent({ kind: 'ended-for-user', userId, keepSessionId });
  if (heldByTransaction(adapter)) tellOnceCommitted(userId, tell);
  else await insisted(userId, tell);
}

/** One sign-in under a new id: what hung off `from` (a push device) belongs to `to`. */
export interface Rotated {
  readonly userId: string;
  readonly from: string;
  readonly to: string;
}

/** Says so, now or once it is committed. Never fails what was written: a listener that does is a line. */
export async function tellRotated(store: object, event: Rotated): Promise<void> {
  const tell = () => announceSessionEvent({ kind: 'rotated', ...event });
  if (heldByTransaction(store)) tellOnceCommitted(event.userId, tell);
  else await tell();
}

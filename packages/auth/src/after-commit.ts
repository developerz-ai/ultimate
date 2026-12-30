// Single responsibility: the look each side of a race takes once ITS OWN write is committed. A sign-in
// writes a session, then reads the account; a reset or a disable writes the account, then ends the
// sessions it finds. Both in that order, whichever is second sees the first: no lock, and nobody waits.
// Inside `withTransaction` a write is committed by the outermost one, so the look is taken there again.

import { asyncContext, isUltimateError, logger, retry, runToCompletion } from '@ultimat3/core';
import { beforeAnswer, currentTx, type DbClient, type DbTx, liveTxConnection } from '@ultimat3/db';
import type { AuthSession, SessionStore } from './adapter';
import { endSession, endUserSessions } from './session-events';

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

const ROUTES = new WeakMap<object, () => DbClient>();
/** What an adapter's next statement is sent on, said by the adapter itself. */
export const writesOn = (adapter: object, client: () => DbClient): void => {
  ROUTES.set(adapter, client);
};

/**
 * Whether what this adapter writes now is undone with an open transaction: `false` where nobody can say, a
 * store in memory or a wrapper of the app's own. That a transaction is open here is not the question: it may
 * be another client's, and then the write stands whatever becomes of it.
 */
export const writesInTransaction = (adapter: object): boolean => {
  const client = ROUTES.get(adapter)?.();
  return client !== undefined && isTransaction(client);
};

/** `look`, asked again while the store is away. The request's end does not end it, and a failure is the log's. */
async function insisted(userId: string, look: () => Promise<unknown>): Promise<void> {
  try {
    await runToCompletion(() => retry(look, AGAIN));
  } catch (error) {
    logger.error('auth.session.check_after_commit_failed', {
      userId,
      // The code alone: a store's own words may carry what was asked of it.
      code: isUltimateError(error) ? error.code : undefined,
      fix: "await revokeUserSessions(auth, userId, '<why>')   // a session opened on the password or the account as it was may still be live",
    });
  }
}

const taken = (userId: string, look: () => Promise<unknown>): Promise<void> =>
  LOOKING.run(true, () => insisted(userId, look));

/** How long whoever made the change waits for a store that does not answer. The change itself is made. */
export const LISTED_WITHIN_MS = 2_000;

const atMost = async (ms: number, ended: Promise<unknown>): Promise<void> => {
  const late = Promise.withResolvers<void>();
  const timer = setTimeout(late.resolve, ms);
  try {
    await Promise.race([ended, late.promise]);
  } finally {
    clearTimeout(timer);
  }
};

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
  // Nobody awaits it: it ends sessions it knows by id, whatever was opened since.
  tx.onCommit(() => {
    void taken(userId, async () => {
      if (await check()) return;
      for (const one of ids) if (!kept(one)) await endSession(store, { id: one, userId });
    });
  });
}

/**
 * The second sweep of a change that ends a user's sessions, for one made inside a transaction: whoever
 * signed in while it was open saw the account as it was, and no sweep inside it can count on seeing
 * them. It ends what its first list finds, but for what this transaction opened after the change (a reset
 * that signs the person in) and `keepSessionId`.
 *
 * A list tells no session of the new password from one of the old, so it has to come first: the caller of
 * `withTransaction` is not answered before it is, and whoever is told that the password is new signs in
 * after it, on this server or another. Not covered: a sign-in with the new password by somebody who did not
 * wait to be told, and one after a store that gave no list in `LISTED_WITHIN_MS`. Either may have to be made
 * again. What was opened on the account as it was ends once a list is answered. A store that answers none of
 * `AGAIN`'s attempts leaves it live: that is the `auth.session.check_after_commit_failed` line, whose fix,
 * `revokeUserSessions(auth, userId, why)`, is then somebody's to run.
 */
export function sweepAfterCommit(
  store: Pick<SessionStore, 'listSessions' | 'deleteSession'>,
  userId: string,
  keepSessionId: string | null,
): void {
  const tx = currentTx();
  if (tx === undefined) return;
  const ids = new Set(keepSessionId === null ? [] : [keepSessionId]);
  wait(tx, { userId, ids, sweep: true });
  beforeAnswer(async () => {
    const listed = Promise.withResolvers<void>();
    let found: readonly AuthSession[] | undefined;
    const swept = taken(userId, async () => {
      found ??= await store.listSessions(userId);
      listed.resolve();
      for (const session of found) if (!ids.has(session.id)) await endSession(store, session);
    });
    // The list and not the deletes, which know their sessions by id. Or the end of it all, with no list.
    await atMost(LISTED_WITHIN_MS, Promise.race([listed.promise, swept]));
  });
}

/**
 * The second sweep of a change that ended the sessions it saw in its own write: for a sign-in stored in that
 * same moment, on the account as it was. Here and now, and once more after the commit where a transaction is
 * open. It announces that every other session is over, so nobody hears it of a write that was refused. And it
 * cannot fail the change, which is made: whoever made it still has to be told what it answers.
 */
export async function sweepAgain(
  store: Pick<
    SessionStore,
    'listSessions' | 'deleteSession' | 'deleteSessionsForUser' | 'deleteOtherSessions'
  >,
  userId: string,
  keepSessionId: string,
): Promise<number> {
  sweepAfterCommit(store, userId, keepSessionId);
  let ended = 0;
  await insisted(userId, async () => {
    ended += await endUserSessions(store, userId, keepSessionId);
  });
  return ended;
}

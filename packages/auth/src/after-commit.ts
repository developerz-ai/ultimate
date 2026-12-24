// Single responsibility: the look each side of a race takes once ITS OWN write is committed. A sign-in
// writes a session, then reads the account; a reset or a disable writes the account, then ends the
// sessions it finds. Both in that order, whichever is second sees the first: no lock, and nobody waits.
// Inside `withTransaction` a write is committed by the outermost one, so the look is taken there again.

import { asyncContext, isUltimateError, logger, retry, runToCompletion } from '@ultimat3/core';
import { currentTx, type DbClient, type DbTx, liveTxConnection } from '@ultimat3/db';
import type { AuthSession, SessionStore } from './adapter';
import { endSession } from './session-events';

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

/**
 * `look` once the transaction open here has committed: at once, in the order asked for, and never after
 * a rollback. Nothing with no transaction open, where the caller's own look came after its write. Nobody
 * awaits it, so the request's end does not end it, and a failure is the log's.
 */
function afterCommit(userId: string, look: () => Promise<unknown>): void {
  currentTx()?.onCommit(() => {
    LOOKING.run(true, () => runToCompletion(() => retry(look, AGAIN))).catch((error: unknown) => {
      logger.error('auth.session.check_after_commit_failed', {
        userId,
        // The code alone: a store's own words may carry what was asked of it.
        code: isUltimateError(error) ? error.code : undefined,
        fix: "await revokeUserSessions(auth, userId, '<why>')   // a session opened on the password or the account as it was may still be live",
      });
    });
  });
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
  const tx = currentTx();
  if (tx === undefined) return;
  const ids = new Set(keepSessionId === null ? [] : [keepSessionId]);
  wait(tx, { userId, ids, sweep: true });
  let found: readonly AuthSession[] | undefined;
  afterCommit(userId, async () => {
    found ??= await store.listSessions(userId);
    for (const session of found) if (!ids.has(session.id)) await endSession(store, session);
  });
}

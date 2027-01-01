// Single responsibility: a session token to its live session AND its user, in the fewest reads the
// adapter allows — one join when it has `getSessionWithUser`, else `verifySession` then
// `findUserById` — or in the caller's own read, when it joins rows of its own to the session.
// Admission is `admitSession` either way; whether the user may act is the caller's.

import { withPrimaryReads } from '@ultimat3/db';
import type { AuthAdapter, AuthSession, AuthUser, SessionWithUser } from './adapter';
import { sessionUnknown } from './errors';
import {
  admitHeir,
  admitSession,
  parseSessionToken,
  type SessionRuntime,
  verifySession,
} from './session';
import { heirOf } from './session-grace';

export interface VerifiedSession {
  readonly session: AuthSession;
  /** `null` when the session outlived its user — the caller deletes the session and refuses. */
  readonly user: AuthUser | null;
}

/**
 * The caller's own read of the session and its user, by session id: one statement that selects
 * `SESSION_WITH_USER_COLUMNS` beside rows of the caller's own, read with `sessionWithUserOf`.
 * `null` for a session that does not exist.
 */
export type SessionWithUserRead = (sessionId: string) => Promise<SessionWithUser | null>;

/**
 * The user is read only once the session is admitted on the two-read path, and on the join it is
 * read in the same statement but handed back only after admission: a forged or expired token
 * never yields a user either way. `read`, when given, is that join, in place of the adapter's
 * `getSessionWithUser`: an app that needs its own rows beside the session reads them in the same
 * statement, and still nothing it read is trusted until the session is admitted here. A token that
 * does not parse reads nothing. Either join asks the primary: a replica may still hold a session that
 * was ended a moment ago.
 */
export async function verifySessionWithUser(
  runtime: SessionRuntime,
  adapter: AuthAdapter,
  token: string,
  read?: SessionWithUserRead,
): Promise<VerifiedSession> {
  const join = read ?? adapter.getSessionWithUser?.bind(adapter);
  if (join === undefined) {
    const session = await verifySession(runtime, token);
    return { session, user: await adapter.findUserById(session.userId) };
  }
  const parsed = parseSessionToken(token);
  if (parsed === null) throw sessionUnknown();
  const joined = await withPrimaryReads(() => join(parsed.id));
  const heir = joined === null ? await heirOf(runtime, parsed) : null;
  if (heir !== null) {
    const next = await withPrimaryReads(() => join(heir));
    return { session: admitHeir(runtime, next?.session ?? null), user: next?.user ?? null };
  }
  const session = await admitSession(runtime, parsed.secret, joined?.session ?? null);
  return { session, user: joined?.user ?? null };
}

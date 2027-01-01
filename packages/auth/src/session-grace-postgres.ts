// Single responsibility: the two statements behind a session renewed with its old cookie still good for a few
// seconds. The grace is four columns of the session that goes on, never a row under the old id: a server of the
// release before reads `x_sessions` by id, and a row there is a session to it, good for thirty days.

import { type DbClient, type SqlFragment, sql } from '@ultimat3/db';
import type { AuthSession } from './adapter';
import { type Row, STANDS, text, toSession } from './builtin-adapter-rows';
import type { Heir } from './our-adapters';
import { defaultAuthTimeFrom } from './store-clock';

/** Servers share the database and no clock: its own dates the grace, and its own ends it. */
const instant = (at: Date): SqlFragment =>
  defaultAuthTimeFrom() === 'store' ? sql`statement_timestamp()` : sql`${at}::timestamptz`;

/** Born no later than the database's now, as `createSession` stores every other. */
export const bornAt = (createdAt: Date): SqlFragment =>
  defaultAuthTimeFrom() === 'store'
    ? sql`least(${createdAt}::timestamptz, statement_timestamp())`
    : sql`${createdAt}::timestamptz`;

/**
 * ONE statement, so the old session is over and its cookie opens the new one in the same instant, or neither.
 * The DELETE is the claim, as it is in `rotateSession`: of two at once the second finds no row and stores none.
 * `spared` is no for a cookie older than the last password (`endingSessions`): renewed all the same, with no grace.
 */
export async function renewSession(
  db: DbClient,
  from: string,
  to: AuthSession,
  graceMs: number,
  at: Date,
): Promise<AuthSession | null> {
  const row = await db.one<Row>(sql`
      with old as (
        delete from x_sessions s where s.id = ${from} and s.user_id = ${to.userId}
        returning s.id, s.token_hash, ${STANDS} as stood,
                  s.renewed_until is distinct from '-infinity'::timestamptz as spared
      )
      insert into x_sessions (id, user_id, token_hash, created_at, absolute_expires_at, last_seen_at, ip,
                              user_agent, mfa_satisfied, user_epoch,
                              renewed_from, renewed_hash, renewed_epoch, renewed_until)
      select ${to.id}, u.id, ${to.tokenHash}, ${bornAt(to.createdAt)}, ${to.absoluteExpiresAt}::timestamptz,
             ${to.lastSeenAt}::timestamptz, ${to.ip}::text, ${to.userAgent}::text, ${to.mfaSatisfied}::boolean,
             u.session_epoch, case when old.spared then old.id end, old.token_hash, u.session_epoch,
             ${instant(at)} + ${graceMs} * interval '1 millisecond'
        from old join x_users u on u.id = ${to.userId}
       where old.stood
      returning *`);
  return row === null ? null : toSession(row);
}

/**
 * `renewed_epoch` beside `STANDS`, which would do for this release: a password change keeps the session it was
 * made in and stamps it anew, and the release before, which knows nothing of the grace, leaves that open.
 */
export async function heirOfSession(db: DbClient, id: string, at: Date): Promise<Heir | null> {
  const row = await db.one<Row>(sql`
      select s.id, s.renewed_hash from x_sessions s
       where s.renewed_from = ${id} and s.renewed_until > ${instant(at)} and ${STANDS}
         and s.renewed_epoch = (select u.session_epoch from x_users u where u.id = s.user_id)`);
  return row === null ? null : { sessionId: text(row, 'id'), tokenHash: text(row, 'renewed_hash') };
}

/** Every session of the user but one, and the grace of that one: signed out elsewhere is signed out there too. */
export const deleteOthers = (userId: string, keepSessionId: string): SqlFragment => sql`
      with kept as (
        update x_sessions set renewed_from = null
         where id = ${keepSessionId} and user_id = ${userId} and renewed_from is not null
      )
      delete from x_sessions where user_id = ${userId} and id <> ${keepSessionId}`;

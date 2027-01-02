// Single responsibility: the statements of `PostgresAuthAdapter` that write what a person signs in with, a
// password or a second factor, and end the sessions opened on the one before. Each is ONE statement, because
// each is a claim: whoever's `where` still holds is the one that wrote.

import { type DbClient, type SqlFragment, sql } from '@ultimat3/db';
import type { AuthUser, SessionSwap, StoredMfaSecret, UserPatch } from './adapter';
import { type Row, STANDS, text } from './builtin-adapter-rows';

export async function mfaSecretsStored(db: DbClient): Promise<readonly StoredMfaSecret[]> {
  const rows = await db.query<Row>(
    sql`select id, mfa_secret from x_users where mfa_secret is not null order by id`,
  );
  return rows.map((row) => ({ userId: text(row, 'id'), mfaSecret: text(row, 'mfa_secret') }));
}

export async function swapMfaSecret(
  db: DbClient,
  userId: string,
  expected: string,
  next: string,
): Promise<boolean> {
  const row = await db.one<Row>(sql`
      update x_users set mfa_secret = ${next}
       where id = ${userId} and mfa_secret = ${expected}
      returning id`);
  return row !== null;
}

/**
 * A row somebody else's transaction holds is left alone: the hash there still opens the account, and
 * a wait here keeps a connection for a write the next sign-in can make as well.
 */
export async function swapPasswordHash(
  db: DbClient,
  userId: string,
  expected: string,
  next: string,
): Promise<boolean> {
  const row = await db.one<Row>(sql`
      with free as (
        select id from x_users
         where id = ${userId} and password_hash = ${expected}
           for no key update skip locked
      )
      update x_users set password_hash = ${next} from free
       where x_users.id = free.id and x_users.password_hash = ${expected}
      returning x_users.id`);
  return row !== null;
}

/**
 * A patch column is written as `case when <set> then <value> else <column> end` rather than
 * assembled into dynamic SQL: `null` stays a meaningful value ("clear this field") and the
 * statement text remains constant, so the query plan is cached and nothing is interpolated.
 */
export const patched = (patch: UserPatch): SqlFragment => sql`
        password_hash = case when ${patch.passwordHash !== undefined}
          then ${patch.passwordHash ?? null} else password_hash end,
        email_verified_at = case when ${patch.emailVerifiedAt !== undefined}
          then ${patch.emailVerifiedAt ?? null} else email_verified_at end,
        mfa_secret = case when ${patch.mfaSecret !== undefined}
          then ${patch.mfaSecret ?? null} else mfa_secret end,
        recovery_code_hashes = case when ${patch.recoveryCodeHashes !== undefined}
          then ${[...(patch.recoveryCodeHashes ?? [])]} else recovery_code_hashes end,
        disabled_at = case when ${patch.disabledAt !== undefined}
          then ${patch.disabledAt ?? null} else disabled_at end,
        roles = case when ${patch.roles !== undefined}
          then ${[...(patch.roles ?? [])]} else roles end,
        permissions = case when ${patch.permissions !== undefined}
          then ${[...(patch.permissions ?? [])]} else permissions end,
        scopes = case when ${patch.scopes !== undefined}
          then ${[...(patch.scopes ?? [])]} else scopes end,
        org_id = case when ${patch.orgId !== undefined}
          then ${patch.orgId ?? null} else org_id end,
        external_id = case when ${patch.externalId !== undefined}
          then ${patch.externalId ?? null} else external_id end`;

/**
 * The row is `user` still, but for the secret, which every caller names beside it. A date is read to the millisecond,
 * and Postgres keeps it to the microsecond: compared as it is stored, a row would never be the one that was read.
 */
const still = (user: AuthUser | undefined): SqlFragment => sql`(${user === undefined} or (
             email = ${user?.email ?? ''}
             and password_hash is not distinct from ${user?.passwordHash ?? null}::text
             and org_id is not distinct from ${user?.orgId ?? null}::uuid
             and external_id is not distinct from ${user?.externalId ?? null}::text
             and roles = ${[...(user?.roles ?? [])]}::text[]
             and permissions = ${[...(user?.permissions ?? [])]}::text[]
             and scopes = ${[...(user?.scopes ?? [])]}::text[]
             and recovery_code_hashes = ${[...(user?.recoveryCodeHashes ?? [])]}::text[]
             and date_trunc('milliseconds', email_verified_at)
                 is not distinct from ${user?.emailVerifiedAt ?? null}::timestamptz
             and date_trunc('milliseconds', disabled_at)
                 is not distinct from ${user?.disabledAt ?? null}::timestamptz))`;

/** What ends with the patch: every session, but what goes on. */
export interface Ending {
  readonly patch: UserPatch;
  /** The one session that goes on as it is, if it still stands. */
  readonly keep?: string | null | undefined;
  /** Over this authenticator alone, `null` for none, and with `goesOn` in the place of the session it names. */
  readonly factor?: { readonly expected: string | null; readonly goesOn?: SessionSwap | undefined };
}

/**
 * A patch and the end of the sessions opened before it, in ONE statement and under no lock of its own.
 *
 * It raises the account's epoch, and every session carries the one its own statement saw. So one stored at
 * this very moment, which this statement cannot see and nobody will look for, is behind it once this
 * commits: over for every reader (`STANDS`), at any isolation, and whether or not the process lives on. The
 * delete is of rows, never of the right to them.
 *
 * The account's row is taken first, then ALL the person's sessions in one scan, in the order a sweep over
 * `user_id` deletes them in: one session before the others makes a ring with every sign-out everywhere. What
 * reads `held` to its end before anything is written is `count(*)`, and only with its `filter`: of a `where`
 * over no id the planner makes nothing to read. Which of them stand is asked of the rows once taken: a write
 * that waited for another would judge the session that one kept by the stamp it had before. Only those count
 * as ended: the row of one that was over already goes too, and was signed in nowhere.
 */
export function endingSessions(userId: string, { patch, keep, factor }: Ending): SqlFragment {
  const { from, to, spends, judged } = factor?.goesOn ?? {};
  return sql`
      with account as (
        select id, session_epoch from x_users
         where id = ${userId}
           and (${factor === undefined} or mfa_secret is not distinct from ${factor?.expected ?? null}::text)
           and (${spends === undefined} or ${spends ?? null}::text = any(recovery_code_hashes))
           and ${still(judged)}
           for no key update
      ), theirs as (
        select s.id, s.user_epoch from x_sessions s, account where s.user_id = account.id for update of s
      ), held as (
        select theirs.id from theirs, account
         where coalesce(theirs.user_epoch, 0) >= account.session_epoch
      ), written as (
        update x_users set ${patched(patch)}, session_epoch = session_epoch + 1
         where id = ${userId} and exists (select 1 from account)
           and (select count(*) filter (where id = ${from ?? null}::text) from held) >= ${from === undefined ? 0 : 1}
        returning *
      ), kept as (
        update x_sessions set user_epoch = written.session_epoch from written, held
         where x_sessions.id = held.id and held.id = ${keep ?? null}::text
      ), ended as (
        delete from x_sessions using written
         where user_id = written.id and x_sessions.id is distinct from ${keep ?? null}::text
        returning x_sessions.id
      ), opened as (
        insert into x_sessions (id, user_id, token_hash, created_at, absolute_expires_at,
                                last_seen_at, ip, user_agent, mfa_satisfied, user_epoch)
        select ${to?.id ?? null}::text, written.id, ${to?.tokenHash ?? null}::text,
               ${to?.createdAt ?? null}::timestamptz, ${to?.absoluteExpiresAt ?? null}::timestamptz,
               ${to?.lastSeenAt ?? null}::timestamptz, ${to?.ip ?? null}::text,
               ${to?.userAgent ?? null}::text, ${to?.mfaSatisfied ?? false}::boolean, written.session_epoch
          from written where ${to !== undefined}
      )
      select written.*, (select count(*)::int from ended join held using (id)
                          where id is distinct from ${from ?? null}::text) as sessions_ended
        from written`;
}

/**
 * The sessions the write did not see, over already and asked for once it is committed: each is ended as any other,
 * so that what hangs off it (a push device) ends too, and a replica of a release that reads no stamp finds no row.
 */
export const leftBehind = (userId: string): SqlFragment => sql`
      select s.id from x_sessions s where s.user_id = ${userId} and not ${STANDS}`;

/**
 * The row is locked, and the `where` is re-checked against the version a concurrent redemption just
 * committed, so the second of two finds the hash already gone.
 */
export async function takeRecoveryCode(
  db: DbClient,
  userId: string,
  codeHash: string,
): Promise<boolean> {
  const row = await db.one<Row>(sql`
      update x_users
         set recovery_code_hashes = array_remove(recovery_code_hashes, ${codeHash})
       where id = ${userId} and ${codeHash} = any(recovery_code_hashes)
      returning id`);
  return row !== null;
}

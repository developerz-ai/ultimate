// Single responsibility: the statements of `PostgresAuthAdapter` that write or enumerate a second factor.
// Each is ONE statement, because each is a claim: whoever's `where` still holds is the one that wrote.

import { type DbClient, sql } from '@ultimat3/db';
import type { AuthUser, SessionSwap, StoredMfaSecret } from './adapter';
import { type Row, text, toUser } from './builtin-adapter-rows';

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
 * The secret, its recovery codes and the end of every session but the one that goes on: one COMMIT, so no
 * crash leaves an authenticator beside a session opened with less. A concurrent write is waited for, and the
 * `where` asked again of the row it left.
 *
 * The account's row is taken first, as a password change takes it, then ALL the person's sessions in one scan
 * (`count(*)` reads `held` to its end), in the order a sweep over `user_id` deletes them in. Taking its own
 * session before the others made a ring with every sign-out everywhere. What is left are statements that pick
 * sessions some other way, `deleteSessionsCreatedBefore` and the sweep of expired ones: a deadlock with one of
 * those undoes this whole, and `confirmTotpEnrolment` asks again.
 */
export async function swapSecondFactor(
  db: DbClient,
  userId: string,
  expected: string | null,
  next: Pick<AuthUser, 'mfaSecret' | 'recoveryCodeHashes'>,
  goesOn?: SessionSwap,
): Promise<AuthUser | null> {
  const to = goesOn?.to;
  const row = await db.one<Row>(sql`
      with account as (
        select id from x_users
         where id = ${userId} and mfa_secret is not distinct from ${expected}::text
           and (${goesOn?.spends === undefined}
                or ${goesOn?.spends ?? null}::text = any(recovery_code_hashes))
           for no key update
      ), held as (
        select id from x_sessions
         where user_id = ${userId} and exists (select 1 from account)
           for update
      ), mine as (
        delete from x_sessions
         where id = ${goesOn?.from ?? null}::text and user_id = ${userId}
           and (select count(*) from held) > 0
        returning id
      ), written as (
        update x_users
           set mfa_secret = ${next.mfaSecret}, recovery_code_hashes = ${[...next.recoveryCodeHashes]}
         where id = ${userId} and exists (select 1 from account)
           and (${goesOn === undefined} or exists (select 1 from mine))
        returning *
      ), others as (
        delete from x_sessions
         where user_id = ${userId} and id is distinct from ${goesOn?.from ?? null}::text
           and exists (select 1 from written)
      ), opened as (
        insert into x_sessions (id, user_id, token_hash, created_at, absolute_expires_at,
                                last_seen_at, ip, user_agent, mfa_satisfied)
        select ${to?.id ?? null}::text, written.id, ${to?.tokenHash ?? null}::text,
               ${to?.createdAt ?? null}::timestamptz, ${to?.absoluteExpiresAt ?? null}::timestamptz,
               ${to?.lastSeenAt ?? null}::timestamptz, ${to?.ip ?? null}::text,
               ${to?.userAgent ?? null}::text, ${to?.mfaSatisfied ?? false}::boolean
          from written where ${goesOn !== undefined}
      )
      select * from written`);
  return row === null ? null : toUser(row);
}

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

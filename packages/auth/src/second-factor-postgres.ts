// Single responsibility: the statements of `PostgresAuthAdapter` that write or enumerate a second factor.
// Each is a claim, whoever's `where` still holds is the one that wrote: ONE statement, but for the swap that
// ends sessions, which holds the account first.

import {
  currentTx,
  type DbClient,
  liveTxConnection,
  outsideTransaction,
  sql,
  withPrimaryReads,
  withTransaction,
} from '@ultimat3/db';
import type { AuthUser, SessionStore, SessionSwap, StoredMfaSecret } from './adapter';
import { isTransaction, sweepAfterCommit } from './after-commit';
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

/** The server process a statement sent on `client` now runs in. */
const backendOf = async (client: DbClient): Promise<unknown> =>
  (await withPrimaryReads(() => client.one<Row>(sql`select pg_backend_pid() as pid`)))?.['pid'];

/**
 * `write` under one COMMIT, where every other statement of an adapter over `client` runs: in the transaction
 * `client` is, or in one of its own. `beside` says that one is of its own while the caller has another open,
 * which it must not wait for: that one waits for it.
 *
 * A client that a transaction is open on is asked which of the two it is. PGlite has one session, so what it
 * sends is inside, and a second BEGIN would wait without end; a pool sends on another connection.
 */
const inOneTransaction = async <T>(
  client: DbClient,
  write: (tx: DbClient, beside: boolean) => Promise<T>,
): Promise<T> => {
  if (isTransaction(client)) return await write(client, false);
  const open = liveTxConnection() === undefined ? undefined : currentTx();
  if (open?.origin === client && (await backendOf(client)) === (await backendOf(open))) {
    return await write(open, false);
  }
  return await outsideTransaction(() =>
    withTransaction((tx) => write(tx, open !== undefined), { client, isolation: 'read committed' }),
  );
};

/**
 * The secret, its recovery codes and the end of every session but the one that goes on: one COMMIT, so no
 * crash leaves an authenticator beside a session opened with less.
 *
 * The account's row is held `for update` first, in a statement of its own. A session names its account by a
 * foreign key, so storing one waits for that lock, or is waited for by it: one stored before is seen by the
 * statement below, which begins after, and the sign-in of one stored after reads the new factor. So nobody has to
 * look again, and nothing opened with the new factor is ever swept.
 *
 * Two cases owe the look after the commit instead (`sweepAfterCommit`). A transaction of the app's that is not
 * `read committed` still reads as it was when it began. And beside one, that lock would wait for any row the app
 * wrote there which names the account, and so for the caller: it is the one every other write takes.
 *
 * Then ALL the person's sessions in one scan (`count(*)` reads `held` to its end), in the order a sweep over
 * `user_id` deletes them in. Taking its own session before the others made a ring with every sign-out
 * everywhere. What is left are transactions that hold a session and then want the account, and statements that
 * pick sessions some other way (`deleteSessionsCreatedBefore`, the sweep of expired ones): a deadlock with one
 * of those undoes this whole, and `confirmTotpEnrolment` asks again.
 */
export const swapSecondFactor = (
  store: Pick<SessionStore, 'listSessions' | 'deleteSession'>,
  client: DbClient,
  userId: string,
  expected: string | null,
  next: Pick<AuthUser, 'mfaSecret' | 'recoveryCodeHashes'>,
  goesOn?: SessionSwap,
): Promise<AuthUser | null> =>
  inOneTransaction(client, async (tx, beside) => {
    const account = await tx.one<Row>(sql`
      select current_setting('transaction_isolation') as isolation
        from x_users where id = ${userId} ${beside ? sql`for no key update` : sql`for update`}`);
    if (account === null) return null;
    const written = await swapHeld(tx, userId, expected, next, goesOn);
    if (written !== null && (beside || text(account, 'isolation') !== 'read committed')) {
      sweepAfterCommit(store, userId, goesOn?.to.id ?? null);
    }
    return written;
  });

async function swapHeld(
  tx: DbClient,
  userId: string,
  expected: string | null,
  next: Pick<AuthUser, 'mfaSecret' | 'recoveryCodeHashes'>,
  goesOn: SessionSwap | undefined,
): Promise<AuthUser | null> {
  const to = goesOn?.to;
  const row = await tx.one<Row>(sql`
      with account as (
        select id from x_users
         where id = ${userId} and mfa_secret is not distinct from ${expected}::text
           and (${goesOn?.spends === undefined}
                or ${goesOn?.spends ?? null}::text = any(recovery_code_hashes))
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

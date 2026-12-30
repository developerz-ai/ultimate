// Single responsibility: the statements of `PostgresAuthAdapter` that write or enumerate a second factor.
// Each is ONE statement, because each is a claim: whoever's `where` still holds is the one that wrote.

import { type DbClient, sql } from '@ultimat3/db';
import type { AuthUser, StoredMfaSecret } from './adapter';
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
 * The secret and its recovery codes together, so no sign-in meets one without the other. A concurrent write
 * is waited for, and the `where` asked again of the row it left.
 */
export async function swapSecondFactor(
  db: DbClient,
  userId: string,
  expected: string | null,
  next: Pick<AuthUser, 'mfaSecret' | 'recoveryCodeHashes'>,
): Promise<AuthUser | null> {
  const row = await db.one<Row>(sql`
      update x_users
         set mfa_secret = ${next.mfaSecret}, recovery_code_hashes = ${[...next.recoveryCodeHashes]}
       where id = ${userId} and mfa_secret is not distinct from ${expected}::text
      returning *`);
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

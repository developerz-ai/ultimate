// Single responsibility: `x_*` rows as they arrive from the driver — `unknown` values under
// snake_case names — read into the domain objects `PostgresAuthAdapter` answers with. Typed
// readers, no `any`: a renamed column reads as its empty value here and fails a round-trip test,
// never as a silent `undefined`.

import { type SqlFragment, sql } from '@ultimat3/db';
import type {
  ApiKeyListing,
  AuthAccount,
  AuthApiKeyRecord,
  AuthSession,
  AuthUser,
  AuthVerification,
  SessionWithUser,
} from './adapter';

export type Row = Readonly<Record<string, unknown>>;

const textOrNull = (row: Row, key: string): string | null => {
  const value = row[key];
  return typeof value === 'string' ? value : null;
};

export const text = (row: Row, key: string): string => textOrNull(row, key) ?? '';

const flag = (row: Row, key: string): boolean => row[key] === true;

const list = (row: Row, key: string): readonly string[] => {
  const value = row[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
};

const dateOrNull = (row: Row, key: string): Date | null => {
  const value = row[key];
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
};

const date = (row: Row, key: string): Date => dateOrNull(row, key) ?? new Date(0);

export const toUser = (row: Row): AuthUser => ({
  id: text(row, 'id'),
  email: text(row, 'email'),
  emailVerifiedAt: dateOrNull(row, 'email_verified_at'),
  passwordHash: textOrNull(row, 'password_hash'),
  orgId: textOrNull(row, 'org_id'),
  roles: list(row, 'roles'),
  permissions: list(row, 'permissions'),
  scopes: list(row, 'scopes'),
  mfaSecret: textOrNull(row, 'mfa_secret'),
  recoveryCodeHashes: list(row, 'recovery_code_hashes'),
  externalId: textOrNull(row, 'external_id'),
  disabledAt: dateOrNull(row, 'disabled_at'),
  createdAt: date(row, 'created_at'),
});

export const toSession = (row: Row): AuthSession => ({
  id: text(row, 'id'),
  userId: text(row, 'user_id'),
  tokenHash: text(row, 'token_hash'),
  createdAt: date(row, 'created_at'),
  absoluteExpiresAt: date(row, 'absolute_expires_at'),
  lastSeenAt: date(row, 'last_seen_at'),
  ip: textOrNull(row, 'ip'),
  userAgent: textOrNull(row, 'user_agent'),
  mfaSatisfied: flag(row, 'mfa_satisfied'),
});

export const toAccount = (row: Row): AuthAccount => ({
  id: text(row, 'id'),
  userId: text(row, 'user_id'),
  provider: text(row, 'provider'),
  providerAccountId: text(row, 'provider_account_id'),
  accessToken: textOrNull(row, 'access_token'),
  refreshToken: textOrNull(row, 'refresh_token'),
  expiresAt: dateOrNull(row, 'expires_at'),
  createdAt: date(row, 'created_at'),
  // Absent for none, as the memory store reads.
  ...(textOrNull(row, 'unproven_email') === null
    ? {}
    : { unprovenEmail: text(row, 'unproven_email') }),
});

export const toVerification = (row: Row): AuthVerification => ({
  id: text(row, 'id'),
  purpose: text(row, 'purpose'),
  identifier: text(row, 'identifier'),
  tokenHash: text(row, 'token_hash'),
  expiresAt: date(row, 'expires_at'),
  consumedAt: dateOrNull(row, 'consumed_at'),
  createdAt: date(row, 'created_at'),
});

/** A key without its hash: what `listApiKeysByOrg` selects, and the rest of a whole record. */
export const toApiKeyListing = (row: Row): ApiKeyListing => ({
  id: text(row, 'id'),
  prefix: text(row, 'prefix'),
  userId: textOrNull(row, 'user_id'),
  orgId: textOrNull(row, 'org_id'),
  scopes: list(row, 'scopes'),
  lastUsedAt: dateOrNull(row, 'last_used_at'),
  expiresAt: dateOrNull(row, 'expires_at'),
  revokedAt: dateOrNull(row, 'revoked_at'),
  createdAt: date(row, 'created_at'),
  // Absent for none, as the memory store reads: a name is the one optional field of the row.
  ...(textOrNull(row, 'name') === null ? {} : { name: text(row, 'name') }),
});

export const toApiKey = (row: Row): AuthApiKeyRecord => ({
  ...toApiKeyListing(row),
  keyHash: text(row, 'key_hash'),
});

/**
 * Whether `x_sessions s` still stands: not behind its account. No stamp counts as 0, so what a release before it
 * stores is over from the account's first change on, whenever it was stored. Not `=`: a statement that waited for a
 * row re-reads that row alone, and one stamped anew meanwhile is ahead of the account as it first saw it.
 */
export const STANDS: SqlFragment = sql`(coalesce(s.user_epoch, 0)
  >= (select u.session_epoch from x_users u where u.id = s.user_id))`;

/** The count a row carries, for `sessionWithUserOf`, which asks what `STANDS` does. */
const epoch = (row: Row, key: string): number => {
  const value = row[key];
  return typeof value === 'number' ? value : 0;
};

/**
 * The columns of `row` whose names start with `prefix`, under their bare names: one side of a join
 * whose two tables share column names (`id`, `created_at`), aliased apart in the select list.
 */
export const unprefixed = (row: Row, prefix: string): Row =>
  Object.fromEntries(
    Object.entries(row)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => [key.slice(prefix.length), value]),
  );

/**
 * The select list of a session joined to its user, every column aliased: the session's as `s_*`,
 * the user's as `u_*`, over `x_sessions s left join x_users u on u.id = s.user_id`. What the
 * builtin adapter's `getSessionWithUser` selects, exported so an app can join rows of its own to
 * the same statement (aliased apart from these) and hand the row to `sessionWithUserOf`. A column
 * renamed here fails the adapter's round-trip tests, so the two never drift.
 */
export const SESSION_WITH_USER_COLUMNS: SqlFragment = sql`
  s.id as s_id, s.user_id as s_user_id, s.token_hash as s_token_hash,
  s.created_at as s_created_at, s.absolute_expires_at as s_absolute_expires_at,
  s.last_seen_at as s_last_seen_at, s.ip as s_ip, s.user_agent as s_user_agent,
  s.mfa_satisfied as s_mfa_satisfied, s.user_epoch as s_user_epoch,
  u.session_epoch as u_session_epoch,
  u.id as u_id, u.email as u_email, u.email_verified_at as u_email_verified_at,
  u.password_hash as u_password_hash, u.org_id as u_org_id, u.roles as u_roles,
  u.permissions as u_permissions, u.scopes as u_scopes, u.mfa_secret as u_mfa_secret,
  u.recovery_code_hashes as u_recovery_code_hashes, u.external_id as u_external_id,
  u.disabled_at as u_disabled_at, u.created_at as u_created_at`;

/**
 * A row carrying `SESSION_WITH_USER_COLUMNS` read into the session and its user: `null` when the row
 * holds no session, or one that ended with the password or the authenticator it was opened on,
 * `user: null` when the session outlived its user. Columns of any other prefix
 * are ignored. The session is NOT admitted here: hand it to `verifySessionWithUser`, which checks
 * the secret and both clocks before it answers the user.
 */
export function sessionWithUserOf(row: Row): SessionWithUser | null {
  const session = unprefixed(row, 's_');
  if (textOrNull(session, 'id') === null) return null;
  const user = unprefixed(row, 'u_');
  if (epoch(session, 'user_epoch') < epoch(user, 'session_epoch')) return null;
  return {
    session: toSession(session),
    user: textOrNull(user, 'id') === null ? null : toUser(user),
  };
}

// Single responsibility: every auth table the boot applies, and nothing else — shipped as the LEAF
// `@ultimat3/auth/schema`, so `@ultimat3/cli`'s `FRAMEWORK_SCHEMA` reads the DDL in every role
// (`ROLE=migrate` first) without the barrel. Imports its sibling leaf and db's `tableDdl`, nothing
// more (`schema-subpath.test.ts`). Strings: what auth stores is verifiable by reading, never trusting.
//
// `AUTH_TABLES` is the DDL `PostgresAuthAdapter` expects, upgrades of an older table included.
// There is nothing to paste into a migration: the per-table exports and `X_USERS_MIGRATION_1_3`
// are gone (22.0.0), and the per-table constants below stay module-private for that reason.
//
// What is at rest, stated column by column rather than as a claim:
//
// | Column | Holds |
// |---|---|
// | `x_users.password_hash` | an argon2id digest, never the password |
// | `x_users.recovery_code_hashes` | SHA-256 digests, never the codes (`mfa.ts`) |
// | `x_users.mfa_secret` | the TOTP seed SEALED under the app's master key (`mfa-secret.ts`) |
// | `x_accounts.access_token` / `refresh_token` | **nothing.** The framework writes `null` |
// | `x_sessions.*`, `x_verifications.token_hash` | digests and metadata, never a token |
//
// `mfa_secret` cannot be a digest: a TOTP seed is symmetric, so verifying a code needs the seed
// itself. It is sealed with `purpose: 'auth:x_users.mfa_secret'`, written by `saveTotpSecret` and
// opened by `openTotpSecret`, which REFUSES a value that is not sealed (`X_MFA_SECRET_UNSEALED`).
// The column type is unchanged, so there is no DDL to upgrade — a row written before sealing is
// sealed in place by `x auth seal-mfa`, once.
//
// The two `x_accounts` token columns are kept in the DDL and written `null`: they held live
// provider credentials in the clear and nothing in this package ever read them back
// (`oauth-login.ts`'s `accountFor`). The columns stay so an app that deliberately stores tokens
// through its own `linkAccount` has somewhere to put them, and so an existing deployment needs
// no migration to stop.

import { type TableStorage, tableDdl, tableStorage } from '@ultimat3/db';

const X_USERS_TABLE = `create table if not exists x_users (
  id                    uuid primary key,
  email                 text not null unique,
  email_verified_at     timestamptz,
  password_hash         text,
  org_id                uuid,
  roles                 text[] not null default '{}',
  permissions           text[] not null default '{}',
  scopes                text[] not null default '{}',
  external_id           text unique,
  -- The TOTP seed, sealed (x1.<keyId>.<iv>.<ciphertext>). Never base32 in the clear.
  mfa_secret            text,
  recovery_code_hashes  text[] not null default '{}',
  disabled_at           timestamptz,
  created_at            timestamptz not null default now(),
  -- Goes up with each new password, disable or authenticator that ends the sessions before it.
  session_epoch         integer not null default 0
);
create index if not exists x_users_org_id_idx on x_users (org_id)`;

/**
 * What `x_users` gained in 1.3.0 and since, applied at EVERY boot right after the create, so a table made
 * before is brought up to date with no hand-run migration — this was `X_USERS_MIGRATION_1_3`,
 * exported for an app to run and applied by nothing. Idempotent (`if not exists`) and additive:
 * each column has a default or is nullable, so on a live table it is a catalog update, not a
 * rewrite, and a second boot does nothing.
 */
const X_USERS_UPGRADE = [
  `alter table x_users add column if not exists scopes text[] not null default '{}'`,
  'alter table x_users add column if not exists external_id text',
  'create unique index if not exists x_users_external_id_key on x_users (external_id)',
  'create index if not exists x_users_org_id_idx on x_users (org_id)',
  'alter table x_users add column if not exists session_epoch integer not null default 0',
].join(';\n');

// `id` is the public half of the cookie; `token_hash` is sha256 of the secret half. `user_epoch` is the
// account's `session_epoch` as the statement that stored the session saw it: behind it, the session is over,
// whoever looks and whether anybody swept. Null, as a release before the column stores it, counts as 0.
// `renewed_*` is the session this one took the place of, whose cookie opens it until `renewed_until`
// (`session-grace.ts`): its id, the hash of its secret half, and the account's epoch then. Null for nearly all;
// `renewed_until` is `-infinity` for a session a password change kept, whose own cookie is never given any.
const X_SESSIONS_TABLE = `create table if not exists x_sessions (
  id                    text primary key,
  user_id               uuid not null references x_users (id) on delete cascade,
  token_hash            text not null,
  created_at            timestamptz not null default now(),
  absolute_expires_at   timestamptz not null,
  last_seen_at          timestamptz not null default now(),
  ip                    text,
  user_agent            text,
  mfa_satisfied         boolean not null default false,
  user_epoch            integer,
  renewed_from          text,
  renewed_hash          text,
  renewed_epoch         integer,
  renewed_until         timestamptz
);
create index if not exists x_sessions_user_id_idx on x_sessions (user_id);
create index if not exists x_sessions_absolute_expires_at_idx on x_sessions (absolute_expires_at);
create index if not exists x_sessions_created_at_idx on x_sessions (created_at)`;

/** On `X_USERS_UPGRADE`'s rule: additive and nullable. The index after the column it is on. */
const X_SESSIONS_UPGRADE = [
  'alter table x_sessions add column if not exists user_epoch integer',
  'alter table x_sessions add column if not exists renewed_from text',
  'alter table x_sessions add column if not exists renewed_hash text',
  'alter table x_sessions add column if not exists renewed_epoch integer',
  'alter table x_sessions add column if not exists renewed_until timestamptz',
  `create index if not exists x_sessions_renewed_from_idx on x_sessions (renewed_from)
  where renewed_from is not null`,
].join(';\n');

// `user_id` is indexed for `assertNotHeld`, which reads an account's links at every door that proves
// an address. An index here also reaches a table made before it: the apply runs each statement whose
// object is missing, by name, `concurrently` where the table is large (`framework-schema-plan.ts`).
const X_ACCOUNTS_TABLE = `create table if not exists x_accounts (
  id                    uuid primary key,
  user_id               uuid not null references x_users (id) on delete cascade,
  provider              text not null,
  provider_account_id   text not null,
  -- Written NULL by the framework. Nothing reads them back, and a live provider credential at
  -- rest turns a database dump into third-party access. Kept for an app's own linkAccount().
  access_token          text,
  refresh_token         text,
  expires_at            timestamptz,
  created_at            timestamptz not null default now(),
  unique (provider, provider_account_id)
);
create index if not exists x_accounts_user_id_idx on x_accounts (user_id)`;

/** `AuthAccount.unprovenEmail`, on `X_USERS_UPGRADE`'s rule: additive and nullable. */
const X_ACCOUNTS_UPGRADE = 'alter table x_accounts add column if not exists unproven_email text';

// One live token per (purpose, identifier): issuing a new one overwrites the old. The index is the
// hourly sweep's, and its WHERE is that statement's own (`verification-purge.ts`), letter for letter: over
// `expires_at` alone it holds every `joined:` mark, which no sweep takes, and each pass reads them all.
const X_VERIFICATIONS_TABLE = `create table if not exists x_verifications (
  id                    text primary key,
  purpose               text not null,
  identifier            text not null,
  token_hash            text not null,
  expires_at            timestamptz not null,
  consumed_at           timestamptz,
  created_at            timestamptz not null default now(),
  unique (purpose, identifier)
);
create index if not exists x_verifications_expires_at_idx on x_verifications (expires_at)
  where consumed_at is not null or (token_hash not like 'joined:%' and purpose not like '%:joined')`;

// The first index is `listApiKeysByOrg`'s order, term by term, its `id collate "C"` tiebreak included:
// a page is a range of the index, wherever in the list it starts. The second is what ending a person's
// keys, and erasing the person, looks them up by; partial, since an org's own key names no user.
const X_API_KEYS_TABLE = `create table if not exists x_api_keys (
  id                    text primary key,
  prefix                text not null unique,
  key_hash              text not null,
  user_id               uuid,
  org_id                uuid,
  scopes                text[] not null default '{}',
  last_used_at          timestamptz,
  expires_at            timestamptz,
  revoked_at            timestamptz,
  created_at            timestamptz not null default now()
);
create index if not exists x_api_keys_org_id_created_at_idx
  on x_api_keys (org_id, created_at desc, id collate "C" desc);
create index if not exists x_api_keys_user_id_idx on x_api_keys (user_id)
  where user_id is not null`;

/** What `x_api_keys` gained with key names, on `X_USERS_UPGRADE`'s rule: additive and nullable. */
const X_API_KEYS_UPGRADE = 'alter table x_api_keys add column if not exists name text';

// Passkeys (`passkey-*.ts`). Byte fields are base64url text; the challenge row holds the
// challenge's sha256, never the challenge; evidence carries its own key so it verifies alone.
const X_PASSKEYS_TABLE = `create table if not exists x_passkeys (
  id                    text primary key,
  user_id               uuid not null references x_users (id) on delete cascade,
  public_key            text not null,
  algorithm             integer not null,
  sign_count            bigint not null default 0,
  transports            text[] not null default '{}',
  created_at            timestamptz not null default now(),
  last_used_at          timestamptz,
  label                 text
);
create index if not exists x_passkeys_user_id_idx on x_passkeys (user_id)`;

/**
 * What `x_passkeys` gained with passkey labels, applied at every boot right after the create, on
 * `X_USERS_UPGRADE`'s rule: idempotent, additive, nullable — a catalog update on a live table.
 */
const X_PASSKEYS_UPGRADE = 'alter table x_passkeys add column if not exists label text';

// No index on `user_id`, though it is a foreign key: every challenge issued deletes the expired ones
// first (`passkey-postgres.ts`), so a user's delete reads minutes of rows.
const X_PASSKEY_CHALLENGES_TABLE = `create table if not exists x_passkey_challenges (
  id                    text primary key,
  ceremony              text not null,
  user_id               uuid references x_users (id) on delete cascade,
  digest                text,
  nonce                 text,
  expires_at            timestamptz not null,
  created_at            timestamptz not null default now()
);
create index if not exists x_passkey_challenges_expires_at_idx on x_passkey_challenges (expires_at)`;

const X_PASSKEY_EVIDENCE_TABLE = `create table if not exists x_passkey_evidence (
  id                    text primary key,
  user_id               uuid not null references x_users (id) on delete cascade,
  credential_id         text not null,
  digest                text not null,
  nonce                 text not null,
  authenticator_data    text not null,
  client_data_json      text not null,
  signature             text not null,
  public_key            text not null,
  algorithm             integer not null,
  created_at            timestamptz not null default now()
);
create index if not exists x_passkey_evidence_digest_idx on x_passkey_evidence (digest);
create index if not exists x_passkey_evidence_user_id_idx on x_passkey_evidence (user_id)`;

/** Ordered by foreign-key dependency — run them top to bottom. */
export const AUTH_TABLES: readonly string[] = Object.freeze([
  X_USERS_TABLE,
  X_USERS_UPGRADE,
  X_SESSIONS_TABLE,
  X_SESSIONS_UPGRADE,
  X_ACCOUNTS_TABLE,
  X_ACCOUNTS_UPGRADE,
  X_VERIFICATIONS_TABLE,
  X_API_KEYS_TABLE,
  X_API_KEYS_UPGRADE,
  X_PASSKEYS_TABLE,
  X_PASSKEYS_UPGRADE,
  X_PASSKEY_CHALLENGES_TABLE,
  X_PASSKEY_EVIDENCE_TABLE,
]);

export const AUTH_TABLE_NAMES: readonly string[] = Object.freeze([
  'x_users',
  'x_sessions',
  'x_accounts',
  'x_verifications',
  'x_api_keys',
  'x_passkeys',
  'x_passkey_challenges',
  'x_passkey_evidence',
]);

/**
 * How `x_auth_lockouts` is STORED: LOGGED, stated rather than left to the default, so drift
 * catches a hand `set unlogged` and every boot's `alter … set logged` converges one. A crash must
 * never forget a lockout — that forgetting IS the spray it exists to stop (`x_rate_limit` may be
 * unlogged: a refilled bucket is one free burst, never a bypass). `@ultimat3/cli`'s framework
 * schema compares this same value against `pg_class`.
 */
export const AUTH_LOCKOUTS_STORAGE: TableStorage = tableStorage('x_auth_lockouts', {
  unlogged: false,
});

/**
 * `postgresAuthLimiter`'s table (`rate-limit-postgres.ts`).
 *
 * Applied by the boot, never by an app migration — the rule `SQL_IDEMPOTENCY_TABLE` follows, so
 * `x dev`, the container's `web` role and `ROLE=migrate` all install it.
 *
 * ONE row per key, holding every attempt still inside the window. The window this package enforces
 * is a SLIDING one, so the instants are kept (a counter plus a window end is a fixed window, which
 * admits `maxAttempts` at the end of one and `maxAttempts` again at the start of the next). They
 * are kept IN the row because the row is what a concurrent take waits on: a count over a second
 * table reads its statement's snapshot, and that snapshot predates the wait.
 *
 * The two `add column` lines are the upgrade of a table made before the reservation, on the rule
 * `x_users` follows: additive, defaulted, idempotent, applied at every boot. The name and the
 * first two columns are unchanged on purpose — a replica still running the previous release reads
 * and writes this table as it always did, so a lockout holds on both sides of a rolling deploy.
 */
export const SQL_AUTH_LIMIT_TABLES = `
${tableDdl(
  AUTH_LOCKOUTS_STORAGE,
  `
  key             text     primary key,
  locked_until_ms bigint   not null,
  attempts_ms     bigint[] not null default '{}',
  admitted        boolean  not null default true`,
)}

alter table x_auth_lockouts add column if not exists attempts_ms bigint[] not null default '{}';
alter table x_auth_lockouts add column if not exists admitted boolean not null default true;

create index if not exists x_auth_lockouts_until_idx on x_auth_lockouts (locked_until_ms);
`;

/** `postgresTotpReplayGuard`'s spent steps (`mfa-replay-postgres.ts`). Applied by the boot, likewise. */
export const SQL_TOTP_REPLAY_TABLE = `
create table if not exists x_totp_steps (
  subject text        not null,
  step    bigint      not null,
  used_at timestamptz not null,
  primary key (subject, step)
);

create index if not exists x_totp_steps_step_idx on x_totp_steps (step);
`;

/** The authorization server's five tables: their own leaf, re-exported so `./schema` is one import. */
export { AUTH_SERVER_TABLES, SQL_AUTH_SERVER_TABLES } from './authorization-server-schema';

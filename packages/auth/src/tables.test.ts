// Single responsibility: `AUTH_TABLES` is the WHOLE auth schema a boot applies, upgrades included.
// `X_USERS_MIGRATION_1_3` was exported for an app to run by hand and applied by nothing, so a
// database created before 1.3 kept an `x_users` with no `scopes` and no `external_id` forever.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { type DbClient, type PgliteClient, pgliteClient, raw } from '@ultimat3/db';
import { AUTH_TABLES, SQL_AUTH_SERVER_TABLES } from './tables';

const PGLITE_BOOT_MS = 30_000;
let client: PgliteClient;

beforeEach(async () => {
  client = pgliteClient();
  await client.query(raw('select 1'));
}, PGLITE_BOOT_MS);
afterEach(() => client.close(), PGLITE_BOOT_MS);

const apply = async (client: DbClient, ddl: readonly string[]): Promise<void> => {
  for (const entry of ddl) {
    for (const statement of entry.split(';')) {
      if (statement.trim() !== '') await client.execute(raw(statement));
    }
  }
};

const columnsOf = async (client: DbClient, table: string): Promise<readonly string[]> =>
  (
    await client.query<{ column_name: string }>(
      raw(`select column_name from information_schema.columns where table_name = '${table}'`),
    )
  ).map((row) => row.column_name);

const indexesOf = async (client: DbClient, table: string): Promise<readonly string[]> =>
  (
    await client.query<{ indexdef: string }>(
      raw(`select indexdef from pg_indexes where tablename = '${table}'`),
    )
  ).map((row) => row.indexdef);

describe('AUTH_TABLES upgrades an older table in place', () => {
  test(
    'a 1.2 users table gains scopes and external_id, and a second boot changes nothing',
    async () => {
      // The table as 1.2 created it: no `scopes`, no `external_id`.
      await client.execute(
        raw(`create table x_users (
          id uuid primary key, email text not null unique, email_verified_at timestamptz,
          password_hash text, org_id uuid, roles text[] not null default '{}',
          permissions text[] not null default '{}', mfa_secret text,
          recovery_code_hashes text[] not null default '{}', disabled_at timestamptz,
          created_at timestamptz not null default now())`),
      );
      await apply(client, AUTH_TABLES);
      expect(await columnsOf(client, 'x_users')).toEqual(
        expect.arrayContaining(['scopes', 'external_id']),
      );
      await apply(client, AUTH_TABLES);
      expect(await columnsOf(client, 'x_sessions')).toContain('mfa_satisfied');
    },
    PGLITE_BOOT_MS,
  );

  test('x_accounts and x_api_keys as 33.2 made them gain the index each growing read needs', async () => {
    await apply(client, AUTH_TABLES);
    for (const table of ['x_accounts', 'x_api_keys']) {
      await client.execute(raw(`drop table if exists ${table}`));
    }
    await client.execute(
      raw(`create table x_accounts (
        id uuid primary key, user_id uuid not null references x_users (id) on delete cascade,
        provider text not null, provider_account_id text not null, access_token text,
        refresh_token text, expires_at timestamptz, created_at timestamptz not null default now(),
        unproven_email text, unique (provider, provider_account_id))`),
    );
    await client.execute(
      raw(`create table x_api_keys (
        id text primary key, prefix text not null unique, key_hash text not null, user_id uuid,
        org_id uuid, scopes text[] not null default '{}', last_used_at timestamptz,
        expires_at timestamptz, revoked_at timestamptz,
        created_at timestamptz not null default now(), name text)`),
    );
    await apply(client, AUTH_TABLES);
    expect(await indexesOf(client, 'x_api_keys')).toContain(
      'CREATE INDEX x_api_keys_user_id_idx ON public.x_api_keys USING btree (user_id) WHERE (user_id IS NOT NULL)',
    );
    expect(await indexesOf(client, 'x_accounts')).toContain(
      'CREATE INDEX x_accounts_user_id_idx ON public.x_accounts USING btree (user_id)',
    );
    expect(await indexesOf(client, 'x_api_keys')).toContain(
      'CREATE INDEX x_api_keys_org_id_created_at_idx ON public.x_api_keys USING btree (org_id, created_at DESC, id COLLATE "C" DESC)',
    );
  });
});

describe('deleting a row another auth table references', () => {
  // Postgres looks up every referencing row on a delete, and indexes no foreign key by itself.
  test('finds what refers to it in an index, unless the table is swept', async () => {
    await apply(client, [...AUTH_TABLES, SQL_AUTH_SERVER_TABLES]);
    const scanned = await client.query<{ reference: string }>(
      raw(`select c.conrelid::regclass || '.' || a.attname as reference
             from pg_constraint c
             join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
            where c.contype = 'f' and not exists (
              select 1 from pg_index i
               where i.indrelid = c.conrelid and i.indkey[0] = c.conkey[1])
            order by 1`),
    );
    // Every challenge issued deletes the expired ones first, so it holds minutes of them.
    expect(scanned.map((row) => row.reference)).toEqual(['x_passkey_challenges.user_id']);
  });
});

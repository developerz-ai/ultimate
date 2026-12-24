// Key names and the org list against a real server: a table made before the column, the statements the
// previous release still sends beside a new process, keys issued inside one millisecond, and an app's
// own key table moved in with every issued token still working.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { frozenClock, probeDatabaseName } from '@ultimat3/core';
import { type PostgresClient, postgresClient, raw, sql } from '@ultimat3/db';
import { listOrgApiKeys } from './api-key-listing';
import { issueApiKey, verifyApiKey } from './api-keys';
import { type Auth, defineAuth } from './auth';
import { postgresAuthAdapter } from './builtin-adapter';
import { AUTH_TABLES } from './tables';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
const NAME = probeDatabaseName('x_auth_key_names_probe');
const ORG = '00000000-0000-7000-8000-00000000c001';
const MOVED = '00000000-0000-7000-8000-00000000c002';
const clock = frozenClock(1_700_000_000_000);

/** `x_api_keys` as every release before names created it. */
const BEFORE_NAMES = `create table x_api_keys (
  id text primary key, prefix text not null unique, key_hash text not null, user_id uuid, org_id uuid,
  scopes text[] not null default '{}', last_used_at timestamptz, expires_at timestamptz,
  revoked_at timestamptz, created_at timestamptz not null default now())`;

describe.skipIf(url === '')('live · api key names and the org list', () => {
  let admin: PostgresClient;
  let client: PostgresClient;
  let auth: Auth;

  /** The insert the previous release sends: it names no `name`. */
  const insertAsBefore = (id: string, createdAt: string) =>
    client.execute(sql`
      insert into x_api_keys (id, prefix, key_hash, user_id, org_id, scopes, expires_at, created_at)
      values (${id}, ${`ult_dev_${id}`}, ${'digest'}, ${null}, ${ORG}, ${['a:read']}, ${null},
              ${createdAt}::timestamptz)`);
  const applySchema = async (): Promise<void> => {
    for (const entry of AUTH_TABLES) {
      for (const statement of entry.split(';')) {
        if (statement.trim() !== '') await client.execute(raw(statement));
      }
    }
  };

  beforeAll(async () => {
    admin = postgresClient({ url, applicationName: 'auth-key-names-admin' });
    await admin.execute(raw(`create database ${NAME}`));
    const own = new URL(url);
    own.pathname = `/${NAME}`;
    client = postgresClient({ url: own.href, applicationName: 'auth-key-names' });
    auth = defineAuth({ adapter: postgresAuthAdapter(client, clock), clock });
    await client.execute(raw(BEFORE_NAMES));
    await insertAsBefore('old1', '2026-01-01T00:00:00Z');
    await applySchema();
  });

  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database if exists ${NAME} with (force)`));
    await admin.close();
  });

  test('a table made before names gains the column; its rows and the old insert go on', async () => {
    await insertAsBefore('old2', '2026-01-02T00:00:00Z');
    const { record, plaintext } = issueApiKey({
      env: 'dev',
      scopes: ['a:read'],
      orgId: ORG,
      name: 'CI deploys',
      clock: frozenClock(new Date('2026-01-03T00:00:00Z').getTime()),
    });
    await auth.adapter.putApiKey(record);
    await applySchema();
    expect((await listOrgApiKeys(auth, ORG)).rows.map((key) => [key.id, key.name])).toEqual([
      [record.id, 'CI deploys'],
      ['old2', null],
      ['old1', null],
    ]);
    expect((await verifyApiKey(auth.adapter, plaintext, clock)).record.name).toBe('CI deploys');
  });

  test('keys issued inside one millisecond are each on exactly one page', async () => {
    const org = crypto.randomUUID();
    await client.execute(sql`
      insert into x_api_keys (id, prefix, key_hash, org_id, created_at)
      select 'tie' || lpad(n::text, 3, '0'), 'ult_dev_tie' || n, 'digest', ${org}::uuid,
             '2026-02-01T00:00:00Z'::timestamptz + (n / 2) * interval '1 microsecond'
        from generate_series(1, 25) n`);
    const seen: string[] = [];
    let after: string | null = null;
    do {
      const page = await listOrgApiKeys(auth, org, { after, limit: 4 });
      expect(page.rows.length).toBeLessThanOrEqual(4);
      seen.push(...page.rows.map((key) => key.id));
      after = page.nextCursor;
    } while (after !== null);
    expect(seen).toEqual(
      Array.from({ length: 25 }, (_, at) => `tie${String(25 - at).padStart(3, '0')}`),
    );
  });

  test("an app's own key table moves in, and the tokens it issued still verify", async () => {
    await client.execute(
      raw(`create table my_keys (prefix text, key_hash text, org_id uuid, name text,
             scopes text[], last_used_at timestamptz, expires_at timestamptz,
             revoked_at timestamptz, created_at timestamptz)`),
    );
    const issued = issueApiKey({ env: 'live', scopes: ['a:read'], orgId: MOVED, clock });
    const { prefix, keyHash } = issued.record;
    await client.execute(sql`
      insert into my_keys (prefix, key_hash, org_id, name, scopes, created_at)
      values (${prefix}, ${keyHash}, ${MOVED}, ${'Warehouse sync'}, ${['a:read']}, now())`);
    await client.execute(
      raw(`insert into x_api_keys (id, prefix, key_hash, org_id, scopes, last_used_at, expires_at, revoked_at, created_at, name)
             select split_part(prefix, '_', 3), prefix, key_hash, org_id, scopes, last_used_at, expires_at, revoked_at, created_at, name from my_keys
             on conflict (id) do update set name = excluded.name`),
    );
    const { record } = await verifyApiKey(auth.adapter, issued.plaintext, clock);
    expect([record.orgId, record.name]).toEqual([MOVED, 'Warehouse sync']);
    expect((await listOrgApiKeys(auth, MOVED)).rows).toHaveLength(1);
  });
});

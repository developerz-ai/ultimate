// The auth statements whose table grows with the app — an account's provider links, asked at every
// door that proves an address; API keys by org and by owner; what deleting a person takes with it —
// planned on a real server. Each finds its rows in an index, never by reading the table: the plan is
// asserted, never a time.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import {
  type DbClient,
  type PostgresClient,
  postgresClient,
  raw,
  type SqlFragment,
} from '@ultimat3/db';
import { postgresAuthAdapter } from './builtin-adapter';
import { authSubjectTarget } from './subject-target';
import { AUTH_TABLES } from './tables';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
const NAME = probeDatabaseName('x_auth_indexes_probe');
const ORG = '00000000-0000-7000-8000-00000000d001';
const USER = '00000000-0000-7000-8000-000000000042';
const ROWS = 20_000;
const PAGE = 50;

const SEED = [
  `insert into x_users (id, email)
     select ('00000000-0000-7000-8000-' || lpad(n::text, 12, '0'))::uuid, 'u' || n || '@example.test'
       from generate_series(1, ${ROWS}) n`,
  `insert into x_accounts (id, user_id, provider, provider_account_id)
     select gen_random_uuid(), id, 'google', email from x_users`,
  `insert into x_api_keys (id, prefix, key_hash, org_id, created_at)
     select md5(n::text), 'ult_dev_' || md5(n::text), 'digest', '${ORG}',
            '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, ${ROWS}) n`,
  `insert into x_api_keys (id, prefix, key_hash, user_id)
     select 'own' || email, 'ult_dev_own' || email, 'digest', id from x_users`,
  `insert into x_passkey_evidence (id, user_id, credential_id, digest, nonce, authenticator_data,
                                   client_data_json, signature, public_key, algorithm)
     select gen_random_uuid()::text, id, 'c', email, 'n', 'a', 'j', 's', 'k', -7 from x_users`,
  'analyze x_users, x_accounts, x_api_keys, x_passkey_evidence',
];

/** Every scan node of an `explain (format json)` tree, a bitmap's own included: its index, and the rows it read. */
const scansOf = (node: unknown): readonly { readonly index: unknown; readonly read: number }[] => {
  if (typeof node !== 'object' || node === null) return [];
  const at = (key: string): unknown => Reflect.get(node, key);
  const children = at('Plans');
  const below = Array.isArray(children) ? children.flatMap(scansOf) : [];
  if (at('Relation Name') === undefined && at('Index Name') === undefined) return below;
  const read = Number(at('Actual Rows')) + Number(at('Rows Removed by Filter') ?? 0);
  return [{ index: at('Index Name') ?? at('Node Type'), read }, ...below];
};

describe.skipIf(url === '')('live · the auth reads that must not scan', () => {
  let admin: PostgresClient;
  let client: PostgresClient;
  let sent: SqlFragment[] = [];

  /** The adapter's own statements, kept as they are sent: what is planned is what runs. */
  const spy: DbClient = {
    query: (fragment) => {
      sent.push(fragment);
      return client.query(fragment);
    },
    one: (fragment) => client.one(fragment),
    execute: (fragment) => client.execute(fragment),
  };
  const adapter = postgresAuthAdapter(spy);

  const explained = async (options: string, text: string, values: readonly unknown[]) => {
    const rows = await client.query<Record<string, unknown>>({
      text: `explain (${options}format json) ${text}`,
      values: [...values],
    });
    const [plan] = Object.values(rows[0] ?? {})[0] as readonly { readonly Plan: unknown }[];
    return scansOf(plan?.Plan);
  };
  /** What the one statement `read` sends does on this table. */
  const planOf = async (read: () => Promise<unknown>) => {
    sent = [];
    await read();
    const [statement, ...others] = sent;
    if (statement === undefined) expect.unreachable('the read sent no statement');
    expect(others).toEqual([]);
    return explained('analyze, timing off, ', statement.text, statement.values);
  };
  /** The indexes a statement that deletes would use. Planned, never run. */
  const indexesOf = async (text: string, values: readonly unknown[]) =>
    (await explained('', text, values)).map(({ index }) => index);

  beforeAll(async () => {
    admin = postgresClient({ url, applicationName: 'auth-indexes-admin' });
    await admin.execute(raw(`create database ${NAME}`));
    const own = new URL(url);
    own.pathname = `/${NAME}`;
    client = postgresClient({ url: own.href, applicationName: 'auth-indexes' });
    for (const entry of AUTH_TABLES) {
      for (const statement of entry.split(';')) {
        if (statement.trim() !== '') await client.execute(raw(statement));
      }
    }
    for (const statement of SEED) await client.execute(raw(statement));
    // Past Bun's five seconds on a machine that is busy: the seed alone took 5.6 s on one.
  }, 60_000);

  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database if exists ${NAME} with (force)`));
    await admin.close();
  });

  test("an account's links are read by user_id", async () => {
    expect(await planOf(() => adapter.listAccounts(USER))).toEqual([
      { index: 'x_accounts_user_id_idx', read: 1 },
    ]);
  });

  test("an org's newest keys are a page of the index, with no sort of every key", async () => {
    const list = adapter.listApiKeysByOrg?.bind(adapter);
    if (list === undefined) expect.unreachable('the Postgres adapter lists an org by page');
    const page = { index: 'x_api_keys_org_id_created_at_idx', read: PAGE + 1 };
    expect(await planOf(() => list(ORG, { after: null, limit: PAGE }))).toEqual([page]);
    // Half way down the list, where a seek that only filtered would read every newer key first.
    const { nextCursor } = await list(ORG, { after: null, limit: ROWS / 2 });
    expect(nextCursor).not.toBeNull();
    expect(await planOf(() => list(ORG, { after: nextCursor, limit: PAGE }))).toEqual([page]);
  });

  test("an owner's keys are read by user and by org, both from an index", async () => {
    expect(await planOf(() => adapter.listApiKeys(USER))).toEqual([
      { index: 'Bitmap Heap Scan', read: 1 },
      { index: 'x_api_keys_user_id_idx', read: 1 },
      { index: 'x_api_keys_org_id_created_at_idx', read: 0 },
    ]);
  });

  test('erasing a person finds their keys, and the approvals that go with the account', async () => {
    const statements: (readonly [string, readonly unknown[]])[] = [];
    const target = authSubjectTarget({
      executor: {
        query: async (text, values) => {
          statements.push([text, values]);
          return [];
        },
      },
      user: () => USER,
    });
    await target.erase({ key: USER, row: {} }, 100);
    const [keys] = statements;
    if (keys === undefined) expect.unreachable('the erase deletes the keys first');
    expect(await indexesOf(...keys)).toContain('x_api_keys_user_id_idx');
    // `on delete cascade` runs this inside Postgres, which plans it like any other statement.
    const cascade = 'delete from only x_passkey_evidence where $1::uuid = user_id';
    expect(await indexesOf(cascade, [USER])).toContain('x_passkey_evidence_user_id_idx');
  });
});

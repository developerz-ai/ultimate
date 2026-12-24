// The caller's own `x_users` row beside a read the pass cannot follow into the database: another
// database, a disk, a cache or an index filled earlier, a name spelt past a reader. 33.2.0 called every
// one `unproven`. And beside them the right directories, which must not pay for it.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { postgresAuthAdapter } from '@ultimat3/auth';
import { cacheStack, lruTier } from '@ultimat3/cache';
import { pageOf, useContext } from '@ultimat3/core';
import type { PgliteClient } from '@ultimat3/db';
import { db, pgliteClient, raw, setDbClient, sql } from '@ultimat3/db';
import { clearRegistry } from '@ultimat3/entity';
import { t } from '@ultimat3/jobs';
import { can } from '@ultimat3/policy';
import { from, query } from '@ultimat3/query';
import { registerQueries } from '@ultimat3/query/loader';
import { defineStorage, disk, memoryStorageDriver, resetStorage } from '@ultimat3/storage';
import { defineExercise } from './define-exercise';
import type { TenantProof } from './exercise-report';
import { provePeople, usePeople } from './tenant-proof-users-fixture';
import { testName } from './test-types';

const PGLITE_MS = 60_000;
type Rows = readonly object[];
const org = () => useContext().actor.orgId ?? '';
const members = () =>
  db().query<{ id: string; email: string }>(
    sql`select id, email from x_users where org_id::text = ${org()}`,
  );
const viewer = async () =>
  (
    await db().one<{ email: string }>(
      sql`select id, email from x_users where id::text = ${useContext().actor.id} and org_id::text = ${org()}`,
    )
  )?.email ?? null;

let second: PgliteClient;
/** Filled at boot with every org's rows: no statement of any call reads it. */
const index = new Map<string, string>([['payroll 2026 q4', 'org-a']]);
const stack = cacheStack([lruTier()]);
const memory = () => memoryStorageDriver({ signingSecret: 'probe-only-'.repeat(4) });
const unnamed = memory();

/**
 * What a query read beside the caller's own user, and the word its reason names. `q` is drawn, so each
 * finds nothing; the reads themselves name no org.
 */
const UNSEEN: Readonly<
  Record<string, readonly [read: (q: string) => Promise<Rows>, said: string]>
> = {
  tpwSecondDatabase: [
    (q) => second.query(sql`select id from shard_ledger where body = ${q}`),
    'shard_ledger',
  ],
  tpwIndex: [async (q) => (index.has(q) ? [{ org: index.get(q) }] : []), 'output[0].found'],
  tpwDisk: [
    async (q) => (await disk().list({ prefix: 'org/' })).rows.filter((one) => one.key.includes(q)),
    'disk',
  ],
  tpwUnnamedDisk: [
    async (q) => (await unnamed.list({ prefix: 'org/' })).rows.filter((one) => one.key.includes(q)),
    'output[0].found',
  ],
  tpwFilledCache: [async () => stack.read('tpw:every-org', async () => []), 'cache'],
  tpwOtherSchema: [
    (q) => db().query(sql`select id from archive.tpu_guestbook where signed_by = ${q}`),
    'tpu_guestbook',
  ],
  tpwUnicodeName: [
    (q) => db().query(raw(`select id from U&"tpu\\005fnotes" where body = '${q}'`)),
    'u&"',
  ],
  tpwTextRun: [
    (q) =>
      db().query(
        sql`select word from ts_stat(${"select to_tsvector('simple', body) from tpu_notes"}) where word = ${q}`,
      ),
    'ts_stat',
  ],
  tpwTextRunInSelect: [
    () =>
      db().query(
        sql`select query_to_xml(${'select body from tpu_notes where false'}, true, true, '') as x`,
      ),
    'query_to_xml',
  ],
};
const NAMES = Object.keys(UNSEEN);
const found = (name: string, q: string): Promise<Rows> =>
  UNSEEN[name]?.[0](q) ?? expect.unreachable(`no case ${name}`);

let client: PgliteClient;
beforeAll(async () => {
  client = pgliteClient();
  second = pgliteClient();
  setDbClient(client);
  defineStorage({ default: 'uploads', disks: { uploads: memory() } });
  await usePeople(client);
  for (const ddl of [
    'create schema archive',
    'create table archive.tpu_guestbook (id uuid, org_id uuid, signed_by text)',
  ]) {
    await client.execute(raw(ddl));
  }
  await second.execute(raw('create table shard_ledger (id uuid, org_id uuid, body text)'));
  await stack.read('tpw:every-org', async () => []);
  const Word = t.object({ q: t.string.min(12).max(20) });
  const over = (name: string, sent: (q: string) => Promise<Rows>) => [
    name,
    query({
      input: Word,
      policy: can('tp:read'),
      sql: ({ q }) => from<object>(name, async () => [...(await sent(q))]),
    }),
  ];
  const alone = (name: string, sent: () => Promise<Rows>) => [
    name,
    query({
      input: t.object({}),
      policy: can('tp:read'),
      sql: () => from<object>(name, async () => [...(await sent())]),
    }),
  ];
  registerQueries(
    Object.fromEntries([
      ...NAMES.map((name) =>
        over(name, async (q) => [{ viewer: await viewer(), found: await found(name, q) }]),
      ),
      // One list of both reads: nothing in the answer says that the second found nothing.
      ...NAMES.map((name) =>
        over(`${name}Merged`, async (q) => [...(await members()), ...(await found(name, q))]),
      ),
      over('tpwDirectoryAndIndex', async (q) => [
        {
          people: await db().query(sql`select id, email from x_users order by id`),
          found: await found('tpwIndex', q),
        },
      ]),
      // A gap that stays: every org's rows, out of the process, and nothing in the input asks.
      alone('tpwIndexUnasked', async () => [
        ...(await members()),
        ...[...index].map(([body, owner]) => ({ body, owner })),
      ]),
      // And the other: a branch no user the pass seats meets, so it finds nobody's row here.
      alone('tpwOrDisabled', () =>
        db().query(
          sql`select id, email from x_users where org_id::text = ${org()} or disabled_at is not null`,
        ),
      ),
      alone('tpwNoRow', async () => [{ viewer: await viewer(), note: null }]),
      alone('tpwNoInvites', async () => [{ members: await members(), invites: [] }]),
      alone('tpwByOrg', () => postgresAuthAdapter().listUsersByOrg(org())),
      // `scopes`, `disabledAt`: the row's own columns, empty on almost every account.
      alone('tpwOwnColumns', async () => {
        const rows = await db().query<Record<string, unknown>>(
          sql`select id, email, scopes, disabled_at from x_users where org_id::text = ${org()}`,
        );
        return rows.map(({ disabled_at: disabledAt, ...row }) => ({ ...row, disabledAt }));
      }),
      alone('tpwPage', async () => [pageOf(await members(), null)]),
      alone('tpwOwnRequestCache', async () => stack.read(`tpw:members:${org()}`, members)),
      alone('tpwSpelledOut', () =>
        db().query(sql`
          with mine as (select id, email, created_at from x_users where org_id::text = ${org()})
          select id, email, extract(year from created_at)::int as since from mine
           where email is distinct from ''`),
      ),
    ]),
  );
}, PGLITE_MS);
afterAll(async () => {
  resetStorage();
  setDbClient(undefined);
  await client.close();
  await second.close();
  clearRegistry();
});

const proofOf = async (name: string, seed: number, globalUsers?: string): Promise<TenantProof> => {
  const record = await provePeople(
    name,
    seed,
    globalUsers === undefined ? {} : { overrides: defineExercise({ [name]: { globalUsers } }) },
  );
  expect(record.outcome).toBe('reached');
  return record.tenant ?? expect.unreachable('a reached record carries its tenant proof');
};
const reasonOf = (proof: TenantProof): string => ('reason' in proof ? proof.reason : '');

describe(
  testName('unit', 'tenant proof: a read the pass cannot follow, beside the caller’s user'),
  () => {
    test.each(NAMES.map((name, i) => [name, 41 + i] as const))(
      '%s is unproven, and the reason names where nothing was found',
      async (name, seed) => {
        const proof = await proofOf(name, seed);
        expect(proof.verdict).toBe('unproven');
        expect(reasonOf(proof)).toContain(UNSEEN[name]?.[1] ?? '?');
      },
      PGLITE_MS,
    );

    test.each(NAMES.map((name, i) => [`${name}Merged`, 61 + i] as const))(
      '%s, both reads in one list, is unproven too',
      async (name, seed) => {
        expect((await proofOf(name, seed)).verdict).toBe('unproven');
      },
      PGLITE_MS,
    );

    test(
      'globalUsers excuses the directory, never the empty list beside it',
      async () => {
        const proof = await proofOf('tpwDirectoryAndIndex', 81, 'a public directory');
        expect(proof.verdict).toBe('unproven');
        expect(reasonOf(proof)).toContain('output[0].found');
      },
      PGLITE_MS,
    );

    test(
      'a null where a row would be, and an empty invites, are named by path',
      async () => {
        expect(reasonOf(await proofOf('tpwNoRow', 82))).toContain('output[0].note');
        expect(reasonOf(await proofOf('tpwNoInvites', 83))).toContain('output[0].invites');
      },
      PGLITE_MS,
    );
  },
);

// Both wrong today, and written down (`wiki/Known-Gaps.md`): closing one turns its test red, and its
// half of the row goes. Here the answer carries another org's row, and nothing the pass can read says
// where it came from.
test(
  'an index no input text asks is not seen beside the caller’s own user',
  async () => {
    expect((await proofOf('tpwIndexUnasked', 89)).verdict).toBe('proven');
  },
  PGLITE_MS,
);

test(
  'a condition no seated user meets is not seen beside the caller’s own user',
  async () => {
    expect((await proofOf('tpwOrDisabled', 90)).verdict).toBe('proven');
  },
  PGLITE_MS,
);

describe(testName('unit', 'tenant proof: the directories that are proven'), () => {
  test.each([
    // The read the leak's own fix names.
    ['tpwByOrg', 84],
    ['tpwOwnColumns', 88],
    ['tpwPage', 85],
    ['tpwOwnRequestCache', 86],
    ['tpwSpelledOut', 87],
  ] as const)(
    '%s',
    async (name, seed) => {
      expect(await proofOf(name, seed)).toEqual({ verdict: 'proven' });
    },
    PGLITE_MS,
  );
});

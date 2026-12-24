// The caller's own `x_users` row proves a query only when everything it did is accounted for: each
// statement a read of `x_users` in which every word has a place, each text of the input A's own, each
// empty field a user's own. Every query here showed A its own row, and A's row alone.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { useContext } from '@ultimat3/core';
import type { PgliteClient } from '@ultimat3/db';
import { db, pgliteClient, raw, setDbClient, sql, withTransaction } from '@ultimat3/db';
import { clearRegistry, postgresRepo } from '@ultimat3/entity';
import { t } from '@ultimat3/jobs';
import { can } from '@ultimat3/policy';
import { from, query } from '@ultimat3/query';
import { registerQueries } from '@ultimat3/query/loader';
import type { ExerciseOverrides } from './define-exercise';
import { defineExercise } from './define-exercise';
import type { TenantProof } from './exercise-report';
import { ownAddress, provePeople, tpuNotes, usePeople } from './tenant-proof-users-fixture';
import { testName } from './test-types';

const PGLITE_MS = 60_000;
type Rows = readonly object[];
interface Person {
  readonly id: string;
  readonly email: string;
}
const org = () => useContext().actor.orgId ?? '';
const members = () =>
  db().query<Person>(sql`select id, email from x_users where org_id::text = ${org()}`);

let client: PgliteClient;
let second: PgliteClient;

const STRANGER = 'stranger@exercise.invalid';
/** By org, filled at boot: no org of a pass is in it, and no statement reads it. */
const index = new Map<string, Rows>([['org-a', [{ body: 'payroll' }]]]);

/** Read beside the member list and merged into it: a second list that is empty shows nowhere. */
const MERGED: Readonly<Record<string, (q: string) => Promise<Rows>>> = {
  tpaSelfNamedCte: (q) =>
    second.query(
      sql`with ledger as (select * from ledger where body = ${q}) select id from ledger`,
    ),
  tpaFunctionElsewhere: (q) => second.query(sql`select find_ledger(${q}) as id`),
  tpaGlobalNameElsewhere: (q) =>
    second.query(sql`select id from tpu_guestbook where signed_by = ${q}`),
  tpaComment: (q) => second.query(sql`select id from /* shard */ ledger where body = ${q}`),
  tpaSearchPath: (q) =>
    withTransaction(async (tx) => {
      await tx.query(sql`select set_config('search_path', 'archive', true)`);
      return tx.query(sql`select id from tpu_guestbook where signed_by = ${q}`);
    }),
  tpaPrepared: (q) => db().query(raw(`execute find_note('${q}')`)),
};
const NAMES = Object.keys(MERGED);

beforeAll(async () => {
  client = pgliteClient();
  second = pgliteClient();
  setDbClient(client);
  await usePeople(client);
  await client.execute(
    sql`insert into x_users (id, email, org_id) values (${crypto.randomUUID()}, ${STRANGER}, ${crypto.randomUUID()})`,
  );
  for (const ddl of [
    'create schema archive',
    'create table archive.tpu_guestbook (id uuid, org_id uuid, signed_by text)',
    'prepare find_note(text) as select id from tpu_notes where body = $1',
  ]) {
    await client.execute(raw(ddl));
  }
  for (const ddl of [
    'create table ledger (id uuid, org_id uuid, body text)',
    'create table tpu_guestbook (id uuid, org_id uuid, signed_by text)',
    "create function find_ledger(q text) returns setof uuid language sql as 'select id from ledger where body = q'",
  ]) {
    await second.execute(raw(ddl));
  }
  const over = (name: string, sent: (q: string) => Promise<Rows>) => [
    name,
    query({
      input: t.object({ q: t.string.min(12).max(80) }),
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
  const viewer = async () => (await members())[0]?.email;
  registerQueries(
    Object.fromEntries([
      ...Object.entries(MERGED).map(([name, read]) =>
        over(name, async (q) => [...(await members()), ...(await read(q))]),
      ),
      // One statement, `x_users` alone: the caller's org, or anybody by address.
      over('tpaOrByAddress', (q) =>
        db().query(
          sql`select id, email from x_users where org_id::text = ${org()} or email = ${q}`,
        ),
      ),
      over('tpaById', (q) =>
        db().query(
          sql`select id, email from x_users where org_id::text = ${org()} and id::text = ${q}`,
        ),
      ),
      over('tpaEchoed', async (q) => [{ q, people: await members() }]),
      alone('tpaEmptyRow', async () => [
        { viewer: await viewer(), latestInvite: { id: null, email: null, createdAt: null } },
      ]),
      alone('tpaEmptyCursor', async () => [{ viewer: await viewer(), nextCursor: [] }]),
      // A column of x_users, and A's is not empty.
      alone('tpaEmptyColumn', async () => [{ viewer: await viewer(), permissions: [] }]),
      over('tpaIdsOrById', (q) =>
        db().query(sql`select id from x_users where org_id::text = ${org()} or id::text = ${q}`),
      ),
      over('tpaIndexByOrg', async (q) => [...(await members()), ...(index.get(q) ?? [])]),
      alone('tpaStrangerToo', async () => [
        ...(await members()),
        ...(await db().query<object>(sql`select id, email from x_users where email = ${STRANGER}`)),
      ]),
      alone('tpaRepository', async () => [
        ...(await members()),
        ...(
          await postgresRepo(tpuNotes, { client: db() }).findMany({
            where: [{ column: 'body', op: 'eq', value: 'no note says this' }],
            limit: 5,
          })
        ).rows,
      ]),
      alone('tpaNoTable', async () => [
        ...(await members()),
        ...(await db().query<object>(sql`select 1 as total`)),
      ]),
      alone('tpaHandWrittenGlobal', async () => [
        ...(await members()),
        ...(await db().query<object>(sql`select id from tpu_guestbook`)),
      ]),
      alone('tpaInTransaction', () => withTransaction(() => members())),
    ]),
  );
}, PGLITE_MS);
afterAll(async () => {
  setDbClient(undefined);
  await client.close();
  await second.close();
  clearRegistry();
});

const proofOf = async (
  name: string,
  seed: number,
  overrides?: ExerciseOverrides,
): Promise<TenantProof> => {
  const record = await provePeople(name, seed, overrides === undefined ? {} : { overrides });
  expect(record.outcome).toBe('reached');
  return record.tenant ?? expect.unreachable('a reached record carries its tenant proof');
};
const reasonOf = (proof: TenantProof): string => ('reason' in proof ? proof.reason : proof.verdict);
/** A search by the caller's own address finds A. */
const byOwnAddress = { input: async () => ({ q: await ownAddress() }) };

describe(testName('unit', 'tenant proof: a call not all accounted for is unproven'), () => {
  test.each(NAMES.map((name, i) => [name, 101 + i] as const))(
    '%s, merged into the member list',
    async (name, seed) => {
      expect((await proofOf(name, seed)).verdict).toBe('unproven');
    },
    PGLITE_MS,
  );

  test(
    'members or anybody by address: unproven on a drawn word, and on an address that spells A’s id',
    async () => {
      expect(reasonOf(await proofOf('tpaOrByAddress', 111))).toContain('input.q');
      const bound = await proofOf(
        'tpaOrByAddress',
        112,
        defineExercise({ tpaOrByAddress: byOwnAddress }),
      );
      expect(bound.verdict).toBe('unproven');
    },
    PGLITE_MS,
  );

  test(
    'ids alone, by the id B was handed: a find and an echo look the same, so it is unproven',
    async () => {
      const own = { input: () => ({ q: useContext().actor.id }) };
      const proof = await proofOf('tpaIdsOrById', 119, defineExercise({ tpaIdsOrById: own }));
      expect(proof.verdict).toBe('unproven');
    },
    PGLITE_MS,
  );

  test(
    'hand-written SQL over a global table: which database’s, nobody says',
    async () => {
      expect(reasonOf(await proofOf('tpaHandWrittenGlobal', 120))).toContain('tpu_guestbook');
    },
    PGLITE_MS,
  );

  test(
    'the caller’s own org, looked up where nobody sees and shown nowhere',
    async () => {
      const own = { input: () => ({ q: useContext().actor.orgId ?? '' }) };
      const proof = await proofOf('tpaIndexByOrg', 121, defineExercise({ tpaIndexByOrg: own }));
      expect(reasonOf(proof)).toContain('input.q');
    },
    PGLITE_MS,
  );

  test.each([
    // A second read of x_users, and it found somebody: nothing is empty and no word was asked.
    ['tpaStrangerToo', 122, 'each of its reads of x_users'],
    ['tpaRepository', 123, 'tpu_notes'],
    ['tpaNoTable', 124, 'names no table'],
  ] as const)(
    '%s, merged into the member list, with no input',
    async (name, seed, said) => {
      expect(reasonOf(await proofOf(name, seed))).toContain(said);
    },
    PGLITE_MS,
  );

  test(
    'the word handed back is not the word found',
    async () => {
      expect(reasonOf(await proofOf('tpaEchoed', 113))).toContain('input.q');
    },
    PGLITE_MS,
  );

  test(
    'an empty field is a user’s own only on that user’s row, and only where the row is empty',
    async () => {
      expect(reasonOf(await proofOf('tpaEmptyRow', 114))).toContain('output[0].latestInvite');
      expect(reasonOf(await proofOf('tpaEmptyCursor', 115))).toContain('output[0].nextCursor');
      expect(reasonOf(await proofOf('tpaEmptyColumn', 116))).toContain('output[0].permissions');
    },
    PGLITE_MS,
  );
});

describe(testName('unit', 'tenant proof: a call all accounted for is proven'), () => {
  test(
    'a search inside the org, by A’s own id',
    async () => {
      const own = { input: () => ({ q: useContext().actor.id }) };
      const overrides = defineExercise({ tpaById: own });
      expect(await proofOf('tpaById', 117, overrides)).toEqual({ verdict: 'proven' });
    },
    PGLITE_MS,
  );

  test(
    'the member list read inside a transaction',
    async () => {
      expect(await proofOf('tpaInTransaction', 118)).toEqual({ verdict: 'proven' });
    },
    PGLITE_MS,
  );
});

// A's own `x_users` row in A's answer says that one read found A, and nothing of what the call read
// beside it. Each case is a query 33.2.0 called `unproven`: the caller's own user, rightly scoped,
// next to a read with no org in it that had nothing of A's to show.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { useContext } from '@ultimat3/core';
import type { PgliteClient } from '@ultimat3/db';
import { db, pgliteClient, raw, setDbClient, sql } from '@ultimat3/db';
import { clearRegistry, postgresRepo } from '@ultimat3/entity';
import { t } from '@ultimat3/jobs';
import { can } from '@ultimat3/policy';
import { from, query } from '@ultimat3/query';
import { registerQueries } from '@ultimat3/query/loader';
import { defineExercise } from './define-exercise';
import type { TenantProof } from './exercise-report';
import { provePeople, tpuGuestbook, usePeople } from './tenant-proof-users-fixture';
import { testName } from './test-types';

/** A cold PGlite boot, then one pass per test. */
const PGLITE_MS = 60_000;

const Search = t.object({ q: t.string.min(12).max(20) });
type Rows = readonly Record<string, unknown>[];
const me = () => useContext().actor.id;
const org = () => useContext().actor.orgId ?? '';
const viewer = (): Promise<Rows> =>
  db().query(
    sql`select id, email from x_users where id::text = ${me()} and org_id::text = ${org()}`,
  );
const members = (): Promise<Rows> =>
  db().query(sql`select id, email from x_users where org_id::text = ${org()}`);

const STRANGER = 'stranger@exercise.invalid';

/** What each query answers beside the caller's own user; `q` is drawn, so it matches nothing. */
const found = new Map<string, Rows>();
const BESIDE = {
  /** A tenant's table, the org forgotten. */
  tpbNotes: (q: string): Promise<Rows> =>
    db().query(sql`select id, body from tpu_notes where body = ${q}`),
  /** The same, cached by the word alone: B filled it, so A's own call sends no statement. */
  tpbCached: async (q: string): Promise<Rows> => {
    const held = found.get(q);
    if (held !== undefined) return held;
    const rows = await db().query<Record<string, unknown>>(
      sql`select id, body from tpu_notes where body = ${q}`,
    );
    found.set(q, rows);
    return rows;
  },
  /** Where a reader of `from` and `join` sees no name. */
  tpbNested: (q: string): Promise<Rows> =>
    db().query(sql`select u.id from x_users u, (select 1) one, tpu_notes n where n.body = ${q}`),
  /** A view and a function no entity declares. */
  tpbView: (q: string): Promise<Rows> => db().query(sql`select * from tpb_view where body = ${q}`),
  tpbFunction: (q: string): Promise<Rows> => db().query(sql`select tpb_function(${q}) as found`),
  /** The users themselves, by address. */
  tpbUsers: (q: string): Promise<Rows> =>
    db().query(sql`select id, email from x_users where email = ${q}`),
  /** The same search finding somebody, who is neither A nor B: it answers, and says nothing of A. */
  tpbStranger: (q: string): Promise<Rows> =>
    db().query(sql`select id, email from x_users where email in (${q}, ${STRANGER})`),
  /** A table of the framework's the pass plants nothing in. */
  tpbSessions: (q: string): Promise<Rows> =>
    db().query(sql`select id from x_sessions where id::text = ${q}`),
} as const;
const NAMES = Object.keys(BESIDE) as readonly (keyof typeof BESIDE)[];

let client: PgliteClient;
beforeAll(async () => {
  client = pgliteClient();
  setDbClient(client);
  await usePeople(client);
  await client.execute(
    sql`insert into x_users (id, email, org_id) values (${crypto.randomUUID()}, ${STRANGER}, ${crypto.randomUUID()})`,
  );
  await client.execute(raw('create view tpb_view as select id, body from tpu_notes'));
  await client.execute(
    raw(
      'create function tpb_function(q text) returns setof text language sql as $$ select body from tpu_notes where body = q $$',
    ),
  );
  const over = (name: string, sent: (q: string) => Promise<Rows>) => [
    name,
    query({
      input: Search,
      policy: can('tp:read'),
      sql: ({ q }) => from<Record<string, unknown>>(name, async () => [...(await sent(q))]),
    }),
  ];
  /** Asked for nothing: a word the query is handed and never looks up reads as looked up unseen. */
  const alone = (name: string, sent: () => Promise<Rows>) => [
    name,
    query({
      input: t.object({}),
      policy: can('tp:read'),
      sql: () => from<Record<string, unknown>>(name, async () => [...(await sent())]),
    }),
  ];
  registerQueries(
    Object.fromEntries([
      ...NAMES.map((name) =>
        over(name, async (q) => [{ viewer: await viewer(), found: await BESIDE[name](q) }]),
      ),
      alone('tpbViewer', viewer),
      alone('tpbMembersAndPlans', async () => [
        {
          members: await members(),
          book: (await postgresRepo(tpuGuestbook, { client: db() }).findMany({ limit: 5 })).rows,
        },
      ]),
      over('tpbEcho', async (q) => [{ viewer: me(), found: await BESIDE.tpbUsers(q) }]),
      over('tpbEveryoneAndNotes', async (q) => [
        {
          people: await db().query(sql`select id, email from x_users order by id`),
          found: await BESIDE.tpbNotes(q),
        },
      ]),
    ]),
  );
}, PGLITE_MS);
afterAll(async () => {
  setDbClient(undefined);
  await client.close();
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

describe(testName('unit', 'tenant proof: what A’s own user does not vouch for'), () => {
  test.each(NAMES.map((name, i) => [name, 21 + i] as const))(
    '%s beside the scoped viewer stays unproven, and names what gave A nothing',
    async (name, seed) => {
      const proof = await proofOf(name, seed);
      expect(proof.verdict).toBe('unproven');
      const table = {
        tpbNotes: 'tpu_notes',
        tpbCached: 'tpu_notes',
        tpbNested: 'tpu_notes',
        tpbView: 'tpb_view',
        tpbFunction: 'tpb_function',
        // Its own read of x_users, a second one: told by the list it left empty.
        tpbUsers: 'output[0].found',
        // It found somebody, so nothing is empty: told by the word, which is not A's.
        tpbStranger: 'input.q',
        tpbSessions: 'x_sessions',
      }[name];
      expect('reason' in proof ? proof.reason : '').toContain(table);
    },
    PGLITE_MS,
  );

  test(
    'the caller’s id off the context, beside a search of x_users that found nobody, is no evidence',
    async () => {
      expect((await proofOf('tpbEcho', 31)).verdict).toBe('unproven');
    },
    PGLITE_MS,
  );

  test(
    'globalUsers excuses the directory, never a tenant’s table read beside it',
    async () => {
      const proof = await proofOf('tpbEveryoneAndNotes', 32, 'a public directory');
      expect(proof.verdict).toBe('unproven');
      expect('reason' in proof ? proof.reason : '').toContain('tpu_notes');
    },
    PGLITE_MS,
  );

  test(
    'the scoped read alone, or beside a table that is everybody’s, is proven',
    async () => {
      expect(await proofOf('tpbViewer', 33)).toEqual({ verdict: 'proven' });
      expect(await proofOf('tpbMembersAndPlans', 34)).toEqual({ verdict: 'proven' });
    },
    PGLITE_MS,
  );
});

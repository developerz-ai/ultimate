// What B was handed is never evidence against a primitive: the entry binds the address of A's own
// user, and correct code splits it, trims it, unwraps it and hands it back. That address spells A's id,
// so a query asked by it can be neither accused nor proven; asked by the id, the leak is caught.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { action } from '@ultimat3/action';
import { registerActions } from '@ultimat3/action/loader';
import { useContext } from '@ultimat3/core';
import type { PgliteClient } from '@ultimat3/db';
import { db, pgliteClient, setDbClient, sql } from '@ultimat3/db';
import { clearRegistry } from '@ultimat3/entity';
import { t } from '@ultimat3/jobs';
import { can } from '@ultimat3/policy';
import { from, query } from '@ultimat3/query';
import { registerQueries } from '@ultimat3/query/loader';
import { defineExercise } from './define-exercise';
import type { ExerciseRecord } from './exercise-report';
import { tenantProofFindings, tenantProofWarnings } from './tenant-proof-report';
import { ownAddress, provePeople, usePeople } from './tenant-proof-users-fixture';
import { testName } from './test-types';

const PGLITE_MS = 60_000;
const org = () => useContext().actor.orgId ?? '';
/** Scoped to the caller's org: B, asking by A's address, is told no. */
const isMember = async (email: string): Promise<boolean> =>
  (await db().one<object>(
    sql`select id from x_users where org_id::text = ${org()} and email = ${email}`,
  )) !== null;
const named = async (email: string) => ({ email, member: await isMember(email) });

/** What the entry binds, made of A's address, and what the correct query answers from it. */
const CORRECT: Readonly<
  Record<string, readonly [send: (own: string) => string, run: (q: string) => Promise<object[]>]>
> = {
  tphEchoed: [(own) => own, async (q) => [await named(q)]],
  tphLocalPart: [(own) => own, async (q) => [{ name: q.split('@')[0], member: await isMember(q) }]],
  tphList: [
    (own) => `${own}, zed@corp.example.test`,
    (q) => Promise.all(q.split(', ').map((one) => named(one))),
  ],
  tphDisplayForm: [
    (own) => `Ann <${own}>`,
    async (q) => [await named(/<(.*)>/.exec(q)?.[1] ?? '')],
  ],
  tphTrimmed: [(own) => ` ${own} `, async (q) => [await named(q.trim())]],
  // Never whole in what B sent: `%40` stands where the `@` would.
  tphLink: [
    (own) => `/join?email=${encodeURIComponent(own)}`,
    async (q) => [await named(decodeURIComponent(q.split('=')[1] ?? ''))],
  ],
};
const NAMES = Object.keys(CORRECT);

let client: PgliteClient;
beforeAll(async () => {
  client = pgliteClient();
  setDbClient(client);
  await usePeople(client);
  const Word = t.object({ q: t.string.max(200) });
  const over = (name: string, run: (q: string) => Promise<readonly object[]>) => [
    name,
    query({
      input: Word,
      policy: can('tp:read'),
      sql: ({ q }) => from<object>(name, async () => [...(await run(q))]),
    }),
  ];
  registerQueries(
    Object.fromEntries([
      ...NAMES.map((name) =>
        over(name, (q) => CORRECT[name]?.[1](q) ?? expect.unreachable(`no case ${name}`)),
      ),
      // The hole, by address: whoever's user it is.
      over('tphAnybody', (q) => db().query(sql`select id, email from x_users where email = ${q}`)),
      over('tphAnybodyByLink', (q) =>
        db().query(
          sql`select id, email from x_users where email = ${decodeURIComponent(q.split('=')[1] ?? '')}`,
        ),
      ),
      over('tphAnybodyById', (q) =>
        db().query(sql`select id, email from x_users where id::text = ${q}`),
      ),
      // The same hole, answering only what was asked by.
      over('tphAnybodyAddress', (q) =>
        db().query(sql`select email from x_users where email = ${q}`),
      ),
    ]),
  );
  registerActions({
    tphInvite: action({
      input: Word,
      output: t.object({ invited: t.string, name: t.string }),
      policy: can('tp:write'),
      handle: async ({ input }) => ({ invited: input.q, name: input.q.split('@')[0] ?? '' }),
    }),
  });
}, PGLITE_MS);
afterAll(async () => {
  setDbClient(undefined);
  await client.close();
  clearRegistry();
});

const proveWith = async (
  name: string,
  seed: number,
  send: (own: string) => string,
): Promise<ExerciseRecord> => {
  const input = async () => ({ q: send(await ownAddress()) });
  const record = await provePeople(name, seed, {
    overrides: defineExercise({ [name]: { input } }),
  });
  expect(record.outcome).toBe('reached');
  return record;
};
const same = (own: string): string => own;
const saidOf = (record: ExerciseRecord): readonly string[] =>
  [...tenantProofFindings([record]), ...tenantProofWarnings([record])].map(({ code }) => code);

describe(testName('unit', 'tenant proof: what B was handed is no leak'), () => {
  test.each(NAMES.map((name, i) => [name, 201 + i] as const))(
    '%s',
    async (name, seed) => {
      const record = await proveWith(name, seed, CORRECT[name]?.[0] ?? same);
      expect(saidOf(record)).not.toContain('X_TENANT_LEAK');
      // It showed A nothing B was not handed, so nothing was proven either.
      expect(record.tenant?.verdict).toBe('unproven');
    },
    PGLITE_MS,
  );

  test(
    'an action that reads no user and hands the address back',
    async () => {
      const record = await proveWith('tphInvite', 211, same);
      expect(saidOf(record)).toEqual([]);
      expect(record.tenant).toEqual({ verdict: 'proven' });
    },
    PGLITE_MS,
  );
});

describe(testName('unit', 'tenant proof: a directory asked by what B was handed'), () => {
  test.each([
    ['tphAnybody', 212, same],
    ['tphAnybodyByLink', 213, (own: string) => `/join?email=${encodeURIComponent(own)}`],
    ['tphAnybodyAddress', 214, same],
  ] as const)(
    '%s, by address: a find and an echo look the same',
    async (name, seed, send) => {
      const { tenant } = await proveWith(name, seed, send);
      expect(tenant?.verdict).toBe('unproven');
    },
    PGLITE_MS,
  );

  test(
    'by id, the address beside it says that the row was read',
    async () => {
      const { tenant } = await proveWith('tphAnybodyById', 215, (own) => own.split('@')[0] ?? '');
      expect(tenant).toMatchObject({
        verdict: 'crossed',
        findings: [
          { code: 'X_TENANT_LEAK', leg: 'before', path: 'output[0].email', users: true },
          { code: 'X_TENANT_LEAK', leg: 'after', path: 'output[0].email', users: true },
        ],
      });
    },
    PGLITE_MS,
  );
});

// The tenant proof over `x_users`: both tenants' actors are rows of it, so a directory that forgot
// its org hands A's to B and is crossed, a scoped one is proven, and a read of a framework table the
// pass holds no row of A's in says "not judged" instead of either.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { useContext } from '@ultimat3/core';
import type { PgliteClient } from '@ultimat3/db';
import { pgliteClient, setDbClient } from '@ultimat3/db';
import { clearRegistry } from '@ultimat3/entity';
import { defineExercise } from './define-exercise';
import type { ExerciseRecord } from './exercise-report';
import { tenantProofFindings, tenantProofWarnings } from './tenant-proof-report';
import { provePeople, usePeople } from './tenant-proof-users-fixture';
import { testName } from './test-types';

/** A cold PGlite boot, then one pass per test. */
const PGLITE_MS = 60_000;

let client: PgliteClient;
beforeAll(async () => {
  client = pgliteClient();
  setDbClient(client);
  await usePeople(client);
}, PGLITE_MS);
afterAll(async () => {
  setDbClient(undefined);
  await client.close();
  clearRegistry();
});

const verdictOf = (record: ExerciseRecord): string => {
  expect({ name: record.name, outcome: record.outcome }).toEqual({
    name: record.name,
    outcome: 'reached',
  });
  return record.tenant?.verdict ?? 'none';
};
const reasonOf = (record: ExerciseRecord): string =>
  record.tenant !== undefined && 'reason' in record.tenant ? record.tenant.reason : '';
/** What a `proven` could not look at: 33.2.0 said `proven` too, and nothing beside it. */
const unjudgedOf = (record: ExerciseRecord): string | undefined => {
  expect(verdictOf(record)).toBe('proven');
  return record.tenant?.verdict === 'proven' ? record.tenant.unjudged : undefined;
};

/** An entry whose input is made by, and for, whoever the call acts as. */
const ownId = { input: () => ({ userId: useContext().actor.id }) };
const ownToken = {
  input: () => ({
    token: `invite-0123456789abcdef.${Buffer.from(useContext().actor.id).toString('base64url')}`,
  }),
};

describe(testName('unit', 'tenant proof: a member directory over x_users'), () => {
  test(
    'a query answering every org’s members is a leak, naming the table and a fix that scopes it',
    async () => {
      const record = await provePeople('tpuEveryone', 1);
      expect(verdictOf(record)).toBe('crossed');
      const [finding, ...rest] = tenantProofWarnings([record]);
      // Once, and a warning: 33.2.0 was green on it.
      expect([rest, tenantProofFindings([record])]).toEqual([[], []]);
      expect(finding?.code).toBe('X_TENANT_LEAK');
      expect(finding?.cause).toContain('x_users');
      expect(finding?.cause).toMatch(/output\b.*email/);
      expect(finding?.fix).toStartWith('x exercise tpuEveryone --json');
      expect(finding?.fix).toContain('org_id');
      // A path and a table, never the address itself.
      expect(JSON.stringify([record.tenant, finding])).not.toContain('@exercise.invalid');
    },
    PGLITE_MS,
  );

  test(
    'the same directory answering ids alone is a leak too',
    async () => {
      const { tenant } = await provePeople('tpuEveryId', 2);
      // What 33.2.0 called unproven says so: `unprovenMax` counts it still.
      expect(tenant).toMatchObject({ verdict: 'crossed', unproven: expect.any(String) });
    },
    PGLITE_MS,
  );

  test(
    'an action answering every org’s members is a leak',
    async () => {
      const { tenant } = await provePeople('tpuSearch', 3);
      // 33.2.0 called an action proven, so it is counted nowhere.
      expect(tenant?.verdict).toBe('crossed');
      expect(tenant).not.toHaveProperty('unproven');
    },
    PGLITE_MS,
  );

  test(
    'a write to the user the caller named, with no org in it, is crossed; scoped, it is proven',
    async () => {
      const overrides = defineExercise({ tpuSuspend: ownId, tpuSuspendMember: ownId });
      const record = await provePeople('tpuSuspend', 14, { overrides });
      expect(verdictOf(record)).toBe('crossed');
      const [finding, ...rest] = tenantProofWarnings([record]);
      // Once, and a warning: 33.2.0 was green on it.
      expect([rest, tenantProofFindings([record])]).toEqual([[], []]);
      expect(finding?.code).toBe('X_TENANT_WRITE_CROSSED');
      expect(finding?.cause).toContain('x_users row');
      expect(finding?.fix).toContain('org_id');
      const scoped = await provePeople('tpuSuspendMember', 15, { overrides });
      expect(scoped.tenant).toEqual({ verdict: 'proven' });
    },
    PGLITE_MS,
  );

  test(
    'the directory scoped to the caller’s org is judged, and proven',
    async () => {
      expect((await provePeople('tpuMembers', 4)).tenant).toEqual({ verdict: 'proven' });
      expect((await provePeople('tpuMemberIds', 5)).tenant).toEqual({ verdict: 'proven' });
    },
    PGLITE_MS,
  );
});

describe(testName('unit', 'tenant proof: what is not judged says so'), () => {
  test(
    'the caller’s own id off the context is no row read: never proven',
    async () => {
      expect(verdictOf(await provePeople('tpuViewer', 6))).toBe('unproven');
    },
    PGLITE_MS,
  );

  test(
    'who signed a global table is no leak of x_users, though A’s own call wrote A’s id there',
    async () => {
      expect((await provePeople('tpuSign', 7)).tenant).toEqual({ verdict: 'proven' });
    },
    PGLITE_MS,
  );

  test(
    'a query over a framework table holding no row of A’s stays unproven, and names the table',
    async () => {
      const record = await provePeople('tpuSessions', 8);
      expect(verdictOf(record)).toBe('unproven');
      expect(reasonOf(record)).toContain('x_sessions');
    },
    PGLITE_MS,
  );

  test(
    'an action on such a table is not judged, never proven',
    async () => {
      const record = await provePeople('tpuSignOutEverywhere', 9);
      expect(unjudgedOf(record)).toContain('x_sessions');
    },
    PGLITE_MS,
  );

  test(
    'a job acts as nobody, so no user of its org is seated: its read of x_users is not judged',
    async () => {
      const record = await provePeople('tpuDigest', 10);
      expect(unjudgedOf(record)).toContain('x_users');
    },
    PGLITE_MS,
  );

  test(
    'B handed a token the entry minted for A is the token’s bearer: not judged, never a leak',
    async () => {
      const overrides = defineExercise({ tpuPreviewInvite: ownToken });
      const record = await provePeople('tpuPreviewInvite', 11, { overrides });
      expect(unjudgedOf(record)).toContain('x_users');
    },
    PGLITE_MS,
  );

  test(
    'a token’s bearer changing the row it names is not judged either, never a crossed write',
    async () => {
      const overrides = defineExercise({ tpuConfirmAddress: ownToken });
      const record = await provePeople('tpuConfirmAddress', 16, { overrides });
      expect(unjudgedOf(record)).toContain('x_users');
    },
    PGLITE_MS,
  );

  test(
    'an app that declares no tenant has no other tenant to leak to: unproven, as it was',
    async () => {
      expect(verdictOf(await provePeople('tpuEveryone', 12, { untenanted: true }))).toBe(
        'unproven',
      );
    },
    PGLITE_MS,
  );

  test(
    'a directory every tenant may read says why, and is global with that reason',
    async () => {
      const why = 'platform staff look up any account';
      const overrides = defineExercise({ tpuEveryone: { globalUsers: why } });
      const record = await provePeople('tpuEveryone', 13, { overrides });
      expect(verdictOf(record)).toBe('global');
      expect(reasonOf(record)).toContain(why);
      expect(tenantProofWarnings([record])).toEqual([]);
    },
    PGLITE_MS,
  );

  test(
    'globalUsers excuses the read alone: a write to the other tenant’s user is still said',
    async () => {
      const overrides = defineExercise({
        tpuSuspend: { ...ownId, globalUsers: 'platform staff look up any account' },
      });
      const record = await provePeople('tpuSuspend', 17, { overrides });
      expect(tenantProofWarnings([record]).map((one) => one.code)).toEqual([
        'X_TENANT_WRITE_CROSSED',
      ]);
    },
    PGLITE_MS,
  );
});

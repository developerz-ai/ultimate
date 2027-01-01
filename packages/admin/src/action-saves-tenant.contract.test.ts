// What made `savesAsItGoes` necessary, on a real Postgres with row security on (embedded PGlite): a
// staff action over an org's rows. Inside the admin's own transaction Postgres knows no tenant, so
// the org's update matches no row and reads as done; with the action saving as it goes the org's
// transaction is the outermost one, and its rows, its entry and the call's own two are all there.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { ctxOf, logger, runWithContext, userActor, withChildContext } from '@ultimat3/core';
import {
  db,
  enableRowSecuritySql,
  pgliteClient,
  raw,
  rowSecureClient,
  serveAsAppRole,
  setDbClient,
  setTransactionSettings,
  sql,
  withTransaction,
} from '@ultimat3/db';
import { rowSecuritySettings } from '@ultimat3/entity';
import { invokeAdminAction } from './action-gate';
import { postgresAuditLog } from './audit-pg';
import { SQL_ADMIN_AUDIT_TABLE } from './audit-schema';
import { staticAuthz } from './authz';
import type { AdminAction } from './registry';

// A WASM compile plus an initdb, against bun's 5s default — a hang detector, not a budget.
const PGLITE_BOOT_MS = 60_000;
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

const client = pgliteClient();
const log = postgresAuditLog();

beforeAll(async () => {
  for (const statement of SQL_ADMIN_AUDIT_TABLE.split(';')) {
    if (statement.trim().length > 0) await client.execute(raw(statement));
  }
  await client.execute(
    raw('create table saves_orgs (org_id uuid primary key, suspended boolean not null)'),
  );
  for (const statement of enableRowSecuritySql('saves_orgs', 'org_id', 'uuid')) {
    await client.execute(raw(statement));
  }
  await client.execute(raw(`insert into saves_orgs values ('${A}', false), ('${B}', false)`));
  await serveAsAppRole(client);
  setDbClient(rowSecureClient(client));
  setTransactionSettings(rowSecuritySettings);
}, PGLITE_BOOT_MS);

afterAll(async () => {
  setTransactionSettings(undefined);
  setDbClient(undefined);
  await client.close();
});

/** An org's own service, as every caller of it does: its tenant's actor, then a transaction. */
const suspend = (org: string, requestId: string): Promise<void> =>
  withChildContext({ actor: userActor({ id: 'staff', orgId: org }) }, () =>
    withTransaction(async () => {
      const changed = await db().query(
        sql`update saves_orgs set suspended = true where org_id = ${org} returning org_id`,
      );
      await log.append({
        requestId,
        actor: { id: 'staff' },
        operation: 'org.suspend',
        kind: 'action',
        entity: 'orgs',
        entityId: org,
        permission: 'orgs:write',
        outcome: 'allowed',
        reason: `changed ${String(changed.length)}`,
      });
    }),
  );

const suspendOne = (org: string): AdminAction => ({
  name: 'org.suspend_from_console',
  permission: 'orgs:write',
  handle: ({ ctx }) => suspend(org, ctx.requestId),
});

/** As the host runs it: a person of staff, in no org. */
const press = (action: AdminAction, requestId: string) =>
  runWithContext(ctxOf({ actor: userActor({ id: 'staff' }) }), () =>
    invokeAdminAction({
      action,
      input: {},
      actor: { id: 'staff', roles: ['ops'] },
      authz: staticAuthz(['admin:write', 'orgs:write']),
      audit: log,
      requestId,
    }),
  );

const suspended = (org: string): Promise<boolean | undefined> =>
  runWithContext(ctxOf({ actor: userActor({ id: 'reader', orgId: org }) }), async () => {
    const row = await db().one<{ suspended: boolean }>(
      sql`select suspended from saves_orgs where org_id = ${org}`,
    );
    return row?.suspended;
  });

const trail = async (requestId: string) =>
  [...(await log.entries({ requestId }))]
    .reverse()
    .map((entry) => [entry.operation, entry.outcome, entry.reason]);

describe('contract · a staff action over another tenant’s rows, row security on', () => {
  test('as one unit with its entry it changes nothing and reads as done, and the log says why', async () => {
    const error = spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      await press(suspendOne(A), 'r-unit');
      expect(error.mock.calls).toMatchObject([
        ['db.transaction.tenant_changed', { code: 'X_DB_TENANT_CHANGED', outer: 'no tenant' }],
      ]);
    } finally {
      error.mockRestore();
    }
    expect(await suspended(A)).toBe(false);
    expect(await trail('r-unit')).toEqual([
      ['org.suspend', 'allowed', 'changed 0'],
      ['org.suspend_from_console', 'allowed', 'admin.policy.all-granted'],
    ]);
  });

  test('saving as it goes it changes the row, and the trail has all of it', async () => {
    await press({ ...suspendOne(B), savesAsItGoes: true }, 'r-saves');
    expect(await suspended(B)).toBe(true);
    expect(await trail('r-saves')).toEqual([
      ['org.suspend_from_console', 'started', 'admin.policy.all-granted'],
      ['org.suspend', 'allowed', 'changed 1'],
      ['org.suspend_from_console', 'allowed', 'admin.policy.all-granted'],
    ]);
  });
});

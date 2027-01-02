// What made `savesAsItGoes` necessary, on a real Postgres with row security on (embedded PGlite): a
// staff action over an org's rows. Inside the admin's own transaction Postgres knows no tenant, so
// the org's update matches no row and reads as done; with the action saving as it goes the org's
// transaction is the outermost one, and its rows, its entry and the call's own two are all there.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as core from '@ultimat3/core';
import { ctxOf, logger, runWithContext, userActor, withChildContext } from '@ultimat3/core';
import * as database from '@ultimat3/db';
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
import * as schema from '@ultimat3/schema';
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
const press = (
  action: AdminAction,
  requestId: string,
  input: Readonly<Record<string, unknown>> = {},
) =>
  runWithContext(ctxOf({ actor: userActor({ id: 'staff' }) }), () =>
    invokeAdminAction({
      action,
      input,
      actor: { id: 'staff', roles: ['ops'] },
      authz: staticAuthz(['admin:write', 'orgs:write', 'orgs:suspend']),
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
    .map((entry) => [
      entry.operation,
      entry.started === true ? 'started' : entry.outcome,
      entry.reason,
    ]);

const HEADING = '#### What an action saves, and when';

/** The README's `suspendOrgs` as written: its imports this checkout's modules, its `declare`s ours. */
async function readmeAction(stubs: {
  readonly staffOf: (org: string) => core.Actor;
  readonly suspend: (org: string) => Promise<void>;
}): Promise<AdminAction> {
  const readme = await Bun.file(new URL('../README.md', import.meta.url)).text();
  const fence = /```ts\n([\s\S]*?)```/.exec(readme.slice(readme.indexOf(HEADING)))?.[1];
  if (fence === undefined || !readme.includes(HEADING)) {
    return expect.unreachable('the README has its action over a list of orgs');
  }
  const body = new Bun.Transpiler({ loader: 'ts' })
    .transformSync(fence)
    .replace(
      /import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["'];?/g,
      (_all, names: string, from: string) => `const {${names}} = modules[${JSON.stringify(from)}];`,
    )
    .replace(/export\s+(const|var|let)\s/g, '$1 ');
  const build = new Function('modules', 'staffOf', 'suspend', `${body}\nreturn suspendOrgs;`) as (
    modules: unknown,
    ...rest: readonly unknown[]
  ) => AdminAction;
  const modules = {
    '@ultimat3/admin': { postgresAuditLog },
    '@ultimat3/core': core,
    '@ultimat3/db': database,
    '@ultimat3/schema': schema,
  };
  return build(modules, stubs.staffOf, stubs.suspend);
}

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
      ['org.suspend_from_console', 'started', 'admin.audit.let-through'],
      ['org.suspend', 'allowed', 'changed 1'],
      ['org.suspend_from_console', 'allowed', 'admin.policy.all-granted'],
    ]);
  });

  test('the README’s own, over a list: each org is changed, and has its entry on its trail', async () => {
    const readme = await readmeAction({
      staffOf: (org) => userActor({ id: 'staff', orgId: org }),
      suspend: async (org) => {
        await db().execute(sql`update saves_orgs set suspended = true where org_id = ${org}`);
      },
    });
    await client.execute(raw('update saves_orgs set suspended = false'));
    expect(await press(readme, 'r-readme', { orgs: [A, B] })).toMatchObject({ ok: true });
    expect([await suspended(A), await suspended(B)]).toEqual([true, true]);
    for (const orgId of [A, B]) {
      const own = await log.entries({ requestId: 'r-readme', orgId });
      expect(own).toMatchObject([
        { operation: 'org.suspend', entityId: orgId, actor: { id: 'staff' } },
      ]);
    }
    // A list that is none opens no transaction, and nothing of it is done.
    for (const input of [{}, { orgs: 'one, two' }, { orgs: [A, ''] }]) {
      expect(await press(readme, 'r-readme-none', input)).toMatchObject({ ok: false });
    }
    expect((await trail('r-readme-none')).some(([, outcome]) => outcome === 'started')).toBe(false);
  });
});

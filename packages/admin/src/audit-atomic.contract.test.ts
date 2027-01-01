// An action and its entry commit TOGETHER against a real Postgres (embedded PGlite): the handler's
// write and the `allowed` entry are one transaction, so an entry that cannot be written takes the
// write back out and the log holds exactly one `failed` entry — never "failed" for a committed act.
// And one that saves as it goes: what it saved before it threw stays, with the entries it wrote.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import { db, pgliteClient, raw, setDbClient, sql, withTransaction } from '@ultimat3/db';
import { invokeAdminAction } from './action-gate';
import type { AuditEntry } from './audit';
import { postgresAuditLog } from './audit-pg';
import { ADMIN_AUDIT_TABLE, SQL_ADMIN_AUDIT_TABLE } from './audit-schema';
import { staticAuthz } from './authz';
import type { AdminAction } from './registry';

// A WASM compile plus an initdb, against bun's 5s default — a hang detector, not a budget.
const PGLITE_BOOT_MS = 60_000;

const client = pgliteClient();

beforeAll(async () => {
  setDbClient(client);
  for (const statement of SQL_ADMIN_AUDIT_TABLE.split(';')) {
    if (statement.trim().length > 0) await client.execute(raw(statement));
  }
  await client.execute(raw('create table admin_atomic_probe (id text primary key)'));
}, PGLITE_BOOT_MS);

afterAll(async () => {
  setDbClient(undefined);
  await client.close();
});

/** The handler an app writes: its statement goes through the process's `db()`, as any would. */
const stamp: AdminAction = {
  name: 'probe.stamp',
  permission: 'probe:write',
  entity: 'probe',
  handle: async ({ input }) => {
    await db().execute(
      raw(`insert into admin_atomic_probe (id) values ('${String(input['id'])}')`),
    );
  },
};

const probeRows = async (): Promise<readonly string[]> =>
  (await client.query<{ id: string }>(raw('select id from admin_atomic_probe order by id'))).map(
    (row) => row.id,
  );

const outcomesFor = async (requestId: string): Promise<readonly string[]> =>
  (
    await client.query<{ outcome: string }>(
      raw(
        `select case when started then 'started' else outcome end as outcome from ${ADMIN_AUDIT_TABLE} where request_id = '${requestId}'`,
      ),
    )
  ).map((row) => row.outcome);

/** A start is let through, as what ends well is, and says that it is one. */
const which = (entry: AuditEntry): string => (entry.started === true ? 'started' : entry.outcome);

const invoke = (id: string, failingSink: boolean) =>
  invokeAdminAction({
    action: stamp,
    input: { id },
    actor: { id: 'u-op', roles: ['ops'] },
    authz: staticAuthz(['admin:write', 'probe:write']),
    audit: postgresAuditLog({
      sinks: failingSink
        ? [
            {
              write: (entry) => {
                // A foreign failure handed to the code under test is input, not a verdict.
                if (entry.outcome === 'allowed') {
                  throw new UltimateError({
                    code: 'X_ADMIN_INVALID',
                    cause: 'sink',
                    fix: 'x doctor',
                  });
                }
              },
            },
          ]
        : [],
    }),
    requestId: `req-${id}`,
  });

describe('contract · an action commits with its entry on Postgres', () => {
  test(
    'the handler’s write and the allowed entry land together',
    async () => {
      await invoke('kept', false);
      expect(await probeRows()).toContain('kept');
      expect(await outcomesFor('req-kept')).toEqual(['allowed']);
    },
    PGLITE_BOOT_MS,
  );

  test(
    'an entry that cannot be written rolls the write back, and the log says failed — once',
    async () => {
      await expect(invoke('lost', true)).rejects.toBeUltimateError('X_ADMIN_INVALID');
      expect(await probeRows()).not.toContain('lost');
      expect(await outcomesFor('req-lost')).toEqual(['failed']);
    },
    PGLITE_BOOT_MS,
  );
});

describe('contract · what `append` promises on Postgres', () => {
  const log = postgresAuditLog();
  const note = (requestId: string) => ({
    requestId,
    actor: { id: 'u-op', roles: ['ops'] },
    operation: 'org.suspend',
    kind: 'action' as const,
    entity: 'orgs',
    permission: 'orgs:write',
    outcome: 'allowed' as const,
    reason: 'admin.policy.granted',
  });
  const undone = new UltimateError({ code: 'X_FORBIDDEN', cause: 'undone', fix: 'x doctor' });

  test('outside a transaction it is committed when it resolves', async () => {
    await log.append(note('append-alone'));
    // A transaction opened afterwards and undone takes nothing of it along.
    await withTransaction(() => Promise.reject(undone)).catch(() => undefined);
    expect(await outcomesFor('append-alone')).toEqual(['allowed']);
  });

  test('inside one it goes with it, both ways', async () => {
    await withTransaction(() => log.append(note('append-kept')));
    await withTransaction(async () => {
      await log.append(note('append-undone'));
      return Promise.reject(undone);
    }).catch(() => undefined);
    expect(await outcomesFor('append-kept')).toEqual(['allowed']);
    expect(await outcomesFor('append-undone')).toEqual([]);
  });
});

describe('contract · an action that saves as it goes, on Postgres', () => {
  const log = postgresAuditLog();
  const refused = new UltimateError({
    code: 'X_FORBIDDEN',
    cause: 'org-b takes two people: approve with code 4711',
    fix: 'x doctor',
  });

  /** Suspends each org of a list in a transaction of its own; `org-b` and `org-d` refuse. */
  const suspendAll: AdminAction = {
    name: 'org.suspend-all',
    permission: 'orgs:write',
    savesAsItGoes: true,
    handle: async ({ input, ctx }) => {
      let failed: unknown;
      for (const org of input['orgs'] as readonly string[]) {
        await withTransaction(async () => {
          await db().execute(sql`insert into admin_atomic_probe (id) values (${org})`);
          await log.append({
            requestId: ctx.requestId,
            actor: { id: ctx.actorId },
            operation: 'org.suspend',
            kind: 'action',
            entity: 'orgs',
            entityId: org,
            permission: 'orgs:write',
            outcome: 'allowed',
            reason: 'admin.policy.granted',
          });
          if (org === 'org-b' || org === 'org-d') throw refused;
        }).catch((error: unknown) => {
          failed ??= error;
        });
      }
      if (failed !== undefined) throw failed;
    },
  };
  const invokeAll = (requestId: string, orgs: readonly string[], audit = log) =>
    invokeAdminAction({
      action: suspendAll,
      input: { orgs },
      actor: { id: 'u-op', roles: ['ops'] },
      authz: staticAuthz(['admin:write', 'orgs:write']),
      audit,
      requestId,
    });

  test('a list half of which refused says which half was done, and how the call ended', async () => {
    const orgs = ['org-a', 'org-b', 'org-c', 'org-d', 'org-e'];
    await expect(invokeAll('r-half', orgs)).rejects.toBe(refused);
    const saved = await probeRows();
    expect(orgs.filter((org) => saved.includes(org))).toEqual(['org-a', 'org-c', 'org-e']);
    const entries = [...(await log.entries({ requestId: 'r-half' }))].reverse();
    expect(entries.map((entry) => [entry.operation, entry.entityId, which(entry)])).toEqual([
      ['org.suspend-all', null, 'started'],
      ['org.suspend', 'org-a', 'allowed'],
      ['org.suspend', 'org-c', 'allowed'],
      ['org.suspend', 'org-e', 'allowed'],
      ['org.suspend-all', null, 'failed'],
    ]);
    expect(entries.at(-1)?.startId).toBe(entries[0]?.id ?? 'no start');
    // Its own entries end nothing: only the admin says how the call ended.
    expect(entries.slice(1, 4).every((entry) => entry.startId === undefined)).toBe(true);
  });

  test('its start is committed before it begins, whatever becomes of it', async () => {
    let seen: readonly string[] = [];
    let was: string | undefined;
    await invokeAdminAction({
      action: {
        ...suspendAll,
        handle: async () => {
          // Another transaction, undone: a start that had joined one would be gone with it.
          await withTransaction(() => Promise.reject(refused)).catch(() => undefined);
          seen = await outcomesFor('r-start');
          // Not only visible from here, which a transaction around both would be too: over.
          const [row] = await client.query<{ was: string }>(
            raw(
              `select pg_xact_status(xmin::text::xid8) as was from ${ADMIN_AUDIT_TABLE} where request_id = 'r-start'`,
            ),
          );
          was = row?.was;
        },
      },
      input: {},
      actor: { id: 'u-op', roles: ['ops'] },
      authz: staticAuthz(['admin:write', 'orgs:write']),
      audit: log,
      requestId: 'r-start',
    });
    expect(seen).toEqual(['started']);
    expect(was).toBe('committed');
    expect(await log.entries({ requestId: 'r-start', unfinished: true })).toEqual([]);
  });

  test('a call whose end is missing is found as one, and by nobody else', async () => {
    const deaf = {
      ...log,
      append: (draft: Parameters<typeof log.append>[0]) =>
        draft.startId === undefined ? log.append(draft) : Promise.reject(refused),
    };
    await invokeAll('r-cut', ['org-f'], deaf);
    const open = await log.entries({ unfinished: true });
    expect(open.map((entry) => [entry.requestId, which(entry), entry.unfinished])).toEqual([
      ['r-cut', 'started', true],
    ]);
  });

  test('an end whose copy a sink refuses is in the trail, and is what the call answers', async () => {
    const copied = postgresAuditLog({
      sinks: [
        {
          write: (entry) => {
            if (entry.startId !== undefined) throw refused;
          },
        },
      ],
    });
    const result = await invokeAll('r-copy', ['org-g'], copied);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    const [end, , start] = await log.entries({ requestId: 'r-copy' });
    expect(result.audit.id).toBe(end?.id ?? 'no end');
    expect(end?.startId).toBe(start?.id ?? 'no start');
    expect(start?.unfinished).toBeUndefined();
  });
});

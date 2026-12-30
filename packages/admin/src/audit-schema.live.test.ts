// The audit screen filtered by who acted, or by the org it always shows alone, on a trail nothing
// purges: somebody who rarely acted, or never, is found by reading their entries alone. (A busy admin's page is the newest few hundred rows
// under either index, so the planner's choice there is its own.) The plan is asserted, never a time.
// Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { DbClient, PostgresClient, SqlFragment } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import { postgresAuditLog } from './audit-pg';
import { SQL_ADMIN_AUDIT_TABLE } from './audit-schema';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
const NAME = probeDatabaseName('x_admin_audit_probe');
const ROWS = 20_000;

/** Twelve admins of ten orgs share the trail; `rare` and `org-small` have one entry in two thousand. */
const SEED = `insert into x_admin_audit (id, at, request_id, actor_id, org_id, actor_roles, operation, kind,
    entity, entity_id, permission, outcome, reason, diff)
  select gen_random_uuid(), now() - n * interval '1 minute', 'r' || n,
         case when n % 2000 = 7 then 'rare' else 'admin-' || n % 12 end,
         case when n % 2000 = 9 then 'org-small' else 'org-' || n % 10 end, '["admin"]', 'update',
         'operation', 'posts', 'e' || n % 500, 'posts:write', 'allowed', 'granted', '[]'
    from generate_series(1, ${ROWS}) n`;

describe.skipIf(url === '')("live · postgres · one admin's entries, and one org's", () => {
  let admin: PostgresClient;
  let client: PostgresClient;

  beforeAll(async () => {
    admin = postgresClient({ url, role: 'web', profile: { max: 1 } });
    await admin.execute(raw(`drop database if exists ${NAME} with (force)`));
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      NAME,
    );
    await admin.execute(raw(`create database ${NAME}`));
    const own = new URL(url);
    own.pathname = `/${NAME}`;
    client = postgresClient({ url: own.href, role: 'web', profile: { max: 1 } });
    for (const statement of SQL_ADMIN_AUDIT_TABLE.split(';')) {
      if (statement.trim() !== '') await client.execute(raw(statement));
    }
    await client.execute(raw(SEED));
    await client.execute(raw('analyze x_admin_audit'));
  });

  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database if exists ${NAME} with (force)`));
    await admin.close();
  });

  for (const { who, query, found, index } of [
    { who: 'actor rare', query: { actorId: 'rare' }, found: 10, index: 'actor' },
    { who: 'actor nobody', query: { actorId: 'nobody' }, found: 0, index: 'actor' },
    // The screen asks for one org's entries always. Without its index that is a walk of the whole log,
    // newest first, until a page is full: for an org with nothing in it, all of it.
    { who: 'org small', query: { orgId: 'org-small' }, found: 10, index: 'org' },
    { who: 'org none', query: { orgId: 'org-none' }, found: 0, index: 'org' },
  ] as const) {
    test(`a page of ${who} reads the ${String(found)} it shows and no other`, async () => {
      const sent: SqlFragment[] = [];
      const spy: DbClient = {
        query: (fragment) => {
          sent.push(fragment);
          return client.query(fragment);
        },
        one: (fragment) => client.one(fragment),
        execute: (fragment) => client.execute(fragment),
      };
      const entries = await postgresAuditLog({ client: spy }).entries({ ...query, limit: 50 });
      expect(entries).toHaveLength(found);
      const [statement] = sent;
      if (statement === undefined) expect.unreachable('the log sent no statement');
      const rows = await client.query<Record<string, string>>({
        text: `explain (analyze, timing off, costs off) ${statement.text}`,
        values: statement.values,
      });
      const plan = rows.flatMap((row) => Object.values(row)).join('\n');
      expect(plan).toMatch(new RegExp(`Index Scan (?:using|on) x_admin_audit_${index}_idx`));
      expect(plan).not.toContain('Rows Removed');
    });
  }
});

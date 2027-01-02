// Audit retention's exported target over real SQL, including the cross-class batch boundary.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { pgliteClient, raw } from '@ultimat3/db';
import {
  adminAuditPurgeTarget,
  prepareAdminAuditRetention,
  SQL_ADMIN_AUDIT_RETENTION_INDEX,
} from './audit-retention';
import { PLAIN_BUILD } from './audit-retention-index';
import { SQL_ADMIN_AUDIT_TABLE } from './audit-schema';

const client = pgliteClient();
const HOUR = 3_600_000;
const AT = 1_800_000_000_000;
const executor: PgExecutor = {
  query: (text, values) => client.query({ text, values }),
};
beforeAll(async () => {
  for (const statement of SQL_ADMIN_AUDIT_TABLE.split(';').filter((sql) => sql.trim())) {
    await client.execute(raw(statement));
  }
  await client.execute(raw(SQL_ADMIN_AUDIT_RETENTION_INDEX));
}, 60_000);
afterAll(() => client.close());

const targetFor = (policy: Parameters<typeof adminAuditPurgeTarget>[1], db = executor) => {
  const target = adminAuditPurgeTarget(db, policy);
  if (target === undefined) return expect.unreachable('expected an opted-in target');
  return target;
};

const seed = async () => {
  await client.execute(raw('truncate x_admin_audit'));
  await client.execute(
    raw(`insert into x_admin_audit
    (id, at, request_id, actor_id, actor_roles, operation, kind, entity, permission, outcome, reason, diff, actor_class)
    select md5(n::text)::uuid, to_timestamp(${AT / 1000} - (2000 - n) * 3600),
      n::text, 'same-id', '[]', 'update', 'operation', 'posts', 'write', 'allowed', 'test', '[]',
      case n % 3 when 0 then 'human' when 1 then 'machine' else null end
    from generate_series(1, 1503) as n`),
  );
};

test('one SQL batch deletes only the oldest 1000 eligible rows across all classes', async () => {
  await seed();
  let calls = 0;
  const oneBatch: PgExecutor = {
    query: (text, values) => {
      if (!text.includes('delete from')) return executor.query(text, values);
      calls += 1;
      return calls === 1 ? executor.query(text, values) : Promise.resolve([]);
    },
  };
  expect(await targetFor({ auditRetentionMs: HOUR }, oneBatch).purgeExpired(AT)).toBe(1000);
  expect(calls).toBe(2);
  expect(
    await client.query(
      raw('select min(request_id::int) as first, count(*)::int as kept from x_admin_audit'),
    ),
  ).toEqual([{ first: 1001, kept: 503 }]);
});

test('shared windows cover machine rows too; overrides replace shared in either direction', async () => {
  await seed();
  expect(await targetFor({ machineAuditRetentionMs: HOUR }).purgeExpired(AT)).toBe(501);
  expect(
    await targetFor({ auditRetentionMs: HOUR, humanAuditRetentionMs: 3000 * HOUR }).purgeExpired(
      AT,
    ),
  ).toBe(501);
  expect(
    await targetFor({ auditRetentionMs: 3000 * HOUR, humanAuditRetentionMs: HOUR }).purgeExpired(
      AT,
    ),
  ).toBe(501);
  await seed();
  expect(await targetFor({ auditRetentionMs: HOUR }).purgeExpired(AT)).toBe(1503);
});

// Until the next major an app may still run the exported text: it has to build what the boot looks for.
test('the deprecated statement is the one the boot builds the index by', () => {
  expect(SQL_ADMIN_AUDIT_RETENTION_INDEX).toBe(PLAIN_BUILD);
});

test('absent policy is disabled and invalid windows are refused', () => {
  expect(adminAuditPurgeTarget(executor, {})).toBeUndefined();
  for (const value of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => adminAuditPurgeTarget(executor, { auditRetentionMs: value })).toThrow();
  }
});

test('unrepresentable cutoffs do not execute SQL, extended years remain valid Postgres instants', async () => {
  let calls = 0;
  const recording: PgExecutor = {
    query: async () => {
      calls += 1;
      return [];
    },
  };
  for (const now of [AT, Number.NaN, Number.NEGATIVE_INFINITY]) {
    expect(
      await targetFor({ auditRetentionMs: Number.MAX_SAFE_INTEGER }, recording).purgeExpired(now),
    ).toBe(0);
  }
  expect(calls).toBe(0);
  await seed();
  for (const now of [Date.UTC(0, 0, 1) - 2000 * 365.25 * 24 * HOUR, Date.UTC(12000, 0, 1)]) {
    expect(await targetFor({ auditRetentionMs: HOUR }).purgeExpired(now)).toBe(now < 0 ? 0 : 1503);
  }
});

test('the boot’s own call builds the index where there is none, on an embedded database too', async () => {
  const there = async () =>
    (
      await client.one<{ readonly name: string | null }>(
        raw("select to_regclass('x_admin_audit_retention_idx')::text as name"),
      )
    )?.name ?? null;
  await client.execute(raw('drop index x_admin_audit_retention_idx'));
  expect(await there()).toBeNull();
  for (const _boot of [1, 2]) {
    await prepareAdminAuditRetention(client);
    expect(await there()).toBe('x_admin_audit_retention_idx');
  }
});

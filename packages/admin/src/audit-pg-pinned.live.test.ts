// A log with a client of its own, on a pool: its entry joins the transaction open on that client, and
// goes when that is undone. Asked for itself, a pool sends the entry on another connection, which no
// rollback reaches; PGlite has one connection and cannot tell. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { probeDatabaseName, UltimateError } from '@ultimat3/core';
import { type PostgresClient, postgresClient, raw, withTransaction } from '@ultimat3/db';
import { postgresAuditLog } from './audit-pg';
import { SQL_ADMIN_AUDIT_TABLE } from './audit-schema';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
setDefaultTimeout(30_000);

describe.skipIf(url === '')('live · postgresAuditLog with a client of its own', () => {
  const name = probeDatabaseName('x_audit_pinned');
  let admin: PostgresClient;
  let client: PostgresClient;
  beforeAll(async () => {
    admin = postgresClient({ url, role: 'migrate', profile: { max: 1 } });
    await admin.execute(raw(`create database ${name}`));
    const at = new URL(url);
    at.pathname = `/${name}`;
    client = postgresClient({ url: at.href, role: 'web', profile: { max: 3 } });
    for (const statement of SQL_ADMIN_AUDIT_TABLE.split(';')) {
      if (statement.trim().length > 0) await client.execute(raw(statement));
    }
  });
  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database if exists ${name} with (force)`));
    await admin.close();
  });

  const undone = new UltimateError({ code: 'X_FORBIDDEN', cause: 'not now', fix: 'x doctor' });
  const append = (requestId: string) =>
    postgresAuditLog({ client }).append({
      requestId,
      actor: { id: 'u-op' },
      operation: 'org.suspend',
      kind: 'action',
      entity: 'orgs',
      permission: 'orgs:write',
      outcome: 'allowed',
      reason: 'admin.policy.granted',
    });
  const kept = async (requestId: string): Promise<number> =>
    (await postgresAuditLog({ client }).entries({ requestId })).length;

  test.each([
    ['its own `atomic`', (run: () => Promise<void>) => postgresAuditLog({ client }).atomic(run)],
    [
      'a transaction on that client',
      (run: () => Promise<void>) => withTransaction(run, { client }),
    ],
  ])('an entry in %s goes with it, and stays with it', async (how, within) => {
    await expect(
      within(async () => {
        await append(`undone ${how}`);
        throw undone;
      }),
    ).rejects.toBe(undone);
    expect(await kept(`undone ${how}`)).toBe(0);
    await within(async () => {
      await append(`kept ${how}`);
    });
    expect(await kept(`kept ${how}`)).toBe(1);
  });
});

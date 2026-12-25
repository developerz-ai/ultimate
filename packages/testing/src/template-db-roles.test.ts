// A row-security app's worker database: the template gets the two roles before it is migrated,
// the migration runs as the migrator, and the worker is handed a URL that serves as the app role.

import { describe, expect, test } from 'bun:test';
import { APP_ROLE, MIGRATOR_ROLE, ROW_SECURITY_ROLES_LOCK } from '@ultimat3/db';
import type { SqlRunner } from './template-db';
import { acquireWorkerDatabase, lockSql, unlockSql } from './template-db';
import { loginSql } from './template-db-roles';

const ADMIN = 'postgres://ultimate:ultimate@localhost:5432/postgres';

function recorder() {
  const log: { url: string; sql: string }[] = [];
  const connect = (url: string): SqlRunner => ({
    exec: async (sql) => {
      log.push({ url, sql });
    },
    close: async () => undefined,
  });
  return { log, connect };
}

describe('unit · template-db · rowSecurity', () => {
  test('roles in the template, migrate as the migrator, serve as the app role', async () => {
    const { log, connect } = recorder();
    const migrated: string[] = [];
    const db = await acquireWorkerDatabase(
      {
        adminUrl: ADMIN,
        templateName: 'tpl',
        rowSecurity: true,
        migrate: async (url) => {
          migrated.push(url);
        },
      },
      { env: { ULTIMATE_TEST_WORKER: '1' }, connect },
    );
    const inTemplate = log.filter((entry) => new URL(entry.url).pathname === '/tpl');
    expect(inTemplate.map((entry) => entry.sql)).toContain(loginSql(APP_ROLE));
    expect(inTemplate.map((entry) => entry.sql)).toContain(loginSql(MIGRATOR_ROLE));
    expect(migrated.map((url) => new URL(url).username)).toEqual([MIGRATOR_ROLE]);
    expect(new URL(db.url).username).toBe(APP_ROLE);
    expect(new URL(db.url).pathname).toBe('/tpl_w1');
  });

  // A `?user=` wins over the URL's own: the suite would serve as it, and see every tenant's rows.
  test('a user the admin URL names in its query is neither the migrator nor the app role', async () => {
    const { connect } = recorder();
    const migrated: string[] = [];
    const db = await acquireWorkerDatabase(
      {
        adminUrl: `${ADMIN}?user=ultimate&password=ultimate`,
        templateName: 'tpl',
        rowSecurity: true,
        migrate: async (url) => {
          migrated.push(url);
        },
      },
      { env: { ULTIMATE_TEST_WORKER: '1' }, connect },
    );
    const users = [...migrated, db.url].map((url) => new Bun.SQL(url).options.username);
    expect(users).toEqual([MIGRATOR_ROLE, APP_ROLE]);
  });

  // An advisory lock exists in one database only: taken in the template, it would hold nobody.
  test('the roles have a lock of their own, on the admin connection and inside the template lock', async () => {
    const { log, connect } = recorder();
    await acquireWorkerDatabase(
      { adminUrl: ADMIN, templateName: 'tpl', rowSecurity: true },
      { env: { ULTIMATE_TEST_WORKER: '1' }, connect },
    );
    const roles = log.flatMap(({ sql }, at) => (/\brole\b/i.test(sql) ? [at] : []));
    const at = (sql: string): number => log.findIndex((entry) => entry.sql === sql);
    const [taken, left] = [
      at(lockSql(ROW_SECURITY_ROLES_LOCK)),
      at(unlockSql(ROW_SECURITY_ROLES_LOCK)),
    ];
    expect([log[taken]?.url, log[left]?.url]).toEqual([ADMIN, ADMIN]);
    expect(at(lockSql('tpl'))).toBeLessThan(taken);
    expect(taken).toBeLessThan(Math.min(...roles));
    expect(Math.max(...roles)).toBeLessThan(left);
    expect(left).toBeLessThan(at(unlockSql('tpl')));
  });

  test('off: no role is touched and the admin credentials serve, as before', async () => {
    const { log, connect } = recorder();
    const db = await acquireWorkerDatabase(
      { adminUrl: ADMIN, templateName: 'tpl', migrate: async () => undefined },
      { env: { ULTIMATE_TEST_WORKER: '1' }, connect },
    );
    // Its name holds both roles: no lock of theirs is taken either.
    expect(log.some((entry) => entry.sql.includes(APP_ROLE))).toBe(false);
    expect(new URL(db.url).username).toBe('ultimate');
  });
});

// What a migrator that does not own the schema leaves behind: the migration goes on, and its WARNING
// carries the lines that settle it. On PGlite, the one engine here whose notices a test can read.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { SCHEMA_LOCKDOWN_SQL } from './row-security';

const PGLITE_BOOT_MS = 30_000;

interface Warning {
  readonly message: string | undefined;
  readonly hint: string | undefined;
}

describe('embedded · pglite · the schema lockdown of a migrator that owns nothing', () => {
  let database: PGlite;
  const lockdown = async (): Promise<readonly Warning[]> => {
    const told: Warning[] = [];
    await database.exec('set role "ops-migrator"');
    await database.exec(SCHEMA_LOCKDOWN_SQL, {
      onNotice: ({ severity, message, hint }) => {
        if (severity === 'WARNING') told.push({ message, hint });
      },
    });
    await database.exec('reset role');
    return told;
  };
  const mayCreate = async (role: string): Promise<unknown> =>
    (await database.query(`select has_schema_privilege('${role}', 'public', 'CREATE') as may`))
      .rows[0];

  beforeAll(async () => {
    database = new PGlite();
    await database.exec(
      'create role "ops-migrator"; create role x_app; create role other; create role tool; grant create on schema public to public, x_app',
    );
  }, PGLITE_BOOT_MS);
  afterAll(() => database.close());

  test('what another tool made there is named and does not stop it; what x_app made does', async () => {
    await database.exec(
      `set role tool; create table reports (id int); create function sum_up() returns int language sql as 'select 1'; reset role`,
    );
    const [named, closing, ...more] = await lockdown();
    expect(more).toEqual([]);
    expect(named?.message).toBe(
      "database.rowSecurity: made through PUBLIC's right to create, and not by a role of this app: function public.sum_up() (tool), table public.reports (tool)",
    );
    expect(closing?.message).toContain('may create in schema public');

    await database.exec('set role x_app; create table mine (id serial); reset role');
    await expect(lockdown()).rejects.toMatchObject({
      message:
        'database.rowSecurity: a serving role owns table public.mine in the schemas this migration works in',
      detail: expect.stringContaining('"owner": "x_app"'),
    });
    await database.exec('rollback; reset role; drop table mine, reports; drop function sum_up()');
  });

  test('it says who, where and the lines for the owner; run, they end it and it is silent', async () => {
    const [told, ...more] = await lockdown();
    expect(more).toEqual([]);
    expect(told?.message).toBe(
      'database.rowSecurity: public, x_app may create in schema public, and ops-migrator could not take that away: what is put there can run with its rights',
    );
    expect(told?.hint).toBe(
      'as pg_database_owner, the owner of the schema: grant create on schema public to "ops-migrator"; revoke create on schema public from public, x_app;',
    );
    expect(await mayCreate('other')).toEqual({ may: true });

    await database.exec(told?.hint?.split('schema: ')[1] ?? expect.unreachable('no hint'));
    expect(await lockdown()).toEqual([]);
    expect(await mayCreate('other')).toEqual({ may: false });
    expect(await mayCreate('x_app')).toEqual({ may: false });
    expect(await mayCreate('ops-migrator')).toEqual({ may: true });
  });

  test('a right x_app handed on is not torn from the other role: the migration goes on and says so', async () => {
    await database.exec(
      'alter schema public owner to "ops-migrator"; grant create on schema public to x_app with grant option; set role x_app; grant create on schema public to other; reset role',
    );
    const told = await lockdown();
    expect(told.map(({ message }) => message)).toEqual([
      expect.stringContaining('x_app may create in schema public'),
    ]);
    expect(await mayCreate('other')).toEqual({ may: true });
  });
});

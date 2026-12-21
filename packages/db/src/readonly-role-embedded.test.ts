// Single responsibility: layer 1's DDL run on the real embedded database (issue #1781), and the
// privileges Postgres then reports. Substring checks on the statements could not tell a grant that
// lands from one that does not; `has_table_privilege` and `pg_default_acl` can. The races and the
// refusal stay in `readonly-role.test.ts`: one session cannot lose a race to itself.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { pgliteClient } from './pglite';
import { ensureReadOnlyRole, grantReadOnlySql, READONLY_ROLE } from './readonly-role';
import { raw, sql } from './sql';
import { statementsOf } from './statement-split';

// A WASM compile plus an initdb, against bun's 5s default — a hang detector, not a budget.
const PGLITE_BOOT_MS = 30_000;
const client = pgliteClient();
const apply = async (script: string): Promise<void> => {
  for (const statement of statementsOf(script)) await client.execute(raw(statement));
};
const run = async (statements: ReturnType<typeof grantReadOnlySql>): Promise<void> => {
  for (const statement of statements) await client.execute(statement);
};
/** One boolean the catalog answers. */
const holds = async (question: string): Promise<boolean> =>
  (await client.one<{ ok: boolean }>(raw(`select (${question}) as ok`)))?.ok === true;

/** The roles whose `ALTER DEFAULT PRIVILEGES` in `schema` reach `role`, by name, sorted. */
async function defaultCreators(schema: string, role: string): Promise<readonly string[]> {
  const rows = await client.query<{ creator: string }>(sql`
    select distinct pg_get_userbyid(d.defaclrole) as creator
    from pg_default_acl d
    join pg_namespace n on n.oid = d.defaclnamespace
    cross join lateral aclexplode(d.defaclacl) a
    where n.nspname = ${schema} and d.defaclobjtype = 'r'
      and a.grantee = (select oid from pg_roles where rolname = ${role})
      and a.privilege_type = 'SELECT'
    order by 1
  `);
  return rows.map((row) => row.creator);
}

// The boot is paid here, so no one case carries it. Roles are cluster-wide, so every case names
// its own role and its own schema and no case reads another's grants.
beforeAll(() => client.ping(), PGLITE_BOOT_MS);

afterAll(async () => {
  await client.close();
});

describe('grantReadOnlySql · the real embedded database', () => {
  test('creates a NOLOGIN NOINHERIT role, and running it again changes nothing', async () => {
    await apply('create schema ro_create;');
    const ddl = grantReadOnlySql({ role: 'ro_create_role', schema: 'ro_create' });
    await run(ddl);
    // The existence check is what makes "safe to run at every boot" true: a bare CREATE ROLE
    // answers `42710` the second time.
    await run(ddl);

    const role = await client.one<{ rolcanlogin: boolean; rolinherit: boolean }>(
      sql`select rolcanlogin, rolinherit from pg_roles where rolname = 'ro_create_role'`,
    );
    expect(role).toEqual({ rolcanlogin: false, rolinherit: false });
  });

  test('the default creator is the connected user — a table it creates LATER is readable', async () => {
    // Sequence USAGE granted BEFORE the DDL, both on what exists and by default on what comes, so
    // only the DDL's two revokes can take it away again.
    await apply(`
      create schema ro_default;
      create sequence ro_default.before_seq;
      create role ro_default_role nologin noinherit;
      grant usage on sequence ro_default.before_seq to ro_default_role;
      alter default privileges in schema ro_default grant usage on sequences to ro_default_role;
    `);
    expect(
      await holds(`has_sequence_privilege('ro_default_role', 'ro_default.before_seq', 'USAGE')`),
    ).toBe(true);
    await run(grantReadOnlySql({ role: 'ro_default_role', schema: 'ro_default' }));
    await apply(`
      create table ro_default.later (id int);
      create sequence ro_default.later_seq;
    `);

    // `"CURRENT_USER"` quoted names a role literally called CURRENT_USER, which does not exist:
    // `ALTER DEFAULT PRIVILEGES` answers `42704`, and `ensureReadOnlyRole` turns that into `null`
    // — layer 1 missing at boot, reported as unavailable rather than thrown.
    expect(await defaultCreators('ro_default', 'ro_default_role')).toEqual(['postgres']);
    expect(
      await holds(`has_table_privilege('ro_default_role', 'ro_default.later', 'SELECT')`),
    ).toBe(true);
    // Backwards for a read-only role otherwise: a sequence is a write (`nextval`).
    for (const sequence of ['ro_default.before_seq', 'ro_default.later_seq']) {
      expect(await holds(`has_sequence_privilege('ro_default_role', '${sequence}', 'USAGE')`)).toBe(
        false,
      );
    }
  });

  test('every named creator gets its own pair, and naming them replaces the default', async () => {
    await apply(`
      create schema ro_named;
      create role ro_migrator;
      create role ro_owner;
      grant create, usage on schema ro_named to ro_migrator, ro_owner;
    `);
    await run(
      grantReadOnlySql({
        role: 'ro_named_role',
        schema: 'ro_named',
        creators: ['ro_migrator', 'ro_owner'],
      }),
    );
    await apply(`
      set role ro_migrator;
      create table ro_named.by_migrator (id int);
      set role ro_owner;
      create table ro_named.by_owner (id int);
      reset role;
      create table ro_named.by_me (id int);
    `);

    expect(await defaultCreators('ro_named', 'ro_named_role')).toEqual(['ro_migrator', 'ro_owner']);
    for (const table of ['by_migrator', 'by_owner']) {
      expect(
        await holds(`has_table_privilege('ro_named_role', 'ro_named.${table}', 'SELECT')`),
      ).toBe(true);
    }
    // The connected user was not named, so what it creates afterwards is not covered.
    expect(await holds(`has_table_privilege('ro_named_role', 'ro_named.by_me', 'SELECT')`)).toBe(
      false,
    );
  });

  test('an empty creators list falls back to the connected user instead of emitting no pair', async () => {
    await apply('create schema ro_empty;');
    await run(grantReadOnlySql({ role: 'ro_empty_role', schema: 'ro_empty', creators: [] }));
    expect(await defaultCreators('ro_empty', 'ro_empty_role')).toEqual(['postgres']);
  });
});

describe('ensureReadOnlyRole · the real embedded database', () => {
  test('returns the default role name, assumable, reading what exists and not its sequences', async () => {
    // As above: USAGE seeded on an existing sequence and by default, so the revokes are what clear it.
    await apply(`
      create table ro_existing (id serial primary key);
      create role ${READONLY_ROLE} nologin noinherit;
      grant usage on sequence ro_existing_id_seq to ${READONLY_ROLE};
      alter default privileges in schema public grant usage on sequences to ${READONLY_ROLE};
    `);
    expect(
      await holds(`has_sequence_privilege('${READONLY_ROLE}', 'ro_existing_id_seq', 'USAGE')`),
    ).toBe(true);

    expect(await ensureReadOnlyRole(client)).toBe(READONLY_ROLE);
    await apply('create sequence ro_later_seq;');

    // `GRANT … TO CURRENT_USER` is what lets `readOnlyQuery` `SET ROLE` into it. Read off
    // `pg_auth_members`, not `pg_has_role`: PGlite's user is a superuser, a member of everything.
    expect(
      await holds(`exists (select 1 from pg_auth_members
        where roleid = '${READONLY_ROLE}'::regrole and member = current_user::regrole)`),
    ).toBe(true);
    expect(await holds(`has_table_privilege('${READONLY_ROLE}', 'ro_existing', 'SELECT')`)).toBe(
      true,
    );
    for (const sequence of ['ro_existing_id_seq', 'ro_later_seq']) {
      expect(
        await holds(`has_sequence_privilege('${READONLY_ROLE}', '${sequence}', 'USAGE')`),
      ).toBe(false);
    }
    expect(await defaultCreators('public', READONLY_ROLE)).toEqual(['postgres']);
  });
});

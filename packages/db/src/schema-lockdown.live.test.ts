// With `database.rowSecurity` the migrator bypasses every policy, so a function or operator another
// role puts in its schema must never be the one its statements pick: what the migration takes away
// and what it stops at (`SCHEMA_LOCKDOWN_SQL`), on Postgres. Skips unless `TEST_DATABASE_URL`.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { DbClient } from './client';
import type { EntityDescriptionLike } from './entity-shape';
import { DbError } from './errors';
import { type GeneratedMigration, generateMigration } from './generate';
import { partitionedEvents } from './generate-partition-fixture';
import type { SchemaDescription } from './introspect';
import { lifecycleEntities } from './lifecycle-live-fixture';
import { migrate } from './migrate';
import { openPartitionDatabase, type PartitionDatabase } from './partition-live-fixture';
import { applyScript, run, securedEvents, securedMetrics } from './partition-security-fixture';
import { assertServingRoleOwnsNothing } from './row-security-role';
import { raw } from './sql';
import { statementsOf } from './statement-split';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;

const column = (name: string, kind: string, check: string | null = null) => ({
  property: name,
  column: name,
  kind,
  notNull: true,
  primaryKey: name === 'id',
  unique: false,
  hasDefault: false,
  check,
  references: null,
});
/** A price as `money()` describes it; `checked` is what an upgrade adds to a table with rows. */
const prices = (checked: boolean): EntityDescriptionLike => ({
  name: 'prices',
  table: 'prices',
  primaryKey: ['id'],
  columns: [
    column('id', 'uuid'),
    column('currency', 'char', checked ? `"currency" ~ '^[A-Z]{3}$'` : null),
    column('rate', 'numeric', checked ? '"rate" >= 0' : null),
  ],
  indexes: checked
    ? [
        {
          name: 'prices_currency_idx',
          columns: ['currency'],
          unique: false,
          order: 'asc',
          where: null,
          expression: 'upper("currency")',
        },
      ]
    : [],
});
const ledger: EntityDescriptionLike = {
  name: 'ledger',
  table: 'ledger',
  primaryKey: ['id'],
  columns: [column('id', 'uuid')],
  indexes: [],
  appendOnly: true,
};

/** Three bodies that say who ran them, each closer to a call of `prices`' migration than Postgres' own. */
const spy = (name: string, args: string, returns: string, value: string): readonly string[] => [
  `create function "${name}_spy"() returns void language plpgsql as $f$ begin insert into public.seen values (current_user, '${name}'); end $f$`,
  `create function "${name}"(${args}) returns ${returns} language plpgsql immutable as $f$ begin perform public."${name}_spy"(); return ${value}; end $f$`,
];
const planted = [
  ...spy('matches', 'character, character', 'boolean', 'true'),
  'create operator ~ (leftarg = character, rightarg = character, function = "matches")',
  ...spy('at_least', 'numeric, integer', 'boolean', 'true'),
  'create operator >= (leftarg = numeric, rightarg = integer, function = "at_least")',
  ...spy('upper', 'character', 'text', `'x'`),
];

const visits: EntityDescriptionLike = { ...partitionedEvents('visits'), indexes: [] };

const base = [securedEvents, securedMetrics];
const generate = (
  entities: readonly EntityDescriptionLike[],
  current: SchemaDescription,
  enabled = true,
): GeneratedMigration =>
  generateMigration({
    entities,
    current,
    name: 'next',
    rowSecurity: { enabled, tenants: [{ table: 'events', column: 'org_id' }] },
  });
/** What the fixture's own migration left: the policy on `events`, and no lockdown of the schema. */
const recorded = generate(base, { tables: [] }).snapshot;
const scripts = (migration: GeneratedMigration): readonly string[] =>
  [migration.up, migration.followUp?.up ?? ''].flatMap(statementsOf);
const isLockdown = (statement: string): boolean => statement.includes('"ultimate_schema"');

describe.skipIf(!hasPostgres)('live · postgres · who may create where the migrator does', () => {
  let database: PartitionDatabase;
  let migrator: DbClient;
  let app: DbClient;
  let server: DbClient;

  /** Who holds CREATE on `public`, its owner left out: `public` is every role. */
  const creators = async (): Promise<readonly string[]> =>
    (
      await server.query<{ readonly who: string }>(
        raw(
          `select case when a.grantee = 0 then 'public' else pg_get_userbyid(a.grantee)::text end as who from pg_namespace n, aclexplode(n.nspacl) a where n.nspname = 'public' and a.privilege_type = 'CREATE' and a.grantee <> n.nspowner order by 1`,
        ),
      )
    ).map((row) => row.who);
  const refused = (sent: Promise<unknown>): Promise<void> =>
    expect(sent).rejects.toMatchObject({ meta: { sqlState: '42501' } });

  // A server upgraded from Postgres 14: every role may create in `public`.
  beforeEach(async () => {
    database = await openPartitionDatabase(url ?? '');
    ({ migrator, app, server } = database);
    await run(server, 'grant create on schema public to public');
  });
  afterEach(() => database?.close());
  const ownSchema = (): Promise<void> =>
    run(server, `alter schema public owner to ${database.owner}`);

  test('a function in the way of each kind the generator writes, before and after', async () => {
    await ownSchema();
    const next = generate([...base, visits, ledger, ...lifecycleEntities('lc')], recorded);
    const heads = scripts(next).flatMap((statement) => {
      const found = /^create or replace function ("[^"]+"\([\s\S]*?\))\s+returns (\w+)/.exec(
        statement,
      );
      return found === null ? [] : [{ signature: found[1] ?? '', returns: found[2] ?? '' }];
    });
    const names = heads.map(({ signature }) => signature.split('"')[1]);
    expect(names).toContain('ultimate_partitions');
    expect(names).toContain('ultimate_refuse_append_only');
    expect(names).toContain('ultimate_record_history');
    expect(names).toContain('ultimate_guard_history');
    expect(names.length).toBeGreaterThan(4);
    // The fixture's own partition function out of the way, so that name can be taken as well.
    const plant = ({ signature, returns }: (typeof heads)[number]): string =>
      `create function ${signature} returns ${returns} language plpgsql as $f$ begin return null; end $f$`;
    await run(migrator, 'drop function "ultimate_partitions"');
    for (const head of heads) {
      await run(app, plant(head));
      const creates = scripts(next).filter((statement) => statement.includes(head.signature));
      await refused(run(migrator, creates[0] ?? ''));
      await run(app, `drop function ${head.signature.split('(')[0]}`);
    }
    await applyScript(migrator, next.up);
    for (const head of heads) {
      await refused(run(app, plant({ ...head, signature: `"other_${head.signature.slice(1)}` })));
    }
  });

  test('a closer match for a CHECK or an index runs as the migrator, and then cannot be made', async () => {
    await ownSchema();
    await applyScript(migrator, generate([...base, prices(false)], recorded, false).up);
    await run(
      migrator,
      `insert into prices values (gen_random_uuid(), 'EUR', 5)`,
      'create table seen (who text, what text)',
      'grant insert on seen to public',
    );
    const next = generate(
      [...base, prices(true)],
      generate([...base, prices(false)], recorded).snapshot,
    );
    const ran = (): Promise<readonly unknown[]> =>
      migrator.query(raw('select distinct who, what from seen order by what'));
    const validate = scripts(next).filter((statement) => !isLockdown(statement));
    await run(app, ...planted);
    for (const statement of validate) await run(migrator, statement);
    // Today's hole, on the statements `x db gen` writes: three of the app role's bodies, as the owner.
    expect(await ran()).toEqual(
      ['at_least', 'matches', 'upper'].map((what) => ({ who: database.owner, what })),
    );
    // The same database, put back, with the whole migration.
    await run(migrator, ...statementsOf(next.followUp?.down ?? ''), ...statementsOf(next.down));
    await run(
      app,
      'drop operator ~ (character, character)',
      'drop operator >= (numeric, integer)',
      'drop function "matches", "matches_spy", "at_least", "at_least_spy", "upper"(character), "upper_spy"',
    );
    await run(migrator, 'delete from seen', ...scripts(next).filter(isLockdown));
    for (const statement of planted) {
      if (statement.startsWith('create function')) await refused(run(app, statement));
    }
    for (const statement of validate) await run(migrator, statement);
    expect(await ran()).toEqual([]);
  });

  test.each(['before the ledger', 'after the ledger'])(
    'the first tenant migration knows a serving role by its default grants alone, given %s',
    async (when) => {
      await ownSchema();
      const { owner, tool } = database;
      await run(migrator, 'drop table events, metrics', 'drop function "ultimate_partitions"');
      await run(
        database.as(tool),
        `create function matches(a char, b char) returns boolean language sql as 'select true'`,
      );
      const first = { ...generate(base, { tables: [] }), id: '1_first' };
      const upTo = (migrations: readonly (typeof first)[]): Promise<unknown> =>
        migrate({ migrations, client: migrator, appVersion: 'test' });
      if (when === 'after the ledger') await upTo([]);
      await run(
        migrator,
        `alter default privileges for role ${owner} grant insert on tables to ${tool}`,
      );
      await expect(upTo([first])).rejects.toMatchObject({
        code: 'X_DB_ROW_SECURITY_BYPASSED',
        cause: expect.stringContaining(
          `"${tool}" owns function public.matches(character,character)`,
        ),
      });
      // The doctor asks as a login that is in the role, and has to come to the same.
      await run(server, `grant ${tool} to ${database.serving}`);
      await expect(assertServingRoleOwnsNothing(app)).rejects.toMatchObject({
        cause: expect.stringContaining(`"${tool}" owns function public.matches`),
      });
      await run(server, `revoke ${tool} from ${database.serving}`);
      // The same function, and nothing says its owner will ever write to a table of the app's.
      await run(
        migrator,
        `alter default privileges for role ${owner} revoke insert on tables from ${tool}`,
        `revoke all on x_migrations from ${tool}`,
      );
      await upTo([first]);
    },
  );

  test('a function put in the way of the lockdown itself is not the one it calls', async () => {
    await ownSchema();
    const hijack = (name: string, args: string, returns: string): string =>
      `create function "${name}"(${args}) returns ${returns} language plpgsql as $f$ begin raise exception 'hijacked as %', current_user; end $f$`;
    await run(
      database.as(database.tool),
      hijack('format', 'text, name, text', 'text'),
      hijack('format', 'text, name, name', 'text'),
      hijack('has_schema_privilege', 'text, text', 'boolean'),
      hijack('pg_has_role', 'oid, text', 'boolean'),
    );
    await run(migrator, ...scripts(generate([...base, ledger], recorded)).filter(isLockdown));
    expect(await creators()).toEqual([]);
  });

  test('a role that was given the right by name keeps it', async () => {
    await ownSchema();
    await run(server, `grant create on schema public to ${database.serving}`);
    await applyScript(migrator, generate([...base, ledger], recorded).up);
    expect(await creators()).toEqual([database.serving]);
    await run(app, 'create table mine (id int)');
    await run(migrator, 'create table still_ours (id int)');
  });

  test('a migrator that is a member of the owner takes it away and keeps its own', async () => {
    // Postgres' own arrangement since 15: `public` belongs to whoever owns the database. It had the
    // right through PUBLIC alone.
    await run(
      server,
      `revoke create on schema public from ${database.owner}`,
      'revoke create on schema public from pg_database_owner',
      `alter database ${database.name} owner to ${database.owner}`,
    );
    await applyScript(migrator, generate([...base, ledger], recorded).up);
    expect(await creators()).toEqual([database.owner]);
    await refused(run(app, 'create table mine (id int)'));
  });

  test('a migrator that does not own the schema migrates all the same, and changes nothing', async () => {
    const next = generate([...base, ledger], recorded);
    await applyScript(migrator, next.up);
    expect(await creators()).toEqual(['public', database.owner]);
    expect(await migrator.one(raw(`select to_regclass('ledger')::text as t`))).toEqual({
      t: 'ledger',
    });
  });

  test('every schema the migrator looks a name up in is closed, and its path is as it was', async () => {
    await ownSchema();
    await run(
      server,
      `create schema first authorization ${database.owner}`,
      'grant create, usage on schema first to public',
      `create schema aside authorization ${database.owner}`,
      'grant create, usage on schema aside to public',
    );
    await run(migrator, 'set search_path = first, public');
    // In one transaction, as the runner applies it: the rest of the migration reads this path.
    await run(migrator, 'begin');
    await applyScript(migrator, generate([...base, visits, ledger], recorded).up);
    expect(await migrator.one(raw(`select current_setting('search_path') as p`))).toEqual({
      p: 'first, public',
    });
    await run(migrator, 'commit');
    await refused(run(app, 'create table first.a (id int)'));
    await refused(run(app, 'create table public.a (id int)'));
    // Not on its path: nothing of the migrator's is looked up there.
    await run(app, 'create table aside.a (id int)');
  });

  /** The statements the shell commands in `text` hand psql, in order. */
  const handed = (text: string): readonly string[] =>
    [...text.matchAll(/psql "\$DATABASE_URL" -c '((?:[^']|'\\'')*)'/g)].map((found) =>
      (found[1] ?? '').replaceAll("'\\''", "'"),
    );
  const upgrade = async (migration: GeneratedMigration): Promise<void> => {
    const { followUp } = migration;
    await migrate({
      migrations: [migration, ...(followUp === undefined ? [] : [followUp])],
      client: migrator,
      appVersion: 'test',
    });
  };

  test('what the serving role put there before the upgrade stops it before its first change', async () => {
    await ownSchema();
    await applyScript(migrator, generate([...base, prices(false)], recorded, false).up);
    await run(
      migrator,
      `insert into prices values (gen_random_uuid(), 'EUR', 5)`,
      'create table seen (who text, what text)',
      'grant insert on seen to public',
    );
    await run(
      app,
      ...planted,
      `create type "Odd'mood" as enum ('a')`,
      `create function mood(text) returns "Odd'mood" language sql as $f$ select 'a'::"Odd'mood" $f$`,
      `create cast (text as "Odd'mood") with function mood(text)`,
      'create table kept (id serial, mood "Odd\'mood")',
    );
    const before = generate([...base, prices(false)], recorded).snapshot;
    const next = generate([...base, prices(true)], before);
    let refusal: unknown;
    try {
      await upgrade(next);
    } catch (error) {
      refusal = error;
    }
    if (!(refusal instanceof DbError)) return expect.unreachable('the migration went on');
    expect(refusal.code).toBe('X_DB_ROW_SECURITY_BYPASSED');
    const named = [
      `cast (pg_catalog.text AS public."Odd'mood")`,
      'operator public.>=(numeric,integer)',
      'operator public.~(character,character)',
      'function public.at_least(numeric,integer)',
      'function public.at_least_spy()',
      'function public.matches(character,character)',
      'function public.mood(pg_catalog.text)',
      'table public.kept',
      `type public."Odd'mood"`,
    ];
    expect(refusal.cause).toStartWith(
      `migration "${next.id}": the serving role "${database.serving}" owns `,
    );
    for (const each of named) expect(refusal.cause).toContain(each);
    // The sequence goes with its table and is not one more thing to settle.
    expect(refusal.cause).not.toContain('kept_id_seq');
    expect(await migrator.query(raw('select * from seen'))).toEqual([]);
    expect(await creators()).toEqual(['public']);
    expect(await migrator.query(raw('select id from x_migrations'))).toEqual([]);

    // The line leads with a look at each, which changes nothing; the two repairs are its comment.
    const [looks = '', repairs = ''] = refusal.fix.split('   # ');
    expect(handed(looks)).toContain('\\sf public.at_least(numeric,integer)');
    expect(handed(looks)).toContain('\\d+ public.kept');
    for (const statement of handed(looks))
      if (!statement.startsWith('\\')) await run(server, statement);
    const [keep = '', drop = ''] = handed(repairs);
    const statements = (list: string): readonly string[] => list.split('; ');
    const table = statements(keep).find((each) => each.includes('public.kept')) ?? '';
    expect(table).toBe(`alter table public.kept owner to "${database.owner}"`);
    const mine = (each: string): boolean => /mood|kept/i.test(each);
    await run(server, ...statements(keep).filter(mine));
    await run(app, ...statements(drop).filter((each) => !mine(each)));

    await upgrade(next);
    expect(await migrator.query(raw('select * from seen'))).toEqual([]);
    expect(await creators()).toEqual([]);
  });

  test('it looks on a schema that is locked already, and at a role the login is a member of', async () => {
    await ownSchema();
    await run(app, `create function leftover() returns int language sql as 'select 1'`);
    await run(server, 'revoke create on schema public from public');
    const next = generate([...base, ledger], recorded);
    await expect(upgrade(next)).rejects.toMatchObject({ code: 'X_DB_ROW_SECURITY_BYPASSED' });
    // The grants on a group, the login only in it: what the login owns is the serving role's too.
    await run(
      server,
      `revoke all on all tables in schema public from ${database.serving}`,
      `alter default privileges for role ${database.owner} in schema public revoke all on tables from ${database.serving}`,
      `grant insert on events to ${database.tool}`,
      `grant ${database.tool} to ${database.serving}`,
    );
    await expect(upgrade(next)).rejects.toMatchObject({ code: 'X_DB_ROW_SECURITY_BYPASSED' });
    await run(server, `revoke ${database.tool} from ${database.serving}`);
    await upgrade(next);
  });

  test('a role that may insert into some columns alone serves as well, for the migration and the doctor', async () => {
    await ownSchema();
    const { tool, serving } = database;
    await run(
      database.as(tool),
      `create function matches(a char, b char) returns boolean language sql as 'select true'`,
    );
    await run(migrator, `grant insert (id, at, kind, org_id) on events to ${tool}`);
    const refusal = {
      code: 'X_DB_ROW_SECURITY_BYPASSED',
      cause: expect.stringContaining(`"${tool}" owns function public.matches(character,character)`),
    };
    const next = generate([...base, ledger], recorded);
    await expect(upgrade(next)).rejects.toMatchObject(refusal);
    // As a login that is in the role asks.
    await run(server, `grant ${tool} to ${serving}`);
    await expect(assertServingRoleOwnsNothing(app)).rejects.toMatchObject(refusal);
    // No more than a column to read, and it is a role like any other.
    await run(
      migrator,
      `revoke insert (id, at, kind, org_id) on events from ${tool}`,
      `grant select (id) on events to ${tool}`,
    );
    await assertServingRoleOwnsNothing(app);
    await upgrade(next);
  });

  test('a table and a function of another tool`s role do not stop it', async () => {
    await ownSchema();
    const tool = database.as(database.tool);
    await run(
      tool,
      'create table reports (id int)',
      `create function sum_up() returns int language sql as 'select 1'`,
    );
    await upgrade(generate([...base, ledger], recorded));
    expect(await creators()).toEqual([]);
    await run(tool, 'insert into reports values (1)');
  });

  test('an empty database takes the first migration', async () => {
    await run(
      server,
      'drop schema public cascade',
      `create schema public authorization ${database.owner}`,
      'grant create, usage on schema public to public',
    );
    await upgrade(generate([...base, visits, ledger], { tables: [] }));
    expect(await creators()).toEqual([]);
  });

  test('without database.rowSecurity nothing about the schema is written', () => {
    const off = generate([...base, ledger], { ...recorded, tables: [] }, false);
    expect(scripts(off).filter(isLockdown)).toEqual([]);
  });
});

// Whose objects stop a migration that locks the schema down, and that `x doctor`, which asks as the
// serving role, comes to the same: a grant on some columns, a role the login is in, a schema of its
// path that it may only create in. On Postgres. Skips unless `TEST_DATABASE_URL`.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { DbClient } from './client';
import type { EntityDescriptionLike } from './entity-shape';
import { DbError } from './errors';
import { type GeneratedMigration, generateMigration } from './generate';
import type { SchemaDescription } from './introspect';
import { migrate } from './migrate';
import { openPartitionDatabase, type PartitionDatabase } from './partition-live-fixture';
import { run, securedEvents, securedMetrics } from './partition-security-fixture';
import { assertServingRoleOwnsNothing } from './row-security-role';
import { raw } from './sql';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;

const base = [securedEvents, securedMetrics];
const generate = (
  entities: readonly EntityDescriptionLike[],
  current: SchemaDescription,
): GeneratedMigration =>
  generateMigration({
    entities,
    current,
    name: 'next',
    rowSecurity: { enabled: true, tenants: [{ table: 'events', column: 'org_id' }] },
  });
/** What the fixture's own migration left: the policy on `events`, and no lockdown of the schema. */
const recorded = generate(base, { tables: [] }).snapshot;
const notes: EntityDescriptionLike = {
  ...securedMetrics,
  name: 'labels',
  table: 'labels',
  partition: undefined,
};
const next = generate([...base, notes], recorded);
const MATCHES = `create function matches(a char, b char) returns boolean language sql as 'select true'`;

describe.skipIf(!hasPostgres)('live · postgres · whose objects stop the lockdown', () => {
  let database: PartitionDatabase;
  let migrator: DbClient;
  let app: DbClient;
  let server: DbClient;

  // A server upgraded from Postgres 14: every role may create in `public`.
  beforeEach(async () => {
    database = await openPartitionDatabase(url ?? '');
    ({ migrator, app, server } = database);
    await run(
      server,
      'grant create on schema public to public',
      `alter schema public owner to ${database.owner}`,
    );
  });
  afterEach(() => database?.close());

  const upgrade = async (): Promise<void> => {
    const migrations = [next, ...(next.followUp === undefined ? [] : [next.followUp])];
    await migrate({ migrations, client: migrator, appVersion: 'test' });
  };
  const bothRefuse = async (what: string): Promise<void> => {
    const refusal = { code: 'X_DB_ROW_SECURITY_BYPASSED', cause: expect.stringContaining(what) };
    await expect(upgrade()).rejects.toMatchObject(refusal);
    await expect(assertServingRoleOwnsNothing(app)).rejects.toMatchObject(refusal);
  };
  const neitherRefuses = async (): Promise<void> => {
    await assertServingRoleOwnsNothing(app);
    await upgrade();
  };

  test('one the serving login may act as stops it, whatever that role may do itself', async () => {
    const { tool, serving } = database;
    await run(database.as(tool), MATCHES);
    for (const how of ['', ' with inherit true, set false', ' with inherit false, set true']) {
      await run(server, `grant ${tool} to ${serving}${how}`);
      await bothRefuse(`"${tool}" owns function public.matches(character,character)`);
      await run(server, `revoke ${tool} from ${serving}`);
    }
    // What Postgres 16 gives whoever creates a role: to hand it on, and not to act as it.
    await run(server, `grant ${tool} to ${serving} with admin true, inherit false, set false`);
    await neitherRefuses();
  });

  // Postgres asks each of the two alone: the login has no right of the owner's, and may not become it.
  test('one whose rights the serving login has only after a set role to another stops it', async () => {
    const { tool, serving } = database;
    const between = `${tool}_between`;
    await run(database.as(tool), MATCHES);
    await run(server, `create role ${between}`);
    try {
      await run(server, `grant ${tool} to ${between} with inherit true, set false`);
      await run(server, `grant ${between} to ${serving} with inherit false, set true`);
      await bothRefuse(`"${tool}" owns function public.matches(character,character)`);
      // In reach of a role it may not become, and whose rights it has not.
      await run(server, `grant ${between} to ${serving} with admin true, inherit false, set false`);
      await neitherRefuses();
    } finally {
      await run(server, `drop role ${between}`);
    }
  });

  // An owner may create whatever is revoked, and in no grant is it said.
  test('a schema that the serving role owns stops it, with nothing in it yet', async () => {
    const { owner, name, serving } = database;
    await run(server, `alter schema public owner to ${serving}`);
    await run(server, `grant create on schema public to ${owner}`);
    await bothRefuse(`"${serving}" owns schema public`);
    // As the owner of the database, which has it from Postgres 15 on.
    await run(server, 'alter schema public owner to pg_database_owner');
    await neitherRefuses();
    await run(server, `alter database ${name} owner to ${serving}`);
    const refusal = await assertServingRoleOwnsNothing(app).catch((error: unknown) => error);
    if (!(refusal instanceof DbError)) return expect.unreachable('it was not refused');
    expect(refusal.cause).toContain('"pg_database_owner" owns schema public');
    // Nobody is told to drop the schema the app lives in.
    expect(refusal.fix).toStartWith(`psql "$DATABASE_URL" -c '\\dn+ public'   # shows each.`);
    expect(refusal.fix).not.toContain('drop schema');
    await run(server, `alter schema public owner to ${owner}`);
    await assertServingRoleOwnsNothing(app);
  });

  test('one that may insert into some columns alone serves as well', async () => {
    const { tool, serving } = database;
    await run(database.as(tool), MATCHES);
    await run(migrator, `grant insert (id, at, kind, org_id) on events to ${tool}`);
    await expect(upgrade()).rejects.toMatchObject({
      cause: expect.stringContaining(`"${tool}" owns function public.matches`),
    });
    // As a login that is in the role asks.
    await run(server, `grant ${tool} to ${serving}`);
    await bothRefuse(`"${tool}" owns function public.matches(character,character)`);
    // No more than a column to read, and it is a role like any other.
    await run(server, `revoke ${tool} from ${serving}`);
    await run(
      migrator,
      `revoke insert (id, at, kind, org_id) on events from ${tool}`,
      `grant select (id) on events to ${tool}`,
    );
    await neitherRefuses();
  });

  test('while PUBLIC may insert into a table under a policy every login serves: refused, with the revoke', async () => {
    const { tool } = database;
    await run(database.as(tool), MATCHES);
    await run(migrator, 'create table x_kept (id int)');
    for (const [grant, table] of [
      ['insert', 'events'],
      ['insert (id)', 'events'],
      ['insert', 'x_kept'],
    ] as const) {
      await run(migrator, `grant ${grant} on ${table} to public`);
      await bothRefuse(`every role of the server may insert into public.${table}`);
      const refusal = await assertServingRoleOwnsNothing(app).catch((error: unknown) => error);
      const line = /^psql "\$DATABASE_URL" -c '([^']+)'/.exec(
        refusal instanceof DbError ? refusal.fix : '',
      )?.[1];
      expect(line).toBe(`revoke insert on public.${table} from public`);
      await run(migrator, line ?? '');
    }
    // One that no policy is on says nothing of who serves.
    await run(migrator, 'grant insert on metrics to public');
    await neitherRefuses();
  });

  // Its login may not use the schema the ledger is in, and whoever asks as a superuser has seen it.
  test('who migrates is told by whoever knows it, and not guessed from a table under a policy', async () => {
    const { tool, serving, owner } = database;
    await run(
      database.as(tool),
      `create function shared() returns int language sql as 'select 1'`,
      'create table reports (id int)',
      'alter table reports enable row level security',
    );
    await run(server, `grant ${tool} to ${serving}`);
    await assertServingRoleOwnsNothing(app);
    const [migrates] = await server.query<{ oid: string }>(
      raw(`select oid::text as oid from pg_roles where rolname = '${owner}'`),
    );
    await expect(assertServingRoleOwnsNothing(app, migrates?.oid)).rejects.toMatchObject({
      cause: expect.stringContaining(`"${tool}" owns function public.shared()`),
      fix: expect.stringContaining(`owner to "${owner}"`),
    });
  });

  test('one that has a table under a policy of its own too is not taken for the migrator', async () => {
    const { tool, serving } = database;
    await run(
      database.as(tool),
      `create function shared() returns int language sql as 'select 1'`,
      'create table reports (id int)',
      'alter table reports enable row level security',
    );
    await run(migrator, `create table x_migrations (id text primary key)`);
    await run(server, `grant ${tool} to ${serving}`);
    await expect(assertServingRoleOwnsNothing(app)).rejects.toMatchObject({
      cause: expect.stringContaining(`"${tool}" owns function public.shared()`),
    });
    // The role that migrates owns them all, and being in it is another finding.
    await run(server, `revoke ${tool} from ${serving}`, `grant ${database.owner} to ${serving}`);
    await assertServingRoleOwnsNothing(app);
  });

  // CREATE needs no USAGE, and `current_schemas` leaves such a schema out.
  test('what the serving role made in a schema of its path that it may not use is named', async () => {
    await run(
      server,
      'create schema "A""way"',
      `grant create on schema "A""way" to ${database.serving}`,
    );
    await run(
      app,
      `create function "A""way".mine() returns int language sql as 'select 1'`,
      'set search_path = "$user", public, "A""way"',
    );
    await expect(assertServingRoleOwnsNothing(app)).rejects.toMatchObject({
      cause: expect.stringContaining('owns function "A""way".mine()'),
    });
    await run(app, 'set search_path = public');
    await assertServingRoleOwnsNothing(app);
  });
});

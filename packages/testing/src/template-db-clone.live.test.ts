// Whose a worker's database is (#1962). An acquire drops what a crashed run left under its worker's
// name, sessions and all, so it has to know that the framework made it: a name proves nothing, and
// the test Postgres may be one somebody works on. And that a worker reaches its own at all (#1961).

import { expect } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import { urlForUser } from '@ultimat3/db/url-target';
import { databaseNameFor } from './template-db';
import { urlFor } from './template-db-connect';
import type { TemplateServer } from './template-db-server-fixture';
import {
  acquire,
  adminUrl,
  CURRENT,
  connectThrough,
  live,
  onServer,
} from './template-db-server-fixture';
import { liveTest } from './test-types';

/** A template of this run and the name worker 1's clone of it has; both are gone at the end. */
function names(server: TemplateServer): readonly [template: string, clone: string] {
  const [template] = server.family(CURRENT) as [string];
  return [template, server.own(databaseNameFor(template, 1))];
}

/** A database called `name` that no acquire made. */
async function madeByHand(server: TemplateServer, name: string): Promise<void> {
  const made = server.own(probeDatabaseName('x_clone_hand'));
  await server.sql.unsafe(`create database "${made}"`);
  await server.sql.unsafe(`alter database "${made}" rename to "${name}"`);
}

/** Somebody's own database, a session of theirs open on it. */
async function theirs(server: TemplateServer, name: string): Promise<Bun.SQL> {
  await madeByHand(server, name);
  const sql = new Bun.SQL(urlFor(adminUrl, name), { max: 1 });
  await sql.unsafe(`create table kept as select 'theirs' as whose`);
  return sql;
}

const refusal = async (run: Promise<unknown>): Promise<{ code: string; fix: string }> =>
  run.then(
    () => ({ code: 'nothing was refused', fix: '' }),
    (error: { code: string; fix: string }) => error,
  );

liveTest(
  'a database that merely has a worker’s name is refused, with its rows and its sessions',
  () =>
    onServer(async (server) => {
      const [template, name] = names(server);
      const session = await theirs(server, name);
      try {
        const { code, fix } = await refusal(acquire(template));
        expect(code).toBe('X_TEST_DB_NOT_OURS');
        expect(fix).toContain(name);
        // On the session that was open all along: a forced drop would have ended it.
        expect([...(await session`select whose from kept`)]).toEqual([{ whose: 'theirs' }]);
      } finally {
        await session.close();
      }
    }),
  live,
);

liveTest(
  'a release leaves a database that took the clone’s name meanwhile',
  () =>
    onServer(async (server) => {
      const [template, name] = names(server);
      const db = await acquire(template);
      await server.sql.unsafe(`drop database "${name}"`);
      const session = await theirs(server, name);
      try {
        expect((await refusal(db.drop())).code).toBe('X_TEST_DB_NOT_OURS');
        expect([...(await session`select whose from kept`)]).toEqual([{ whose: 'theirs' }]);
      } finally {
        await session.close();
      }
    }),
  live,
);

liveTest(
  'a clone a killed run left is replaced, whoever is still connected to it',
  () =>
    onServer(async (server) => {
      const [template, name] = names(server);
      const left = new Bun.SQL((await acquire(template)).url, { max: 1 });
      await left.unsafe('create table of_that_run (id int)');
      const oid = await server.oidOf(name);
      const db = await acquire(template);
      await left.close();
      expect(await server.oidOf(name)).not.toBe(oid);
      await db.drop();
      expect(await server.has(name)).toBe(false);
    }),
  live,
);

liveTest(
  'a run killed before it marked its clone blocks no later one: nobody could have been in there',
  () =>
    onServer(async (server) => {
      const [template, name] = names(server);
      const connect = connectThrough((statement, sql) =>
        sql.unsafe(statement.includes('COMMENT ON DATABASE') ? 'select 1/0' : statement),
      );
      expect((await refusal(acquire(template, { connect }))).code).toBe('X_TEST_DB_UNAVAILABLE');
      const visitor = new Bun.SQL(urlFor(adminUrl, name), { max: 1 });
      expect(await visitor`select 1`.catch((error: Error) => error.message)).toContain(
        'not currently accepting connections',
      );
      await visitor.close();
      const db = await acquire(template);
      expect(await server.markOf(name)).toStartWith('ultimate:test-clone:');
      await db.drop();
    }),
  live,
);

liveTest(
  'a mark is of one database: a copy that carries it is refused',
  () =>
    onServer(async (server) => {
      const [template, name] = names(server);
      const first = await acquire(template);
      const mark = (await server.markOf(name)) ?? '';
      await first.drop();
      await madeByHand(server, name);
      await server.comment(name, mark);
      expect((await refusal(acquire(template))).code).toBe('X_TEST_DB_NOT_OURS');
      expect(await server.has(name)).toBe(true);
    }),
  live,
);

liveTest(
  'a mark is of one name: a clone renamed to another worker’s is refused',
  () =>
    onServer(async (server) => {
      const [template, name] = names(server);
      const renamed = server.own(databaseNameFor(template, 2));
      await acquire(template);
      await server.sql.unsafe(`alter database "${name}" rename to "${renamed}"`);
      expect((await refusal(acquire(template, { worker: 2 }))).code).toBe('X_TEST_DB_NOT_OURS');
      expect(await server.has(renamed)).toBe(true);
    }),
  live,
);

liveTest(
  'a database somebody closed to connections is no clone that was never opened',
  () =>
    onServer(async (server) => {
      const [template, name] = names(server);
      await madeByHand(server, name);
      await server.sql.unsafe(`alter database "${name}" allow_connections false`);
      expect((await refusal(acquire(template))).code).toBe('X_TEST_DB_NOT_OURS');
      expect(await server.has(name)).toBe(true);
    }),
  live,
);

// The server's identity is part of the mark, and reading it is a right a role may lack.
liveTest(
  'a role that may not read the server’s identity marks its clone all the same, and replaces it',
  () =>
    onServer(async (server) => {
      const [template, name] = names(server);
      const role = server.own(probeDatabaseName('x_clone_role'));
      // Rights on a function are one database's own, so this one is where they are taken away.
      await server.sql.unsafe(`create database "${role}"`);
      const inside = new Bun.SQL(urlFor(adminUrl, role), { max: 1 });
      await inside.unsafe('revoke execute on function pg_control_system() from public');
      await inside.close();
      await server.sql.unsafe(`create role "${role}" login createdb password '${role}'`);
      const admin = urlForUser(urlFor(adminUrl, role), role, role);
      try {
        await acquire(template, { admin });
        expect(await server.markOf(name)).toStartWith('ultimate:test-clone:unknown:');
        await (await acquire(template, { admin })).drop();
        expect(await server.has(name)).toBe(false);
      } finally {
        await server.sql.unsafe(`drop database if exists "${name}" with (force)`);
        await server.sql.unsafe(`drop database if exists "${template}" with (force)`);
        await server.sql.unsafe(`drop role "${role}"`);
      }
    }),
  live,
);

for (const parameter of ['dbname', 'database']) {
  liveTest(
    `?${parameter}= in the admin URL leaves each worker, and the migration, in its own database`,
    () =>
      onServer(async (server) => {
        const [template] = names(server);
        const own = [1, 2].map((worker) => server.own(databaseNameFor(template, worker)));
        const admin = new URL(adminUrl);
        admin.searchParams.set(parameter, 'postgres');
        const reached = async (worker: number) => {
          const db = await acquire(template, { worker, admin: admin.href });
          const sql = new Bun.SQL(db.url, { max: 1 });
          const [row] = await sql`select current_database()::text as name,
            to_regclass('migrated') is not null as migrated`;
          await sql.close();
          return { ...row };
        };
        expect([await reached(1), await reached(2)]).toEqual(
          own.map((name) => ({ name, migrated: true })),
        );
      }),
    live,
  );
}

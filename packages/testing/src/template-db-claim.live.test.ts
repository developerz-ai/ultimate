// An acquire and a sweep of the same template at once (#1886): whoever is second finds the name free
// or the template in use, never half a database. A sweep takes the template away in one statement and
// drops it under another name, so what is asked here is every point an acquire can arrive at.

import { expect } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import type { SqlRunner } from './template-db';
import { lockSql, urlFor } from './template-db';
import { connectSql } from './template-db-connect';
import type { TemplateServer } from './template-db-server-fixture';
import {
  acquire,
  adminUrl,
  beforeTakeOf,
  CURRENT,
  connectThrough,
  inTime,
  live,
  OLD,
  onServer,
  use,
} from './template-db-server-fixture';
import { liveTest } from './test-types';

type Gate = ReturnType<typeof Promise.withResolvers<void>>;

const causeOf = (thrown: unknown): string => String((thrown as { cause?: unknown }).cause);

/** The same server through a second admin database, as a shell with only DATABASE_URL reaches it. */
async function secondAdmin(server: TemplateServer): Promise<string> {
  const ELSEWHERE = probeDatabaseName('x_sweep_admin');
  await server.sql.unsafe(`create database "${ELSEWHERE}"`);
  return urlFor(adminUrl, server.own(ELSEWHERE));
}

liveTest(
  'a drop cut off in the server harms no later acquire of that name, and is finished by a later sweep',
  () =>
    onServer(async (server) => {
      const [old, current] = server.family(OLD, CURRENT) as [string, string];
      await use(old);
      await server.usedAgo(old, 48);
      const oid = await server.oidOf(old);
      // What Postgres leaves when a DROP is cancelled past its point of no return.
      const connect = connectThrough(async (statement, sql) => {
        const target = /^DROP DATABASE IF EXISTS "([^"]+)"$/.exec(statement)?.[1];
        if (target === undefined) return sql.unsafe(statement);
        await sql`update pg_database set datconnlimit = -2 where datname = ${target}`;
        return sql.unsafe('select 1/0');
      });
      await use(current, { connect });
      const cutOff = server.sql`select oid::text as oid from pg_database where datconnlimit = -2 and oid = ${oid}::oid`;
      expect([...(await cutOff)]).toEqual([{ oid }]);

      await use(old);
      expect(await server.oidOf(old)).not.toBe(oid);
      await server.usedAgo(current, 1);
      await use(current);
      const [left] =
        await server.sql`select count(*)::int as n from pg_database where oid = ${oid}::oid`;
      expect(left.n).toBe(0);
    }),
  live,
);

liveTest(
  'a template somebody else half dropped is built again, and never marked as in use before that',
  () =>
    onServer(async (server) => {
      const [name] = server.family(OLD) as [string];
      await use(name);
      const oid = await server.oidOf(name);
      await server.sql`update pg_database set datconnlimit = -2 where datname = ${name}`;
      const done: string[] = [];
      const connect = connectThrough((statement, sql) => {
        if (statement.includes(`"${name}"`)) done.push(statement.split(' ', 1)[0] ?? '');
        return sql.unsafe(statement);
      });
      const db = await acquire(name, { connect });
      const clone = new Bun.SQL(db.url, { max: 1 });
      try {
        // Tried, dropped, made, and only then marked; the last is the clone.
        expect(done).toEqual(['CREATE', 'DROP', 'CREATE', 'COMMENT', 'CREATE']);
        expect([...(await clone`select count(*)::int as n from migrated`)]).toEqual([{ n: 0 }]);
      } finally {
        await clone.close();
        await db.drop();
      }
      expect(await server.oidOf(name)).not.toBe(oid);
    }),
  live,
);

liveTest(
  'an acquire through another admin database that began after the look keeps its template',
  () =>
    onServer(async (server) => {
      const [old, current] = server.family(OLD, CURRENT) as [string, string];
      const admin = await secondAdmin(server);
      await use(old);
      await server.usedAgo(old, 48);
      const oid = await server.oidOf(old);
      const [looked, begun, swept] = [0, 1, 2].map(() => Promise.withResolvers<void>()) as [
        Gate,
        Gate,
        Gate,
      ];
      // The sweep has looked, found nobody, and is about to try the template's lock: its own
      // database's, which the acquire does not hold.
      const sweeper = use(current, {
        connect: connectThrough(
          (statement, sql) => sql.unsafe(statement),
          async (query) => {
            if (!query.includes('pg_try_advisory_lock') || !query.includes(old)) return;
            looked.resolve();
            await begun.promise;
          },
        ),
      }).finally(() => swept.resolve());
      await Promise.race([looked.promise, sweeper]);
      const acquirer = use(old, {
        admin,
        connect: connectThrough(async (statement, sql) => {
          try {
            await sql.unsafe(statement);
          } finally {
            if (statement.includes(`"${old}" TEMPLATE template0`)) {
              begun.resolve();
              await swept.promise;
            }
          }
        }),
      });
      const settled = await Promise.allSettled([sweeper, acquirer]);
      expect(
        settled.map((one) => (one.status === 'rejected' ? causeOf(one.reason) : 'green')),
      ).toEqual(['green', 'green']);
      expect(await server.oidOf(old)).toBe(oid);
    }),
  live,
);

liveTest(
  'one that arrives while the sweep is taking it waits that moment out, and builds it again',
  () =>
    onServer(async (server) => {
      const [old] = server.family(OLD) as [string];
      const admin = await secondAdmin(server);
      await use(old);
      const oid = await server.oidOf(old);
      // The sweep's one statement, held open under the lock it takes for it: the acquire has the
      // same lock of another database, and would still see the name taken.
      const sweep = new Bun.SQL(adminUrl, { max: 1 });
      await sweep.unsafe(lockSql(old));
      await sweep.unsafe('begin');
      await sweep.unsafe(`alter database "${old}" rename to "ultimate_dropped_template_${oid}"`);
      const acquirer = use(old, { admin }).then(
        () => 'green',
        (thrown: unknown) => causeOf(thrown),
      );
      const seen = await server.inLine(acquirer, old);
      await sweep.unsafe('commit');
      await sweep.close();
      expect(seen).toBe('waiting');
      expect(await acquirer).toBe('green');
      expect(await server.oidOf(old)).not.toBe(oid);
    }),
  live,
);

/** Holds the template's lock as a run does, through `admin`; closing it lets go. */
async function holder(admin: string, template: string): Promise<Bun.SQL> {
  const run = new Bun.SQL(admin, { max: 1 });
  await run.unsafe(lockSql(template));
  return run;
}

liveTest(
  'runs through two admin databases take turns: who came first is served first',
  () =>
    onServer(async (server) => {
      const [name] = server.family(OLD) as [string];
      const other = await secondAdmin(server);
      await use(name);
      const running = await holder(adminUrl, name);
      const served: string[] = [];
      const come = (who: string, worker: number, admin: string): Promise<void> =>
        use(name, {
          worker,
          admin,
          migrate: async () => {
            served.push(who);
          },
        });
      const first = come('the other database', 1, other);
      const one = await server.inLine(first, name);
      const second = come('the same database', 2, adminUrl);
      const two = await server.inLine(second, name, 2);
      await running.close();
      await Promise.all([first, second]);
      expect([one, two]).toEqual(['waiting', 'waiting']);
      expect(served).toEqual(['the other database', 'the same database']);
    }),
  live,
);

liveTest(
  'the wait for a run that never lets go ends, and says who holds the template',
  () =>
    onServer(async (server) => {
      const [name] = server.family(OLD) as [string];
      const other = await secondAdmin(server);
      for (const admin of [adminUrl, other]) {
        const frozen = await holder(adminUrl, name);
        const [{ pid }] = await frozen`select pg_backend_pid() as pid`;
        const ended = acquire(name, { admin, lockWaitMs: 300 }).then(
          () => ({ cause: 'acquired', fix: '' }),
          (thrown: { cause: string; fix: string }) => thrown,
        );
        const end = await inTime(ended, { cause: 'waiting', fix: '' });
        await frozen.close();
        await ended;
        expect(end.cause).toContain(`pid ${pid}`);
        expect(end.fix).toContain(`pg_terminate_backend(${pid})`);
      }
    }),
  live,
);

liveTest(
  'a run of 33.2.0 through the same database is waited for: it holds the lock of that one alone',
  () =>
    onServer(async (server) => {
      const [name] = server.family(OLD) as [string];
      const other = await secondAdmin(server);
      await use(name);
      const older = await holder(other, name);
      const run = use(name, { admin: other }).then(() => 'through');
      const seen = await server.inLine(run, name);
      await older.close();
      expect(seen).toBe('waiting');
      expect(await run).toBe('through');
    }),
  live,
);

liveTest(
  'a run of 33.2.0 through another database that began after the last look keeps its template',
  () =>
    onServer(async (server) => {
      const [old, current] = server.family(OLD, CURRENT) as [string, string];
      const other = await secondAdmin(server);
      await use(old);
      await server.usedAgo(old, 48);
      const begun: Bun.SQL[] = [];
      const connect = beforeTakeOf(old, async () => {
        begun.push(await holder(other, old));
      });
      await use(current, { connect });
      expect([begun.length, await server.has(old)]).toEqual([1, true]);
      for (const older of begun) await older.close();
    }),
  live,
);

liveTest(
  'a role that may not open the database postgres has the lock of its own, as before',
  () =>
    onServer(async (server) => {
      const [name] = server.family(OLD) as [string];
      const other = await secondAdmin(server);
      const refusing = (url: string): SqlRunner => {
        if (new URL(url).pathname !== '/postgres') return connectSql(url);
        const refuse = () => Promise.reject({ errno: '42501' });
        return { exec: refuse, query: refuse, close: async () => undefined };
      };
      await use(name, { admin: other, connect: refusing });
      expect(await server.markOf(name)).toContain(name);
    }),
  live,
);

liveTest(
  'one whose lock a run holds stays, whichever admin database that run came through',
  () =>
    onServer(async (server) => {
      const [old, current] = server.family(OLD, CURRENT) as [string, string];
      await use(old);
      // Between two connections of its migration a run shows no session on the template: its lock
      // is all there is to see, and an advisory lock is the admin database's own.
      for (const admin of [adminUrl, await secondAdmin(server)]) {
        await server.usedAgo(old, 48);
        const run = new Bun.SQL(admin, { max: 1 });
        try {
          await run.unsafe(lockSql(old));
          await use(current);
          expect(await server.has(old), `held through ${new URL(admin).pathname}`).toBe(true);
          await server.usedAgo(current, 1);
        } finally {
          await run.close();
        }
      }
      await use(current);
      expect(await server.has(old)).toBe(false);
    }),
  live,
);

liveTest(
  'a run longer than the limit keeps its clone, and its next acquire builds the template again',
  () =>
    onServer(async (server) => {
      const [longRun, current] = server.family(OLD, CURRENT) as [string, string];
      const db = await acquire(longRun);
      const session = new Bun.SQL(db.url, { max: 1 });
      try {
        await session`insert into migrated values (7)`;
        await server.usedAgo(longRun, 5);
        await use(current);
        expect(await server.has(longRun)).toBe(false);
        expect([...(await session`select id from migrated`)]).toEqual([{ id: 7 }]);
      } finally {
        await session.close();
        await db.drop();
      }
      const again = await acquire(longRun, { worker: 2 });
      const fresh = new Bun.SQL(again.url, { max: 1 });
      try {
        expect([...(await fresh`select count(*)::int as n from migrated`)]).toEqual([{ n: 0 }]);
      } finally {
        await fresh.close();
        await again.drop();
      }
    }),
  live,
);

liveTest(
  'acquires through two admin databases while sweeps take the template: every one is green',
  () =>
    onServer(async (server) => {
      const [contested, current] = server.family(OLD, CURRENT) as [string, string];
      const admin = await secondAdmin(server);
      const refused: string[] = [];
      const seen = new Set<string>();
      await use(contested);
      for (let round = 0; round < 25; round += 1) {
        seen.add((await server.oidOf(contested)) ?? '');
        await server.usedAgo(contested, 48);
        if (round > 0) await server.usedAgo(current, 1);
        // Somewhere in the sweep's course, each round at another point of it, the same in every run.
        const during = async (worker: number, through: string): Promise<void> => {
          await server.sql`select pg_sleep(${((round * 7 + worker * 5) % 25) * 0.006})`;
          await use(contested, { worker, admin: through });
        };
        const settled = await Promise.allSettled([
          use(current, { worker: 3 }),
          during(1, adminUrl),
          during(2, admin),
          during(4, admin),
        ]);
        for (const one of settled) if (one.status === 'rejected') refused.push(causeOf(one.reason));
      }
      expect(refused).toEqual([]);
      // Not vacuous: the template was taken and built again on the way.
      expect(seen.size).toBeGreaterThan(1);
    }),
  { ...live, timeoutMs: 120_000 },
);

liveTest(
  'two names that differ past the 63 bytes Postgres keeps are two templates',
  () =>
    onServer(async (server) => {
      const stem = `${probeDatabaseName('x_sweep_long').slice(0, -9)}_${'long'.repeat(10)}`;
      const names = [OLD, CURRENT].map((hash) => `${stem}_${hash}`);
      const tables: string[][] = [];
      try {
        for (const [index, name] of names.entries()) {
          const db = await acquire(name, {
            migrate: async (url) => {
              const sql = new Bun.SQL(url, { max: 1 });
              await sql.unsafe(`create table if not exists set_${index} (id int)`);
              await sql.close();
            },
          });
          const clone = new Bun.SQL(db.url, { max: 1 });
          const rows = await clone`select relname from pg_class where relname like 'set\\_%'`;
          tables.push(rows.map((row: { relname: string }) => row.relname));
          await clone.close();
          await db.drop();
        }
        expect(tables).toEqual([['set_0'], ['set_1']]);
      } finally {
        const made =
          await server.sql`select datname from pg_database where starts_with(datname, ${stem.slice(0, 40)})`;
        for (const { datname } of made) server.own(datname);
      }
    }),
  live,
);

// #1886: an app that names its template after its migrations left one behind per migration set, until
// the test Postgres ran out of shared memory. The first acquire of a run now drops the old ones of
// its own family — and only those: this deletes databases, so most of what is here must stay.

import { expect } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import { urlFor } from './template-db';
import {
  adminUrl,
  beforeTakeOf,
  CURRENT,
  connectThrough,
  inTime,
  live,
  OLD,
  OTHER,
  onServer,
  takesAway,
  use,
} from './template-db-server-fixture';
import { liveTest } from './test-types';

liveTest(
  'a template unused for hours is dropped by the next acquire of its family, the current one stays',
  () =>
    onServer(async (server) => {
      const [old, current] = server.family(OLD, CURRENT) as [string, string];
      await use(old);
      await use(current);
      expect([await server.has(old), await server.has(current)]).toEqual([true, true]);

      await server.usedAgo(old, 5);
      await server.usedAgo(current, 5);
      await use(current);

      expect([await server.has(old), await server.has(current)]).toEqual([false, true]);
    }),
  live,
);

liveTest(
  'the acquire that creates a template looks for old ones; the other workers of that run do not',
  () =>
    onServer(async (server) => {
      const [old, current] = server.family(OLD, CURRENT) as [string, string];
      await use(old);
      let looks = 0;
      const connect = (url: string) => {
        const runner = connectThrough((statement, sql) => sql.unsafe(statement))(url);
        return {
          ...runner,
          query: async (statement: string) => {
            // The look for who is in this worker's own name reads the sessions too (`ownerOfSql`).
            const forOld =
              statement.includes('pg_stat_activity') && !statement.includes('test_owner');
            if (forOld) looks += 1;
            return (await runner.query?.(statement)) ?? [];
          },
        };
      };
      await use(current, { connect });
      expect(looks).toBeGreaterThan(0);
      looks = 0;
      await server.usedAgo(old, 48);
      await use(current, { connect, worker: 2 });
      expect([looks, await server.has(old)]).toEqual([0, true]);
    }),
  live,
);

liveTest(
  'one used within the limit stays, and using a template is what keeps it',
  () =>
    onServer(async (server) => {
      const [recent, kept, current] = server.family(OLD, OTHER, CURRENT) as [
        string,
        string,
        string,
      ];
      for (const name of [recent, kept]) await use(name);
      await server.usedAgo(recent, 3);
      await server.usedAgo(kept, 5);
      await use(kept);
      await use(current);
      expect([await server.has(recent), await server.has(kept)]).toEqual([true, true]);
    }),
  live,
);

liveTest(
  'one with an open connection stays, and the connection with it',
  () =>
    onServer(async (server) => {
      const [old, current] = server.family(OLD, CURRENT) as [string, string];
      await use(old);
      await server.usedAgo(old, 48);
      const reader = new Bun.SQL(urlFor(adminUrl, old), { max: 1 });
      try {
        await reader`select 1`;
        let asked = 0;
        const connect = beforeTakeOf(old, async () => {
          asked += 1;
        });
        await use(current, { connect });
        // Not even asked for: Postgres takes 5 s to refuse, and a test's setup would wait on it.
        expect(asked).toBe(0);
        expect(await server.has(old)).toBe(true);
        expect([...(await reader`select count(*)::int as n from migrated`)]).toEqual([{ n: 0 }]);
      } finally {
        await reader.close();
      }
    }),
  live,
);

liveTest(
  'a connection that arrives after the last look wins: Postgres refuses, the acquire is green',
  () =>
    onServer(async (server) => {
      const [old, current] = server.family(OLD, CURRENT) as [string, string];
      await use(old);
      await server.usedAgo(old, 48);
      const late = new Bun.SQL(urlFor(adminUrl, old), { max: 1 });
      let arrived = 0;
      try {
        const connect = beforeTakeOf(old, async () => {
          arrived += 1;
          await late`select 1`;
        });
        await use(current, { connect });
        expect(arrived).toBe(1);
        expect(await server.has(old)).toBe(true);
        expect([...(await late`select 1 as here`)]).toEqual([{ here: 1 }]);
      } finally {
        await late.close();
      }
    }),
  live,
);

liveTest(
  'one that somebody wrote on, or used, after the last look stays, with what they wrote',
  () =>
    onServer(async (server) => {
      const [written, used, current] = server.family(OLD, OTHER, CURRENT) as [
        string,
        string,
        string,
      ];
      for (const name of [written, used]) await use(name);
      for (const name of [written, used]) await server.usedAgo(name, 48);
      const late = connectThrough(async (statement, sql) => {
        if (takesAway(statement, written)) await server.comment(written, 'mine now');
        if (takesAway(statement, used)) await server.usedAgo(used, 0);
        return sql.unsafe(statement);
      });
      // Twice: the first refusal ends a sweep, and each run meets one of the two.
      await use(current, { connect: late });
      await server.usedAgo(current, 1);
      await use(current, { connect: late });
      expect([await server.markOf(written), await server.has(used)]).toEqual(['mine now', true]);
    }),
  live,
);

liveTest(
  'one that was made a template of the server after the last look keeps its name',
  () =>
    onServer(async (server) => {
      const [kept, current] = server.family(OLD, CURRENT) as [string, string];
      await use(kept);
      await server.usedAgo(kept, 48);
      const connect = beforeTakeOf(kept, async () => {
        await server.sql.unsafe(`alter database "${kept}" is_template true`);
      });
      await use(current, { connect });
      const there = await server.has(kept);
      const oid = await server.oidOf(kept);
      if (oid !== undefined) await server.sql.unsafe(`alter database "${kept}" is_template false`);
      expect(there).toBe(true);
    }),
  live,
);

liveTest(
  'a template somebody has locked holds no acquire up, whenever they took the lock, and stays theirs',
  () =>
    onServer(async (server) => {
      const [old, current] = server.family(OLD, CURRENT) as [string, string];
      await use(old);
      for (const when of ['before the look', 'after it'] as const) {
        await server.usedAgo(old, 48);
        const theirs = new Bun.SQL(adminUrl, { max: 1 });
        const lock = async (): Promise<void> => {
          await theirs.unsafe('begin');
          await theirs.unsafe(`comment on database "${old}" is 'mine now'`);
        };
        if (when === 'before the look') await lock();
        let taken = 0;
        const connect = beforeTakeOf(old, async () => {
          taken += 1;
          if (when === 'after it') await lock();
        });
        const run = use(current, { connect }).then(() => 'returned');
        const first = await inTime(run, 'still waiting');
        await theirs.unsafe('commit');
        await Promise.all([run, theirs.close()]);
        expect([when, first, taken]).toEqual([when, 'returned', when === 'after it' ? 1 : 0]);
        expect(await server.markOf(old)).toBe('mine now');
        await server.usedAgo(current, 1);
      }
    }),
  live,
);

liveTest(
  'a database made by hand under a template name is never marked by using it, and never dropped',
  () =>
    onServer(async (server) => {
      const byHand = server.own(probeDatabaseName('x_sweep_hand'));
      await server.sql.unsafe(`create database "${byHand}"`);
      const [first, second] = [OLD, OTHER].map((hash) =>
        server.own(`${byHand.slice(0, -8)}${hash}`),
      ) as [string, string];
      await use(byHand);
      expect(await server.markOf(byHand)).toBeNull();
      await use(first);
      await use(second);
      expect(await server.has(byHand)).toBe(true);
    }),
  live,
);

liveTest(
  'a copy of a template under another name stays, its name rewritten in the mark as well',
  () =>
    onServer(async (server) => {
      const [template, current] = server.family(OLD, CURRENT) as [string, string];
      await use(template);
      await server.usedAgo(template, 48);
      // `pg_dump -C template | sed s/template/copy/g | psql`: a new database, and the comment with it.
      const renamed = server.own(template.replace(OLD, OTHER));
      const mark = (await server.markOf(template)) ?? '';
      const COPY_DB = probeDatabaseName('x_sweep_copy');
      await server.sql.unsafe(`create database "${COPY_DB}"`);
      await server.sql.unsafe(`alter database "${COPY_DB}" rename to "${renamed}"`);
      await server.comment(renamed, mark.replaceAll(template, renamed));

      await use(current);
      expect([await server.has(template), await server.has(renamed)]).toEqual([false, true]);
    }),
  live,
);

liveTest(
  'a name and a mark that do not say the same thing prove nothing',
  () =>
    onServer(async (server) => {
      const hashes = ['a1c2b3d4', 'b1c2b3d4', 'c1c2b3d4', 'd1c2b3d4', 'e1c2b3d4', 'f1c2b3d4'];
      const names = server.family(...hashes, CURRENT);
      const current = names.at(-1) as string;
      const [renamed, foreign, elsewhere, future, noDate, other] = names as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      const kept = names.slice(0, -1);
      for (const name of kept) await use(name);
      // A template somebody renamed and kept: the mark came along, naming the old database.
      await server.usedAgo(renamed, 48, { name: 'another_a1c2b3d4' });
      // Somebody's own comment, and one that only starts like ours.
      await server.comment(foreign, 'keep: the demo data');
      await server.comment(other, 'ultimate:test-template:keep');
      // Every fresh server gives its first database the same oid, and a dump keeps the comment: a
      // template of another server, restored here as the first of this one, matches in all but this.
      await server.usedAgo(elsewhere, 48, { server: '7000000000000000001' });
      // A clock that was wrong when it was written, and a date nobody can read.
      await server.usedAgo(future, -48);
      await server.usedAgo(noDate, 48, { used: 'yesterday' });

      await use(current);

      for (const name of kept) expect(await server.has(name), name).toBe(true);
    }),
  live,
);

liveTest(
  'one another role owns is passed over, and does not keep this role from its own',
  () =>
    onServer(async (server) => {
      const [theirs, mine, current] = server.family(OLD, OTHER, CURRENT) as [
        string,
        string,
        string,
      ];
      const role = probeDatabaseName('x_sweep_role');
      await server.sql.unsafe(`create role "${role}" login createdb password 'x'`);
      const asRole = new URL(adminUrl);
      asRole.username = role;
      asRole.password = 'x';
      const admin = asRole.toString();
      try {
        await use(theirs);
        await use(mine, { admin });
        for (const name of [theirs, mine]) await server.usedAgo(name, 48);
        await use(current, { admin });
        expect([await server.has(theirs), await server.has(mine)]).toEqual([true, false]);
      } finally {
        for (const name of [mine, current]) {
          await server.sql.unsafe(`drop database if exists "${name}" with (force)`);
        }
        await server.sql.unsafe(`drop role "${role}"`);
      }
    }),
  live,
);

liveTest(
  'another family stays: another app, or a suite of the same app with templates of its own',
  () =>
    onServer(async (server) => {
      const [stranger] = server.family(OLD) as [string];
      const suite = server.own(`${stranger}_admin`);
      const current = server.own(stranger.replace('x_sweep', 'x_sweepother'));
      for (const name of [stranger, suite]) {
        await use(name);
        await server.usedAgo(name, 48);
      }
      await use(current);
      expect([await server.has(stranger), await server.has(suite)]).toEqual([true, true]);
    }),
  live,
);

liveTest(
  'the mark is written by the server clock: this process has its own frozen at another day',
  () =>
    onServer(async (server) => {
      const [name] = server.family(OLD) as [string];
      await use(name);
      const mark = (await server.markOf(name)) ?? '';
      const used = /"used"\s*:\s*"([^"]+)"/.exec(mark)?.[1] ?? '';
      const [row] =
        await server.sql`select system_identifier::text as server, now() - ${used}::timestamptz < interval '1 minute' as fresh from pg_control_system()`;
      expect(row.fresh).toBe(true);
      expect(Math.abs(Date.now() - Date.parse(used))).toBeGreaterThan(60_000);
      // The text itself: another version of the framework reads it on the same server.
      expect(JSON.parse(mark.replace('ultimate:test-template:', ''))).toEqual({
        name,
        oid: await server.oidOf(name),
        server: row.server,
        used,
      });
    }),
  live,
);

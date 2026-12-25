// The template's lock against the one run it must never wait for, its own (#1886): which database a
// connection is in is the server's to say, not the URL's. And who a run waits for, said while it waits.

import { expect, spyOn } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import type { SqlRunner } from './template-db';
import { lockSql, urlFor } from './template-db';
import { TEMPLATE_RECENT_MS } from './template-db-claim';
import { connectSql } from './template-db-connect';
import { LOCK_NOTICE_MS } from './template-db-lock';
import {
  acquire,
  adminUrl,
  CURRENT,
  inTime,
  live,
  migrate,
  OLD,
  onServer,
  use,
} from './template-db-server-fixture';
import { dropTestTemplates } from './template-db-sweep';
import { liveTest } from './test-types';

/** `adminUrl` up to its host, then `end`: a path, a query, or nothing. */
const spelled = (end: string, from = adminUrl): string => {
  const { protocol, username, password, host } = new URL(from);
  return `${protocol}//${username}:${password}@${host}${end}`;
};

/** Each leads to `postgres`, the first three for a role of that name; elsewhere to the role's own. */
const NAMELESS = ['', '/', '?sslmode=disable'];
const POSTGRES = [
  '/postgres',
  '/%70ostgres',
  '/postgres?sslmode=disable',
  '/?dbname=postgres',
  '?dbname=postgres',
  '/nowhere?dbname=postgres',
  '/nowhere?database=postgres',
];

const outcome = (run: Promise<unknown>): Promise<string> =>
  run.then(
    () => 'green',
    (thrown: { cause?: unknown }) => String(thrown.cause),
  );

liveTest(
  'an acquire does not wait for itself, however its URL spells the database',
  () =>
    onServer(async (server) => {
      const [name] = server.family(OLD) as [string];
      const UPPER = probeDatabaseName('x_sweep_admin').toUpperCase();
      await server.sql.unsafe(`create database "${server.own(UPPER)}"`);
      const ends = [...POSTGRES, `/${UPPER}`, `/?dbname=${UPPER}`, `/postgres?dbname=${UPPER}`];
      if (new URL(adminUrl).username === 'postgres') ends.push(...NAMELESS);
      const seen: Record<string, string> = {};
      for (const end of ends) {
        // No migration: `?dbname=` names the database of every URL made from this one as well.
        const options = { admin: spelled(end), lockWaitMs: 500, migrate: async () => undefined };
        seen[end] = await outcome(use(name, options));
      }
      expect(seen).toEqual(Object.fromEntries(ends.map((end) => [end, 'green'])));
    }),
  live,
);

liveTest(
  'nor where a pooler answers for `postgres` with the database it is in already',
  () =>
    onServer(async (server) => {
      const [name] = server.family(OLD) as [string];
      const ELSEWHERE = probeDatabaseName('x_sweep_admin');
      await server.sql.unsafe(`create database "${server.own(ELSEWHERE)}"`);
      const admin = urlFor(adminUrl, ELSEWHERE);
      const connect = (url: string): SqlRunner =>
        connectSql(new URL(url).pathname === '/postgres' ? admin : url);
      expect(await outcome(use(name, { admin, connect, lockWaitMs: 500 }))).toBe('green');
    }),
  live,
);

liveTest(
  'a template name with a quote in it, of either kind, is locked, built and cloned like any other',
  () =>
    onServer(async (server) => {
      const [stem] = server.family(OLD) as [string];
      const seen: Record<string, string> = {};
      for (const quote of ["'", '"']) {
        const name = server.own(`${stem}${quote}s`);
        seen[quote] = await outcome(use(name));
      }
      expect(seen).toEqual({ "'": 'green', '"': 'green' });
    }),
  live,
);

liveTest(
  'x clean drops what is unused, however the URL spells the database',
  () =>
    onServer(async (server) => {
      const ROLE = probeDatabaseName('x_sweep_role');
      const [name] = server.family(OLD) as [string];
      await server.sql.unsafe(`create role "${ROLE}" login createdb password 'x'`);
      try {
        // A role of its own: no other run's template is in reach of this drop.
        const asRole = new URL(adminUrl);
        [asRole.username, asRole.password] = [ROLE, 'x'];
        const seen: Record<string, readonly string[]> = {};
        for (const end of POSTGRES) {
          await use(name, { admin: urlFor(asRole.href, 'postgres') });
          await server.usedAgo(name, (2 * TEMPLATE_RECENT_MS) / 3_600_000);
          seen[end] = (await dropTestTemplates(spelled(end, asRole.href))).dropped;
        }
        expect(seen).toEqual(Object.fromEntries(POSTGRES.map((end) => [end, [name]])));
      } finally {
        await server.sql.unsafe(`drop database if exists "${name}" with (force)`);
        await server.sql.unsafe(`drop role "${ROLE}"`);
      }
    }),
  live,
);

liveTest(
  'a run that waits says for whom, once, before a deadline of the test ends it',
  () =>
    onServer(async (server) => {
      const [name, quick] = server.family(OLD, CURRENT) as [string, string];
      const ELSEWHERE = probeDatabaseName('x_sweep_admin');
      await server.sql.unsafe(`create database "${server.own(ELSEWHERE)}"`);
      const NOTICE = 'x test: waiting for';
      const said: string[] = [];
      let heard = Promise.withResolvers<string>();
      const stderr = spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        said.push(String(chunk));
        if (String(chunk).startsWith(NOTICE)) heard.resolve('said');
        return true;
      });
      // `bun test` ends a hook at 5 s.
      expect(LOCK_NOTICE_MS).toBeLessThan(5_000);
      const holders = [adminUrl, urlFor(adminUrl, ELSEWHERE)].map(
        (url) => new Bun.SQL(url, { max: 1 }),
      ) as [Bun.SQL, Bun.SQL];
      try {
        // Held in `postgres` as by a run of this version, then in the admin database as by 33.2.0.
        for (const holder of holders) {
          const [template, where] = holder === holders[0] ? [name, 'postgres'] : [quick, ELSEWHERE];
          const [{ pid }] = await holder`select pg_backend_pid() as pid`;
          await holder.unsafe(lockSql(template));
          said.length = 0;
          heard = Promise.withResolvers<string>();
          const run = outcome(use(template, { admin: urlFor(adminUrl, ELSEWHERE) }));
          expect(await inTime(heard.promise, 'nothing said')).toBe('said');
          await holder.close();
          expect(await run).toBe('green');
          const lines = said.filter((line) => line.startsWith(NOTICE));
          expect(lines).toHaveLength(1);
          expect(lines[0]).toContain(template);
          expect(lines[0]).toContain(`pid ${pid}`);
          expect(lines[0]).toContain(`-d ${where} -c 'select pg_terminate_backend(${pid})'`);
        }
        said.length = 0;
        await (await acquire(quick, { migrate })).drop();
        expect(said).toEqual([]);
      } finally {
        stderr.mockRestore();
        for (const holder of holders) await holder.close();
      }
    }),
  live,
);

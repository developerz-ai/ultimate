// A backup copied over the embedded directory while a process has it open: the close must leave the
// backup, and a checkpoint of the session's own must never be taken for one. PGlite's close writes
// by path, over whatever is there by then. Split from `runtime-queue-replaced.test.ts`.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs'; // why: Bun has no directory creation.
// why: Bun exposes no path-join primitive.
import { dirname, join } from 'node:path';
import { probeDatabaseName, subscribe } from '@ultimat3/core';
import { type DbClient, pgliteDataDir, raw, setDbClient, sql, withTransaction } from '@ultimat3/db';
import { tempTrees } from '@ultimat3/testing';
import { dataDirWanted } from './dev-data-dir-lock';
import { flockBinding } from './heavy-flock';
import { resolveServices } from './runtime-bindings';
import { startDb } from './runtime-queue';

/** Embedded Postgres boots: a hang detector, not a budget. */
const TIMEOUT_MS = 90_000;
/** Without flock(2) (Windows) nobody can tell that the lock at the path is another one. */
const FLOCK = (await flockBinding()).ok;

const PROBE_DB = probeDatabaseName('x_replaced');

const trees = tempTrees();
// After each test, never all at the end: a test leaves about 110 MB, and a hook has 5 s.
afterEach(async () => {
  setDbClient(undefined);
  await trees.dispose();
});

/** `[0, '']` when it copied. Synchronous: one case copies in the very turn a statement ends. */
const cp = (from: string, to: string, flags = '-r') => {
  const { exitCode, stderr } = Bun.spawnSync(['cp', flags, from, to], { timeout: 60_000 });
  return [exitCode, stderr.toString()] as const;
};
/** `cp` over what is there: every file keeps its number, and PGlite's lock file is in no backup. */
const copyOver = (from: string, to: string, flags = '-r'): void =>
  expect(cp(`${from}/.`, to, flags)).toEqual([0, '']);

// Made once: an `initdb` is most of what a case costs, and none is judged here. Every case is about
// what happens to a database that was there, closed, before it opened it.
const kept500 = tempTrees();
let closed: string;
beforeAll(async () => {
  if (!FLOCK) return;
  const services = resolveServices(kept500.make('pgdata-closed-'), {});
  const { client } = startDb(services, {}, false);
  await client.execute(raw('create table kept (id int primary key)'));
  await client.execute(raw('insert into kept select generate_series(1, 500)'));
  await client.close();
  setDbClient(undefined);
  closed = pgliteDataDir(services.db.url);
}, TIMEOUT_MS);
afterAll(() => kept500.dispose());

/** A closed database with ids 1 to 500, open again, and a backup of it from before or since. */
async function backedUp(when: 'closed' | 'open', flags = '-r') {
  const services = resolveServices(trees.make('pgdata-backup-'), {});
  const dataDir = pgliteDataDir(services.db.url);
  const backup = `${dataDir}-backup`;
  mkdirSync(dirname(dataDir), { recursive: true });
  // Never `-a`: its files are as old as this case, as they are after a close.
  copyOver(closed, dataDir);
  if (when === 'closed') copyOver(dataDir, backup, flags);
  const { client } = startDb(services, {}, false);
  await client.ping();
  if (when === 'open') copyOver(dataDir, backup, flags);
  const kept = async (): Promise<number | undefined> => {
    const next = startDb(services, {}, false).client;
    try {
      return (await next.one<{ n: number }>(sql`select count(*)::int as n from kept`))?.n;
    } finally {
      await next.close();
    }
  };
  return { dataDir, backup, client, kept };
}

/** What a session does before a backup lands on it: rows the backup has not got, and its own log. */
const work = async (client: DbClient): Promise<void> => {
  await client.execute(
    raw("create table log as select repeat('x', 900) from generate_series(1, 30000)"),
  );
  await client.execute(sql`delete from kept where id > 10`);
};

describe.skipIf(!FLOCK)('unit · a backup is copied over the directory while it is open', () => {
  test.each([
    { taken: 'closed', flags: '-r', own: 'select 1' },
    { taken: 'closed', flags: '-a', own: 'checkpoint' },
    { taken: 'closed', flags: '-r', own: `create database ${PROBE_DB} strategy file_copy` },
    // As old as the open itself, and with its times: only the moment of the copy tells them apart.
    { taken: 'open', flags: '-a', own: 'select 1' },
  ] as const)(
    'cp $flags of one taken $taken, after `$own` of its own: closing leaves the backup',
    async ({ taken, flags, own }) => {
      const { dataDir, backup, client, kept } = await backedUp(taken, flags);
      await work(client);
      await client.execute(raw(own));
      expect(await dataDirWanted(dataDir)).toBe(false);
      copyOver(backup, dataDir, flags);
      expect(await dataDirWanted(dataDir)).toBe(true);
      await client.close();
      expect(await kept()).toBe(500);
    },
    TIMEOUT_MS,
  );

  // The statement events come in the turn a statement ends, so the copy lands exactly there.
  test.each([
    { what: 'the backup', file: '/.', after: 'checkpoint' },
    { what: 'its control file alone', file: '/global/pg_control', after: 'checkpoint' },
    {
      what: 'its control file alone',
      file: '/global/pg_control',
      after: 'pg_control_checkpoint',
    },
    { what: 'the backup', file: '/.', after: 'pg_current_wal_insert_lsn' },
    {
      what: 'its control file alone',
      file: '/global/pg_control',
      after: 'pg_current_wal_insert_lsn',
    },
  ])(
    '$what lands in the middle of its own checkpoint, after `$after`: not taken for its own write',
    async ({ file, after }) => {
      const { dataDir, backup, client } = await backedUp('closed');
      await work(client);
      // Judged below, never in the subscriber: what one throws does not reach the test.
      const landed: ReturnType<typeof cp>[] = [];
      const to = file === '/.' ? dataDir : `${dataDir}${file}`;
      const off = subscribe('db.statement', ({ payload }) => {
        if (landed.length > 0 || !payload.text.includes(after)) return;
        landed.push(cp(`${backup}${file}`, to));
      });
      try {
        await client.execute(raw('checkpoint'));
      } finally {
        off();
      }
      expect(landed).toEqual([[0, '']]);
      expect(await dataDirWanted(dataDir)).toBe(true);
      await client.close();
    },
    TIMEOUT_MS,
  );

  test(
    'a checkpoint as the first statement, and one inside a transaction, are its own too',
    async () => {
      const services = resolveServices(trees.make('pgdata-backup-'), {});
      const dataDir = pgliteDataDir(services.db.url);
      const { client } = startDb(services, {}, false);
      await client.execute(raw('checkpoint'));
      expect(await dataDirWanted(dataDir)).toBe(false);
      await withTransaction(
        async (tx) => {
          await tx.execute(raw('create table kept (id int primary key)'));
          await tx.execute(raw('checkpoint'));
          // The client's own call joins the transaction, so it is still known by its connection.
          expect(await client.query(sql`select id from kept`)).toEqual([]);
        },
        { client },
      );
      expect(await dataDirWanted(dataDir)).toBe(false);
      await client.close();
      expect(await Bun.file(join(dataDir, 'postmaster.pid')).exists()).toBe(false);
    },
    TIMEOUT_MS,
  );
});

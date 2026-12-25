// The embedded directory changed under the process that has it open: `git clean -fdx`, a lock file
// deleted by hand as "stale", a CLI from before the lock. PGlite's close writes by path, so a close
// over what somebody else had made there destroyed it (2026-12-24).

import { afterEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { probeDatabaseName, subscribe } from '@ultimat3/core';
import {
  type DbClient,
  pgliteClient,
  pgliteDataDir,
  raw,
  setDbClient,
  sql,
  withTransaction,
} from '@ultimat3/db';
import { tempTrees } from '@ultimat3/testing';
import { dataDirWanted } from './dev-data-dir-lock';
import { flockBinding } from './heavy-flock';
import { resolveServices } from './runtime-bindings';
import { startDb } from './runtime-queue';

/** Three embedded Postgres boots: a hang detector, not a budget. */
const TIMEOUT_MS = 90_000;
/** Without flock(2) (Windows) nobody can tell that the lock at the path is another one. */
const FLOCK = (await flockBinding()).ok;

const PROBE_DB = probeDatabaseName('x_replaced');

const trees = tempTrees();
// After each test, never all at the end: a test leaves about 110 MB, and one hook removing what all 17
// had left took 5.4 s in CI (2026-12-25), past the 5 s a hook has.
afterEach(async () => {
  setDbClient(undefined);
  await trees.dispose();
});

const save = async (client: DbClient, id: number): Promise<void> => {
  await client.execute(raw('create table if not exists kept (id int primary key)'));
  await client.execute(sql`insert into kept values (${id})`);
};

const WAYS = [
  { what: 'the directory and its lock are deleted', gone: ['', '.lock', '.next'], left: [2] },
  { what: 'the lock alone is deleted', gone: ['.lock', '.next'], left: [1, 2] },
  { what: 'an opener takes no lock', gone: [], left: [1, 2], older: true },
];

/** `cp` over what is there: every file keeps its number, and PGlite's lock file is in no backup. */
const copyOver = (from: string, to: string, flags = '-r'): void => {
  const { exitCode, stderr } = Bun.spawnSync(['cp', flags, `${from}/.`, to], {
    timeout: 60_000,
  });
  expect([exitCode, stderr.toString()]).toEqual([0, '']);
};

/** A closed database with ids 1 to 500, open again, and a backup of it from before or since. */
async function backedUp(when: 'closed' | 'open', flags = '-r') {
  const services = resolveServices(trees.make('pgdata-backup-'), {});
  const dataDir = pgliteDataDir(services.db.url);
  const backup = `${dataDir}-backup`;
  const made = startDb(services, {}, false).client;
  await made.execute(raw('create table kept (id int primary key)'));
  await made.execute(raw('insert into kept select generate_series(1, 500)'));
  await made.close();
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
    { what: 'the backup', file: '', after: 'checkpoint' },
    { what: 'its control file alone', file: '/global/pg_control', after: 'checkpoint' },
    {
      what: 'its control file alone',
      file: '/global/pg_control',
      after: 'pg_control_checkpoint',
    },
    { what: 'the backup', file: '', after: 'pg_current_wal_insert_lsn' },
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
      let landed = 0;
      const off = subscribe('db.statement', ({ payload }) => {
        if (landed > 0 || !payload.text.includes(after)) return;
        landed += 1;
        if (file === '') copyOver(backup, dataDir);
        else Bun.spawnSync(['cp', `${backup}${file}`, `${dataDir}${file}`], { timeout: 60_000 });
      });
      try {
        await client.execute(raw('checkpoint'));
      } finally {
        off();
      }
      expect(landed).toBe(1);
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

describe.skipIf(!FLOCK)('unit · the embedded directory changes under its opener', () => {
  test.each(WAYS)(
    '$what: closing it leaves the other database whole',
    async ({ gone, left, older }) => {
      const services = resolveServices(trees.make('pgdata-replaced-'), {});
      const dataDir = pgliteDataDir(services.db.url);
      const first = startDb(services, {}, false).client;
      await save(first, 1);
      // Past the log a new directory starts with: its checkpoint names a place the other has not got.
      await first.execute(
        raw("create table log as select repeat('x', 900) from generate_series(1, 30000)"),
      );
      for (const suffix of gone) await rm(`${dataDir}${suffix}`, { recursive: true, force: true });

      const second =
        older === true ? pgliteClient({ dataDir }) : startDb(services, {}, false).client;
      await save(second, 2);
      await second.close();
      await first.close();

      const next = startDb(services, {}, false).client;
      try {
        const rows = await next.query<{ id: number }>(sql`select id from kept order by id`);
        expect(rows.map((row) => row.id)).toEqual(left);
      } finally {
        await next.close();
      }
    },
    TIMEOUT_MS,
  );

  test.each(WAYS)(
    '$what, and it is closed twice: the other one, still open, keeps what it writes in between',
    async ({ gone, left, older }) => {
      const services = resolveServices(trees.make('pgdata-replaced-'), {});
      const dataDir = pgliteDataDir(services.db.url);
      const first = startDb(services, {}, false).client;
      await save(first, 1);
      await first.execute(
        raw("create table log as select repeat('x', 900) from generate_series(1, 30000)"),
      );
      for (const suffix of gone) await rm(`${dataDir}${suffix}`, { recursive: true, force: true });

      const second =
        older === true ? pgliteClient({ dataDir }) : startDb(services, {}, false).client;
      await save(second, 2);
      await first.close();
      await save(second, 3);
      // The hold went with the first close, so only the client itself can say it is done.
      await first.close();
      await save(second, 4);
      await second.close();

      const next = startDb(services, {}, false).client;
      try {
        const rows = await next.query<{ id: number }>(sql`select id from kept order by id`);
        expect(rows.map((row) => row.id)).toEqual([...left, 3, 4]);
      } finally {
        await next.close();
      }
    },
    TIMEOUT_MS,
  );

  test(
    'its own `checkpoint` is nobody else`s: it is closed cleanly, and an opener after it is still seen',
    async () => {
      const services = resolveServices(trees.make('pgdata-replaced-'), {});
      const dataDir = pgliteDataDir(services.db.url);
      // PGlite's own file, there until the directory is closed cleanly.
      const open = () => Bun.file(join(dataDir, 'postmaster.pid')).exists();
      const own = startDb(services, {}, false).client;
      await save(own, 1);
      await own.execute(raw('checkpoint'));
      expect(await dataDirWanted(dataDir)).toBe(false);
      await own.close();
      expect(await open()).toBe(false);

      const held = startDb(services, {}, false).client;
      await save(held, 2);
      await held.execute(raw('checkpoint'));
      const older = pgliteClient({ dataDir });
      await save(older, 3);
      expect(await dataDirWanted(dataDir)).toBe(true);
      await held.close();
      await save(older, 4);
      await older.close();

      const next = startDb(services, {}, false).client;
      try {
        const rows = await next.query<{ id: number }>(sql`select id from kept order by id`);
        expect(rows.map((row) => row.id)).toEqual([1, 2, 3, 4]);
      } finally {
        await next.close();
      }
    },
    TIMEOUT_MS,
  );
});

// The embedded directory changed under the process that has it open: `git clean -fdx`, a lock file
// deleted by hand as "stale", a CLI from before the lock. PGlite's close writes by path, so a close
// over what somebody else had made there destroyed it (2026-12-24).
// slow: 7 cases, each with about three embedded Postgres boots over a directory really replaced on disk: the close's own writes are what is judged, so no snapshot or stub stands in.

import { afterEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { type DbClient, pgliteClient, pgliteDataDir, raw, setDbClient, sql } from '@ultimat3/db';
import { tempTrees } from '@ultimat3/testing';
import { dataDirWanted } from './dev-data-dir-lock';
import { flockBinding } from './heavy-flock';
import { resolveServices } from './runtime-bindings';
import { startDb } from './runtime-queue';

/** Three embedded Postgres boots: a hang detector, not a budget. */
const TIMEOUT_MS = 90_000;
/** Without flock(2) (Windows) nobody can tell that the lock at the path is another one. */
const FLOCK = (await flockBinding()).ok;

const trees = tempTrees();
// After each test, never all at the end: a test leaves about 110 MB, and one hook removing what 17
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

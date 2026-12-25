// The embedded directory changed under the process that has it open: `git clean -fdx`, a lock file
// deleted by hand as "stale", a CLI from before the lock. PGlite's close writes by path, so a close
// over what somebody else had made there destroyed it (2026-12-24).

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
import { type DbClient, pgliteClient, pgliteDataDir, raw, setDbClient, sql } from '@ultimat3/db';
import { tempTrees } from '@ultimat3/testing';
import { flockBinding } from './heavy-flock';
import { resolveServices } from './runtime-bindings';
import { startDb } from './runtime-queue';

/** Three embedded Postgres boots: a hang detector, not a budget. */
const TIMEOUT_MS = 90_000;
/** Without flock(2) (Windows) nobody can tell that the lock at the path is another one. */
const FLOCK = (await flockBinding()).ok;

const trees = tempTrees();
afterEach(() => setDbClient(undefined));
afterAll(() => trees.dispose());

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
});

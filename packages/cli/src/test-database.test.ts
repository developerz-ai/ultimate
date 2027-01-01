// The framework's migrated test database, end to end against the real embedded Postgres: the
// framework schema and every app migration are in it, a second open restores the cached template
// instead of migrating again, and a migration change builds a new template and evicts down to the
// newest previous one (#738) — where an app's hand-rolled copy of this kept every one it ever made.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, no directory listing or probe and no recursive remove.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { setDbClient, sql } from '@ultimat3/db';
import { database, entity, integer, testDriver } from '@ultimat3/entity';
import { withFrozenClock } from '@ultimat3/testing';
import { MIGRATIONS_DIR } from './migrations';
import { visitsPartitions, writeVisits } from './partitioned-visits-fixture';
import { migratedDatabase } from './test-database';
import { TEST_DB_DIR } from './test-db-template';

// A WASM compile plus an initdb per template — four opens, ~110s on a quiet runner (2026-10) —
// against bun's 5 s default: a hang detector, so the ceiling stays but sits above the real cost.
const PGLITE_BOOT_MS = 300_000;

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'x-test-database-'));
  writeFileSync(join(root, 'app.config.ts'), "export const config = { name: 'fixture-app' };\n");
  mkdirSync(join(root, MIGRATIONS_DIR), { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

// Each migration names its test's root in a comment. A template is held in memory per migration
// state for the life of the process, so another test (or a `--rerun-each` load) with the same
// migrations would read that test's template and write none into its own `.x/test-db`.
const migration = (name: string, ddl: string): void =>
  writeFileSync(join(root, MIGRATIONS_DIR, `${name}.sql`), `-- ${root}\n${ddl}`);
const templates = (): readonly string[] =>
  readdirSync(join(root, '.x', TEST_DB_DIR)).filter((name) => name.endsWith('.tar'));

async function tables(from: string): Promise<readonly string[]> {
  const client = await migratedDatabase({ root: from });
  try {
    const rows = await client.query<{ name: string }>(
      sql`select table_name as name from information_schema.tables where table_schema = 'public' order by 1`,
    );
    return rows.map((row) => row.name);
  } finally {
    await client.close();
  }
}

describe('migratedDatabase', () => {
  test(
    'framework schema plus every migration; one template per state, evicted to the newest previous',
    async () => {
      migration('20260101000000_posts', 'create table posts (id serial primary key);');
      const first = await tables(root);
      expect(first).toContain('posts');
      expect(first).toContain('x_jobs');
      expect(templates()).toHaveLength(1);

      // From a source folder below the root: the same template, no `.x` beside the code.
      const nested = join(root, 'apps', 'web', 'app');
      mkdirSync(nested, { recursive: true });
      expect(await tables(nested)).toEqual(first);
      expect(templates()).toHaveLength(1);
      expect(readdirSync(nested)).toEqual([]);

      migration('20260102000000_tags', 'create table tags (id serial primary key);');
      expect(await tables(root)).toContain('tags');
      expect(templates()).toHaveLength(2);

      migration('20260103000000_likes', 'create table likes (id serial primary key);');
      expect(await tables(root)).toContain('likes');
      // Three migration states, two templates: the current one and the newest previous.
      expect(templates()).toHaveLength(2);
    },
    PGLITE_BOOT_MS,
  );

  // The probe of plan 101 slice 17, inverted: a handle over `testDriver()` built BEFORE the client
  // was installed writes through it, so raw SQL on the same client sees the handle's row.
  test(
    "the scaffolded handle's write is visible to raw SQL on the installed client",
    async () => {
      migration('20260102000000_tags', 'create table tags (id serial primary key);');
      const db = database(
        { tags: entity('tags', { columns: { id: integer().primaryKey() } }) },
        { driver: testDriver() },
      );
      const client = await migratedDatabase({ root });
      setDbClient(client);
      try {
        await db.tags.insert({ id: 7 });
        const seen = await client.query<{ n: number }>(sql`select count(*)::int as n from tags`);
        expect(seen).toEqual([{ n: 1 }]);
      } finally {
        setDbClient(undefined);
        await client.close();
      }
    },
    PGLITE_BOOT_MS,
  );

  /** A partitioned table in SQL alone: no snapshot says so, and its partition goes by the day. */
  const BY_HAND = `
    create table visits (at date not null) partition /* by month */
      -- and never by day
      by range (at);
    do $$ declare month date := date_trunc('month', now() at time zone 'UTC'); begin
      execute format('create table %I partition of visits for values from (%L) to (%L)',
        'visits_p' || to_char(month, 'YYYYMMDD'), month, month + interval '1 month');
    end $$;`;

  // A name like that is in many an app, and its template was then built anew every day.
  test(
    'no other app’s template is of a day: a column with the word in its name makes none',
    async () => {
      await migration(
        '20261101000000_shards',
        'create table shards (partition_id int); create view firsts as select row_number() over (partition by partition_id) from shards;',
      );
      for (const day of ['2026-12-31T12:00:00.000Z', '2027-05-09T12:00:00.000Z']) {
        await withFrozenClock(day, async () => (await migratedDatabase({ root })).close());
      }
      expect(templates()).toHaveLength(1);
    },
    PGLITE_BOOT_MS,
  );

  // Cached without its day, the template made on 31 December was laid down in May by `x db reset`
  // and by every test file: a migrated database that refuses every row of the day.
  test.each([
    ['declared on its entity', () => writeVisits(root, root), 2],
    ['made in SQL by hand', async () => migration('20261101000000_visits', BY_HAND), 1],
  ])(
    "a partitioned table %s has the partitions of the day it is opened on, never the template's",
    async (_how, write, months) => {
      await write();
      const on = (day: string) =>
        withFrozenClock(day, async () => {
          const client = await migratedDatabase({ root });
          try {
            return await visitsPartitions(client);
          } finally {
            await client.close();
          }
        });
      const december = ['visits_p20261201', 'visits_p20270101'].slice(0, months);
      const may = ['visits_p20270501', 'visits_p20270601'].slice(0, months);
      expect(await on('2026-12-31T23:59:59.000Z')).toEqual(december);
      expect(await on('2027-05-09T12:00:00.000Z')).toEqual(may);
      const both = [...templates()].sort();
      expect(both).toHaveLength(2);
      // The same day is the same template, whatever the hour.
      expect(await on('2027-05-09T18:00:00.000Z')).toEqual(may);
      expect([...templates()].sort()).toEqual(both);

      // The process holds the template of the last day alone: with the files gone, that one is still
      // there, and the one of December is built again.
      rmSync(join(root, '.x', TEST_DB_DIR), { recursive: true });
      expect(await on('2027-05-09T20:00:00.000Z')).toEqual(may);
      expect(existsSync(join(root, '.x', TEST_DB_DIR))).toBe(false);
      expect(await on('2026-12-31T10:00:00.000Z')).toEqual(december);
      expect(templates()).toHaveLength(1);
    },
    PGLITE_BOOT_MS,
  );
});

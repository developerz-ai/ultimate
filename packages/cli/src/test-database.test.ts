// The framework's migrated test database, end to end against the real embedded Postgres: the
// framework schema and every app migration are in it, a second open restores the cached template
// instead of migrating again, and a migration change builds a new template and evicts down to the
// newest previous one (#738) — where an app's hand-rolled copy of this kept every one it ever made.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, no directory listing and no recursive remove.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

  // Cached without its day, the template made on 31 December was laid down in May by `x db reset`
  // and by every test file: a migrated database that refuses every row of the day.
  test(
    "a partitioned table has the partitions of the day it is opened on, never of the template's",
    async () => {
      await writeVisits(root, root);
      const on = (day: string) =>
        withFrozenClock(day, async () => {
          const client = await migratedDatabase({ root });
          try {
            return await visitsPartitions(client);
          } finally {
            await client.close();
          }
        });
      const december = ['visits_p20261201', 'visits_p20270101'];
      expect(await on('2026-12-31T23:59:59.000Z')).toEqual(december);
      expect(await on('2027-05-09T12:00:00.000Z')).toEqual([
        'visits_p20270501',
        'visits_p20270601',
      ]);
      expect(templates()).toHaveLength(2);
      // The same day is the same template.
      expect(await on('2027-05-09T18:00:00.000Z')).toEqual([
        'visits_p20270501',
        'visits_p20270601',
      ]);
      expect(templates()).toHaveLength(2);
    },
    PGLITE_BOOT_MS,
  );
});

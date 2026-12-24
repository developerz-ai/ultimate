// The scratch replay, for real, ONCE: framework tables + migrations on an embedded database,
// rendered, emptied, loaded back and rendered again. One boot covers the whole producer — the
// framework twin, an extension, load equals replay — because a boot is seconds and every other
// test of the dump injects this function's result instead of paying for it.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no temp-directory API and no recursive remove.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { type DbPanelData, DEV_PANELS, staticDevSources } from '@ultimat3/admin/dev';
import type { Migration } from '@ultimat3/db';
import type { SchemaDumpFile } from '@ultimat3/db/schema-dump';
import {
  readSchemaDump,
  replaySchema,
  SCHEMA_DUMP_DIR,
  schemaDumpLines,
  writeSchemaDump,
} from './db-schema-dump';
import { frameworkTableNames } from './framework-schema';
import { migrationExtensions } from './migration-extensions';

// A WASM compile, an initdb, the framework's DDL, a replay and a reload. A hang detector.
const REPLAY_MS = 120_000;

const migration = (id: string, up: string): Migration => ({ id, name: id, up, down: '' });

// Each boot here is judged on the snapshot folder it was handed. The preload's shared one fills this
// process's memory at the first boot, and no later boot then writes a file.
const SHARED_SNAPSHOTS = 'ULTIMATE_TEST_PGLITE_SNAPSHOTS';
const shared = Bun.env[SHARED_SNAPSHOTS];
beforeAll(() => {
  Bun.env[SHARED_SNAPSHOTS] = '';
});
afterAll(() => {
  if (shared === undefined) delete Bun.env[SHARED_SNAPSHOTS];
  else Bun.env[SHARED_SNAPSHOTS] = shared;
});

describe('migrationExtensions', () => {
  test('every spelling of create extension, once each, sorted', () => {
    const migrations = [
      migration('1', 'CREATE EXTENSION IF NOT EXISTS citext;\ncreate extension "uuid-ossp";'),
      migration('2', 'create extension citext; create table t (id int);'),
    ];
    expect(migrationExtensions(migrations)).toEqual(['citext', 'uuid-ossp']);
  });

  test('a migration that creates none names none', () => {
    expect(migrationExtensions([migration('1', 'create table t (id int);')])).toEqual([]);
  });
});

describe('replaySchema · the real embedded database', () => {
  test(
    'framework tables under framework/, the app’s beside them, an extension, and load equals replay',
    async () => {
      const replayed = await replaySchema(
        [
          migration(
            '0001_init',
            `create extension citext;
             create table accounts (
               id uuid primary key,
               email citext not null,
               owner_id uuid references x_users (id)
             );`,
          ),
        ],
        { reload: true },
      );
      const paths = replayed.files.map((file) => file.path);
      expect(paths).toContain('01_extensions/citext.sql');
      expect(paths).toContain('04_tables/accounts.sql');
      // The foreign key into the framework's table is why its twin loads first.
      expect(paths).toContain('06_foreign_keys/accounts.sql');
      // `FRAMEWORK_SCHEMA` is their one source: every table it creates has a file, and so does
      // the ledger `migrate()` created. Nothing of the framework's leaks beside the app's.
      for (const table of [...frameworkTableNames(), 'x_migrations']) {
        expect(paths).toContain(`framework/04_tables/${table}.sql`);
      }
      expect(paths.filter((path) => path.startsWith('04_tables/'))).toEqual([
        '04_tables/accounts.sql',
      ]);
      const accounts = replayed.files.find((file) => file.path === '04_tables/accounts.sql');
      expect(accounts?.content).toContain('"email" citext not null');
      // The extension's own 50-odd functions are not app schema.
      expect(paths.some((path) => path.startsWith('08_functions/'))).toBe(false);
      expect(replayed.catalog.unrendered).toEqual([]);
      expect(replayed.reload).toEqual([]);
    },
    REPLAY_MS,
  );
});

describe('replayFor', () => {
  test(
    'keeps the embedded snapshot in the app root, never in a state directory handed down',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'x-replay-root-'));
      const state = mkdtempSync(join(tmpdir(), 'x-replay-state-'));
      try {
        // In a process of its own: one keeps the snapshot it built in memory and writes it once, so a
        // second run of this test in the same process found no file.
        const module = Bun.fileURLToPath(new URL('./db-schema-dump.ts', import.meta.url));
        const child = Bun.spawnSync(
          [
            process.execPath,
            '-e',
            `const { replayFor } = await import(${JSON.stringify(module)});
           await replayFor(${JSON.stringify(root)}, { ULTIMATE_STATE_DIR: ${JSON.stringify(state)} }, false)(
             ${JSON.stringify([migration('0001_init', 'create table t (id int);')])},
           );`,
          ],
          { timeout: REPLAY_MS },
        );
        expect([child.exitCode, child.stderr.toString()]).toEqual([0, '']);
        const snapshots = new Bun.Glob('**/*.snapshot');
        expect([...snapshots.scanSync({ cwd: root, dot: true })]).toHaveLength(1);
        expect([...snapshots.scanSync({ cwd: state, dot: true })]).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(state, { recursive: true, force: true });
      }
    },
    REPLAY_MS,
  );
});

describe('SCHEMA_DUMP_DIR', () => {
  // `@ultimat3/admin` sits below this package and cannot import the constant, so its `/_x`
  // database panel repeats the path. This is what keeps the repeat from becoming a second answer.
  test('is the directory the /_x database panel points at', async () => {
    const dbPanel = DEV_PANELS.find((panel) => panel.key === 'db');
    const data = await dbPanel?.data(staticDevSources({}), new URLSearchParams());
    expect((data as DbPanelData).schemaDump.directory).toBe(SCHEMA_DUMP_DIR);
  });
});

describe('writeSchemaDump', () => {
  let root = '';
  const files: readonly SchemaDumpFile[] = [
    { path: '04_tables/posts.sql', content: 'a\n' },
    { path: 'framework/04_tables/x_jobs.sql', content: 'b\n' },
  ];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'x-dump-write-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('writes what differs, leaves what matches untouched, deletes what nothing renders', async () => {
    expect(await readSchemaDump(root)).toEqual([]);
    const first = await writeSchemaDump(root, files);
    expect(first).toEqual({
      written: files.map((file) => `${SCHEMA_DUMP_DIR}/${file.path}`),
      removed: [],
      total: 2,
    });
    expect(await readSchemaDump(root)).toEqual([...files]);

    const kept = Bun.file(join(root, SCHEMA_DUMP_DIR, '04_tables/posts.sql'));
    const before = kept.lastModified;
    const second = await writeSchemaDump(root, [
      files[0] ?? expect.unreachable(),
      { path: '05_indexes/posts.sql', content: 'c\n' },
    ]);
    expect(second).toEqual({
      written: [`${SCHEMA_DUMP_DIR}/05_indexes/posts.sql`],
      removed: [`${SCHEMA_DUMP_DIR}/framework/04_tables/x_jobs.sql`],
      total: 2,
    });
    // An unchanged table keeps its mtime: a one-table migration is a one-file write.
    expect(Bun.file(join(root, SCHEMA_DUMP_DIR, '04_tables/posts.sql')).lastModified).toBe(before);
    expect((await readSchemaDump(root)).map((file) => file.path)).toEqual([
      '04_tables/posts.sql',
      '05_indexes/posts.sql',
    ]);
  });

  test('only .sql is the dump: a stray file in the directory is neither read nor deleted', async () => {
    await writeSchemaDump(root, files);
    const stray = join(root, SCHEMA_DUMP_DIR, 'NOTES.md');
    await Bun.write(stray, 'mine\n');
    await writeSchemaDump(root, files.slice(0, 1));
    expect(await Bun.file(stray).exists()).toBe(true);
    expect((await readSchemaDump(root)).map((file) => file.path)).toEqual(['04_tables/posts.sql']);
  });
});

// Plan 101 19b Y8: `bun run setup` on a fresh app printed 75 schema-dump paths, one per line, in
// the middle of its report. A few are still worth naming; a whole dump is a count — `--json`
// (`data.schemaDump.written`) keeps every path either way.
describe('unit · schemaDumpLines', () => {
  const paths = (count: number): string[] =>
    Array.from({ length: count }, (_, at) => `${SCHEMA_DUMP_DIR}/04_tables/t${at}.sql`);

  test('a small refresh names each file, a removal marked', () => {
    expect(schemaDumpLines({ written: paths(2), removed: [`${SCHEMA_DUMP_DIR}/old.sql`] })).toEqual(
      [
        `  ${SCHEMA_DUMP_DIR}/04_tables/t0.sql`,
        `  ${SCHEMA_DUMP_DIR}/04_tables/t1.sql`,
        `  - ${SCHEMA_DUMP_DIR}/old.sql`,
      ],
    );
  });

  test('a whole dump is one line with the counts, never 75 paths', () => {
    expect(schemaDumpLines({ written: paths(75), removed: [] })).toEqual([
      `  ${SCHEMA_DUMP_DIR}/ +75`,
    ]);
    expect(schemaDumpLines({ written: paths(6), removed: paths(2) })).toEqual([
      `  ${SCHEMA_DUMP_DIR}/ +6 -2`,
    ]);
  });

  test('a refresh that changed nothing prints nothing', () => {
    expect(schemaDumpLines({ written: [], removed: [] })).toEqual([]);
  });
});

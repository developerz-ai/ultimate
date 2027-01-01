// Exercise the release process against an isolated database on the repo's Postgres test server.
// Start postgres with docker/docker-compose.test.yml and export TEST_DATABASE_URL from docker/test-services.env.

import { describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove.
import { join } from 'node:path'; // why: Bun has no path-join API.
import { probeDatabaseName } from '@ultimat3/core';
import type { SchemaDescription } from '@ultimat3/db';
import { planNewApp } from './cmd-new';
import { MIGRATIONS_DIR, snapshotFileName, writeSnapshot } from './migrations';
import { processRoot } from './process-root-fixture';

const url = Bun.env['TEST_DATABASE_URL'];
const describeLive = url === undefined ? describe.skip : describe;
const ROOT = processRoot(join(import.meta.dir, '..', '.serve-fixture', 'migrate-rollback'));
const AHEAD = '0004_add_note';

const STEPS = [
  ['0001_create_records', 'create table rollback_records (id integer primary key)', 'id'],
  ['0002_add_title', 'alter table rollback_records add column title text not null', 'title'],
  ['0003_add_detail', 'alter table rollback_records add column detail text', 'detail'],
  [AHEAD, 'alter table rollback_records add column note text', 'note'],
] as const;

type Snapshot = { readonly id: string; readonly snapshot: SchemaDescription };

async function writeFixture(noteNotNull = false): Promise<void> {
  const server = planNewApp({ name: 'migrate-rollback', example: false }).find(
    (file) => file.path === 'apps/web/server.ts',
  );
  if (server === undefined || typeof server.contents !== 'string') {
    return expect.unreachable('x new writes apps/web/server.ts as text');
  }
  await Bun.write(join(ROOT, server.path), server.contents);
  await Bun.write(
    join(ROOT, 'package.json'),
    JSON.stringify({ name: 'migrate-rollback', version: '1.0.0' }),
  );
  await Bun.write(
    join(ROOT, 'app.config.ts'),
    "import { defineConfig } from '@ultimat3/core';\n" +
      "export const config = defineConfig({ name: 'migrate-rollback' });\n",
  );
  let before: Snapshot | undefined;
  for (const [index, [id, up]] of STEPS.entries()) {
    const snapshot: SchemaDescription = {
      tables: [
        {
          schema: 'public',
          name: 'rollback_records',
          columns: STEPS.slice(0, index + 1).map(([, , name], position) => ({
            name,
            dataType: position === 0 ? 'int4' : 'text',
            nullable: position >= 2 && !(name === 'note' && noteNotNull),
            default: null,
            position: position + 1,
          })),
          primaryKey: ['id'],
          indexes: [],
          foreignKeys: [],
        },
      ],
    };
    await Bun.write(
      join(ROOT, MIGRATIONS_DIR, `${id}.sql`),
      `${up}${id === AHEAD && noteNotNull ? ' not null' : ''};\n`,
    );
    await writeSnapshot(ROOT, id, snapshot, before);
    before = { id, snapshot };
  }
}

async function release(databaseUrl: string, version: string) {
  const child = Bun.spawn(['bun', join(ROOT, 'apps/web/server.ts')], {
    cwd: ROOT,
    env: {
      ...process.env,
      ROLE: 'migrate',
      APP_VERSION: version,
      DATABASE_URL: databaseUrl,
      ULTIMATE_STATE_DIR: join(ROOT, '.x'),
      LOG_LEVEL: 'info',
    },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 30_000,
    killSignal: 'SIGKILL',
  });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const output = `${stdout}\n${stderr}`;
  return { exit, output };
}

describeLive('live · release-role drift during rollback', () => {
  async function withDatabase(run: (databaseUrl: string, sql: Bun.SQL) => Promise<void>) {
    const database = probeDatabaseName('x_release_rollback');
    const databaseUrl = new URL(url ?? 'postgres://unset');
    databaseUrl.pathname = `/${database}`;
    const admin = new Bun.SQL(url ?? '', { max: 1 });
    const sql = new Bun.SQL(databaseUrl.href, { max: 1 });
    try {
      await admin.unsafe(`create database ${database}`);
      await run(databaseUrl.href, sql);
    } finally {
      await sql.end();
      try {
        await admin.unsafe(`drop database if exists ${database} with (force)`);
      } finally {
        await admin.end();
        await rm(ROOT, { recursive: true, force: true });
      }
    }
  }

  async function shipOlderBuild() {
    await Bun.file(join(ROOT, MIGRATIONS_DIR, `${AHEAD}.sql`)).delete();
    await Bun.file(join(ROOT, MIGRATIONS_DIR, snapshotFileName(AHEAD))).delete();
  }

  test('tolerates extra tables and omittable columns only with an accepted ahead ledger', async () => {
    await withDatabase(async (databaseUrl, sql) => {
      await writeFixture();
      const newer = await release(databaseUrl, '1.1.0');
      expect(newer.exit, newer.output).toBe(0);

      const before = await sql<{ id: string }[]>`select * from x_migrations order by id`;
      expect(before.map((row) => row.id)).toEqual(STEPS.map(([id]) => id));

      await sql`alter table rollback_records add column stray text`;
      const ordinary = await release(databaseUrl, '1.1.0');
      expect(ordinary.exit, ordinary.output).toBe(1);
      expect(ordinary.output).toContain('X_DB_DRIFT');
      expect(ordinary.output).toContain('column \\"stray\\" not present in any migration');
      await sql`alter table rollback_records drop column stray`;

      await shipOlderBuild();
      const older = await release(databaseUrl, '1.0.0');
      expect(older.output).toMatch(/ultimate migrate ledger ahead of build[^\n]*0004_add_note/);
      expect(older.output).toMatch(/ultimate migrate applied[^\n]*"applied":0/);
      expect(older.exit, older.output).toBe(0);
      expect(await sql`select * from x_migrations order by id`).toEqual(before);

      await sql`create table rollback_extra (id text primary key)`;
      await sql`alter table rollback_records
        add column defaulted text not null default 'default',
        add column generated text generated always as (title || '!') stored not null,
        add column identity_id integer generated always as identity`;
      const extraTable = await release(databaseUrl, '1.0.0');
      expect(extraTable.exit, extraTable.output).toBe(0);
      await sql`alter table rollback_records drop column generated`;

      await sql`alter table rollback_records alter column title drop not null`;
      const changed = await release(databaseUrl, '1.0.0');
      expect(changed.exit, changed.output).toBe(1);
      expect(changed.output).toContain('X_DB_DRIFT');
      expect(changed.output).toContain('allows NULL in column \\"title\\"');

      await sql`alter table rollback_records drop column title`;
      const missing = await release(databaseUrl, '1.0.0');
      expect(missing.exit, missing.output).toBe(1);
      expect(missing.output).toContain('X_DB_DRIFT');
      expect(missing.output).toContain('missing column \\"title\\"');
    });
  }, 240_000);

  test.each([
    ['title', 'alter column title type integer using title::integer'],
    ['id', 'alter column id type bigint'],
  ])(
    'rejects an incompatible type for older column %s',
    async (column, alter) => {
      await withDatabase(async (databaseUrl, sql) => {
        await writeFixture();
        const newer = await release(databaseUrl, '1.1.0');
        expect(newer.exit, newer.output).toBe(0);
        await sql.unsafe(`alter table rollback_records ${alter}`);
        const ordinary = await release(databaseUrl, '1.1.0');
        expect(ordinary.exit, ordinary.output).toBe(0);
        await shipOlderBuild();
        const older = await release(databaseUrl, '1.0.0');
        expect(older.output).toContain('ultimate migrate ledger ahead of build');
        expect(older.exit, older.output).toBe(1);
        expect(older.output).toContain('X_DB_DRIFT');
        expect(older.output).toContain(`column \\"${column}\\" has type`);
      });
    },
    120_000,
  );

  test('rejects an ahead NOT NULL column older inserts cannot omit', async () => {
    await withDatabase(async (databaseUrl) => {
      await writeFixture(true);
      const newer = await release(databaseUrl, '1.1.0');
      expect(newer.exit, newer.output).toBe(0);
      await shipOlderBuild();
      const older = await release(databaseUrl, '1.0.0');
      expect(older.output).toContain('ultimate migrate ledger ahead of build');
      expect(older.exit, older.output).toBe(1);
      expect(older.output).toContain('X_DB_DRIFT');
      expect(older.output).toContain('column \\"note\\" not present in any migration');
    });
  }, 120_000);
});

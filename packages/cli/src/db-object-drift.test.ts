// `x db migrate`'s second look, against a real embedded dev database on disk: a trigger and a
// function made by hand — in no migration — are reported once the connection `runMigrations`
// held is gone, which is the only moment this module runs.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no temp-directory API and no recursive remove.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { installLogSink } from '@ultimat3/core';
import { raw } from '@ultimat3/db';
import { type CatalogDescription, emptyCatalog } from '@ultimat3/db/schema-dump';
import { frameworkIndexDrift, frameworkStorageDrift, liveObjectDrift } from './db-object-drift';
import { resolveServices } from './runtime-bindings';
import { startQueue } from './runtime-queue';

// An initdb on disk, then a reopen. A hang detector, not a budget.
const BOOT_MS = 120_000;

describe('liveObjectDrift · a real embedded dev database', () => {
  const root = mkdtempSync(join(tmpdir(), 'x-object-drift-'));
  const env = { ULTIMATE_STATE_DIR: join(root, '.x') };

  beforeAll(async () => {
    // What a developer does in psql and never writes down.
    const queue = await startQueue(resolveServices(root, env), undefined, env);
    try {
      for (const statement of [
        'create table posts (id uuid primary key, title text not null)',
        'create function touch() returns trigger language plpgsql as $$ begin return new; end $$',
        'create trigger posts_touch before update on posts for each row execute function touch()',
      ]) {
        await queue.db.execute(raw(statement));
      }
    } finally {
      await queue.stop();
    }
  }, BOOT_MS);

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test(
    'a hand-created trigger and its function are X_DB_DRIFT differences; the framework’s own tables are not',
    async () => {
      const differences = await liveObjectDrift(root, env, emptyCatalog());
      expect(differences.map((difference) => [difference.kind, difference.cause])).toEqual([
        [
          'unexpected-object',
          'function "touch" exists in this database and no migration creates it',
        ],
        [
          'unexpected-object',
          'trigger "posts_touch" on table "posts" exists in this database and no migration creates it',
        ],
      ]);
    },
    BOOT_MS,
  );

  test(
    'a framework table altered by hand off its tableStorage() is drift, with the alter that undoes it',
    async () => {
      const queue = await startQueue(resolveServices(root, env), undefined, env);
      try {
        // Clean as applied: the framework apply wrote what each row declares.
        expect(await frameworkStorageDrift(queue.db)).toEqual([]);
        await queue.db.execute(raw('alter table x_rate_limit set logged'));
        const drift = await frameworkStorageDrift(queue.db);
        expect(
          drift.map((difference) => [difference.kind, difference.cause, difference.fix]),
        ).toEqual([
          [
            'changed-table-storage',
            'framework table "x_rate_limit" has persistence logged; its tableStorage() declares unlogged',
            `psql "$DATABASE_URL" -c 'alter table x_rate_limit set unlogged;'   # then x db migrate, which re-checks`,
          ],
        ]);
        await queue.db.execute(raw('alter table x_rate_limit set unlogged'));
        expect(await frameworkStorageDrift(queue.db)).toEqual([]);
      } finally {
        await queue.stop();
      }
    },
    BOOT_MS,
  );

  test(
    'a framework index somebody dropped is a warning that names it and the command, never a finding',
    async () => {
      const queue = await startQueue(resolveServices(root, env), undefined, env);
      try {
        expect(await frameworkIndexDrift(queue.db)).toEqual([]);
        await queue.db.execute(raw('alter index x_accounts_user_id_idx rename to by_hand'));
      } finally {
        await queue.stop();
      }
      const lines: string[] = [];
      const restore = installLogSink((line) => lines.push(line));
      try {
        const found = await liveObjectDrift(root, env, emptyCatalog());
        expect(found.filter((difference) => difference.table.startsWith('x_'))).toEqual([]);
      } finally {
        restore();
      }
      const said = lines.filter((line) => line.includes('x_accounts_user_id_idx'));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('"level":"warn"');
      expect(said[0]).toContain('x db migrate');
    },
    BOOT_MS,
  );

  test(
    'what the migrations do create is silence, and the database is released for the next command',
    async () => {
      const expected: CatalogDescription = {
        ...emptyCatalog(),
        functions: [{ name: 'touch', arguments: '', definition: '' }],
        triggers: [{ table: 'posts', name: 'posts_touch', definition: '', enabled: 'O' }],
      };
      expect(await liveObjectDrift(root, env, expected)).toEqual([]);
      // A second call can open the same directory: the first one let go of it.
      expect(await liveObjectDrift(root, env, expected)).toEqual([]);
    },
    BOOT_MS,
  );
});

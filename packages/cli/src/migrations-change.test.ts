// Sidecars on disk: a chain written as whole schemas, as every release before 33.3 did, goes on as
// changes with no step in between, and both forms are read back to the same states.

import { afterAll, describe, expect, test } from 'bun:test';
// why: `node:fs`/`node:os` — Bun has no temp-directory API; `node:path` — no Bun path joiner.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os'; // why: Bun exposes no tmpdir(), so only node:os answers it.
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import type { Migration } from '@ultimat3/db';
import { migrationFork } from '@ultimat3/db/schema-dump';
import { checkMigrationSnapshots } from './db-snapshot';
import { MIGRATIONS_DIR, readMigrations, snapshotFileName, writeSnapshot } from './migrations';
import { checkSnapshotDrift } from './schema-drift';

const REPO = join(import.meta.dir, '../../..');
const roots: string[] = [];
const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'x-db-change-'));
  roots.push(root);
  return root;
};
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const sidecar = (root: string, id: string) =>
  Bun.file(join(root, MIGRATIONS_DIR, snapshotFileName(id)));

/** The chain of `from` in a root of its own: whole up to `whole` files, and as changes from there. */
async function rewritten(from: string, whole: number): Promise<string> {
  const root = tempRoot();
  const migrations = await readMigrations(from);
  let before: Migration | undefined;
  for (const [at, migration] of migrations.entries()) {
    const sql = `${migration.up}\n\n-- down\n${migration.down}\n`;
    await Bun.write(join(root, MIGRATIONS_DIR, `${migration.id}.sql`), sql);
    const { snapshot } = migration;
    if (snapshot !== undefined) {
      await writeSnapshot(root, migration.id, snapshot, at < whole ? undefined : before);
    }
    before = migration;
  }
  return root;
}

const statesOf = async (root: string) =>
  (await readMigrations(root)).map(({ id, snapshot, snapshotTrouble }) => ({
    id,
    snapshot,
    snapshotTrouble,
  }));

const lines = async (root: string): Promise<number> => {
  let count = 0;
  for (const { id } of await readMigrations(root)) {
    const file = sidecar(root, id);
    if (await file.exists()) count += (await file.text()).split('\n').length;
  }
  return count;
};

describe.each(['examples/dummy', 'dummy/social-media-clone'])('the chain of %s', (app) => {
  test('read back from changes, every state and the fork check are the same', async () => {
    const from = join(REPO, app);
    const whole = await statesOf(from);
    expect(whole.length).toBeGreaterThan(5);
    for (const upTo of [1, Math.floor(whole.length / 2)]) {
      const root = await rewritten(from, upTo);
      expect(await statesOf(root)).toEqual(whole);
      expect(migrationFork(await readMigrations(root))).toEqual(
        migrationFork(await readMigrations(from)),
      );
      expect(await lines(root)).toBeLessThan(await lines(from));
    }
  });
});

test('an older sidecar edited by hand is named by drift and by doctor', async () => {
  const root = await rewritten(join(REPO, 'examples/dummy'), 1);
  await Bun.write(join(root, 'packages/db/package.json'), '{}\n');
  const [edited = '', child = ''] = (await readMigrations(root)).map(({ id }) => id).slice(-3);
  const json = (await sidecar(root, edited).json()) as Record<string, unknown>;
  await Bun.write(sidecar(root, edited), JSON.stringify({ ...json, base: 'another' }));
  // Its own parent is what it was, so only the one after it has something to say.
  expect(json['base']).not.toBe('another');
  for (const findings of [await checkSnapshotDrift(root), await checkMigrationSnapshots(root)]) {
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('X_MIGRATION_SNAPSHOT_EDITED');
    expect(findings[0]?.cause).toContain('.snapshot.json');
  }
  await Bun.write(sidecar(root, edited), JSON.stringify({ ...json, dropped: [] }));
  const [finding] = await checkSnapshotDrift(root);
  expect(finding?.cause).toContain(`${edited}.snapshot.json`);
  expect(finding?.cause).toContain(`"${child}"`);
});

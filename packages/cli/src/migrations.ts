// The app's SQL migrations, read off disk into `@ultimat3/db`'s own `Migration` shape. One reader,
// because the release phase and the developer must apply the identical list through the identical
// ledger — a deploy that migrated by some other route is a schema nobody can reconstruct.

// why: the migrations folder is a DIRECTORY, which `Bun.file().exists()` answers false for; Bun
// ships no path API, and `join` builds the paths under it.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Migration, SchemaDescription, SidecarJson } from '@ultimat3/db';
import { sidecarHash, snapshotChange, snapshotJson, snapshotStates } from '@ultimat3/db';

/** Where `x db gen` — the only writer — puts them. App-root-relative, POSIX. */
export const MIGRATIONS_DIR = 'packages/db/migrations';

/** What `<id>` changed of the schema, written by `x db gen` so the next one can diff against it. */
export const snapshotFileName = (id: string): string => `${id}.snapshot.json`;

/** The hash of the entity source `<id>` was generated from. `drift.ts` writes and reads it. */
export const hashFileName = (id: string): string => `${id}.hash`;

/**
 * `-- down` alone on a line splits a migration file. Anchored to the whole line so a comment that
 * merely mentions the word — `-- down migrations are required` — is not mistaken for the marker.
 */
const DOWN_MARKER = /^[ \t]*--[ \t]*down[ \t]*$/im;

/** `0000_initial` → the ledger id; `initial` → the name a conflict message prints. */
export const migrationName = (id: string): string => id.replace(/^\d+_/, '');

export function parseMigrationSql(id: string, sql: string): Migration {
  const marker = DOWN_MARKER.exec(sql);
  const up = (marker === null ? sql : sql.slice(0, marker.index)).trim();
  const down = marker === null ? '' : sql.slice(marker.index + marker[0].length).trim();
  return { id, name: migrationName(id), up, down };
}

/**
 * A snapshot that will not parse is *absent*, never a half-read one: the `up` beside it is still
 * the migration this app applies, so the file list stays whole. What that absence then means is
 * the caller's — `x db gen` refuses with `X_MIGRATION_SNAPSHOT_MISSING` when it is the newest
 * migration's, because there is nothing left to diff the entities against.
 */
async function sidecarJson(dir: string, id: string): Promise<unknown> {
  const file = Bun.file(join(dir, snapshotFileName(id)));
  return (await file.exists()) ? file.json().catch(() => undefined) : undefined;
}

/**
 * Writes the state `<id>` leaves as what it changed after `before`, and answers the file's path. Whole
 * when there is no state to change: the first migration, or one after a hand-written `.sql` alone.
 */
export async function writeSnapshot(
  root: string,
  id: string,
  state: SchemaDescription,
  before: Pick<Migration, 'id' | 'snapshot'> | undefined,
): Promise<string> {
  const file = `${MIGRATIONS_DIR}/${snapshotFileName(id)}`;
  const parent =
    before?.snapshot === undefined
      ? undefined
      : await sidecarJson(join(root, MIGRATIONS_DIR), before.id);
  const sidecar =
    before?.snapshot === undefined || parent === undefined
      ? state
      : snapshotChange(before.snapshot, state, { after: before.id, base: sidecarHash(parent) });
  await Bun.write(join(root, file), snapshotJson(sidecar));
  return file;
}

/**
 * Sorted by id, because that is the apply order and `pendingMigrations` re-sorts on the same key.
 * A missing directory is an empty list rather than a throw: an app can legitimately declare no
 * entity yet, and the count is reported so "nothing was applied" is never silent.
 *
 * `<id>.down.sql` is skipped and never read as a migration of its own. Migrations before 1.2.0
 * were hand-written as a `<id>.sql` / `<id>.down.sql` pair — a layout no generator ever produced
 * and this reader would have applied as a migration named `<id>.down`, dropping every table the
 * pair exists to reverse. One migration is one file, split by the `-- down` marker.
 */
export async function readMigrations(root: string): Promise<readonly Migration[]> {
  const dir = join(root, MIGRATIONS_DIR);
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for await (const file of new Bun.Glob('*.sql').scan({ cwd: dir })) {
    if (!file.endsWith('.down.sql')) files.push(file);
  }
  files.sort();
  const migrations: Migration[] = [];
  const sidecars: SidecarJson[] = [];
  for (const file of files) {
    const id = file.replace(/\.sql$/, '');
    migrations.push(parseMigrationSql(id, await Bun.file(join(dir, file)).text()));
    const json = await sidecarJson(dir, id);
    if (json !== undefined) sidecars.push({ id, json });
  }
  const states = snapshotStates(sidecars);
  return migrations.map((migration) => {
    const { snapshot, parent, trouble } = states.get(migration.id) ?? {};
    return {
      ...migration,
      ...(snapshot === undefined ? {} : { snapshot }),
      ...(parent === undefined ? {} : { snapshotParent: parent }),
      ...(trouble === undefined ? {} : { snapshotTrouble: trouble }),
    };
  });
}

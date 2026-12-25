// `x db gen`'s own precondition, asked as a diagnostic rather than met as a throw: a newest
// migration with no `.snapshot.json` leaves the next generation nothing to diff against, so it
// refuses before writing anything. `@ultimat3/db` owns both the condition (`declaredSchema`) and
// the wording, so this check and that refusal cannot disagree about one directory.

import { brokenSnapshot, declaredSchema, migrationSnapshotMissing } from '@ultimat3/db';
import { MIGRATIONS_DIR, readMigrations, snapshotFileName } from './migrations';
import { type Finding, findingFrom } from './output';

/**
 * Empty result = the next `x db gen` has something to start from. An app with no migrations at all
 * reports nothing: `declaredSchema([])` is the empty schema, which is a real answer and the state a
 * freshly scaffolded app is in before its first generation.
 *
 * One finding, never one per file. An older migration missing a sidecar is a fact about history only
 * while no later one builds on it: a parent that is gone or was edited moves the newest state too.
 */
export async function checkMigrationSnapshots(root: string): Promise<readonly Finding[]> {
  const migrations = await readMigrations(root);
  const broken = brokenSnapshot(migrations);
  if (broken !== undefined) return [{ ...findingFrom(broken), at: MIGRATIONS_DIR }];
  if (declaredSchema(migrations) !== undefined) return [];
  const id = migrations[migrations.length - 1]?.id ?? '';
  const file = `${MIGRATIONS_DIR}/${snapshotFileName(id)}`;
  return [{ ...findingFrom(migrationSnapshotMissing(id, file)), at: file }];
}

// Single responsibility: every way `X_MIGRATION_ROLLING_UNSAFE` is raised, and the path each one
// prints. One code, because all of them are one fact: the previous release is still running. Apart
// from `migration-errors.ts` for its size, and because this one reads `rolling.ts`'s vocabulary.

import { renderFixShellArg } from '@ultimat3/core';
import { DbError } from './errors';
import type { ColumnDescription } from './introspect';
import { migrationNameArg } from './primary-key';
import type { RetireAndContract, RollingUnsafeStatement } from './rolling';

const CODE = 'X_MIGRATION_ROLLING_UNSAFE';

const WHY = Object.freeze({
  none: '',
  required: '; it is required, so it is made optional one release earlier',
  key: '; it is in the primary key, so the key moves off it first, and then it is made optional',
});

/**
 * The path, whole, once. Followed verbatim it ends with the column gone and neither release ever
 * having read a column that was not there (`retired.live.test.ts`). Every name is from a sidecar,
 * an entity or a migration's text, so it reaches the command through the shell screen.
 */
function twoReleases(entity: string, column: string): string {
  const c = renderFixShellArg(column, '<column>');
  return (
    `entity('${renderFixShellArg(entity, '<entity>')}', { retired: ['${c}'] })   # then x db gen "retire ${c}", deploy, ` +
    `then remove it from retired and x db gen "drop ${c}" --allow-destructive`
  );
}

/** Why the new release's inserts could not leave a column out, or `null`: the database fills it. */
export type StandsInTheWay = 'key' | 'required' | null;

/**
 * The releases before the two: the column back in the entity, of the type it was, and optional. A key
 * column cannot be optional, so the key moves to another one first.
 */
function relaxFirst(entity: string, column: string, type: string, stands: StandsInTheWay): string {
  if (stands === null) return '';
  const c = renderFixShellArg(column, '<column>');
  const on = `entity('${renderFixShellArg(entity, '<entity>')}')`;
  const move = `.primaryKey()   # on another column of ${on}, with ${c} back in columns and out of the key; then x db gen "move the key off ${c}", deploy; then `;
  const relax = `${c}: <the ${renderFixShellArg(type, 'same')} column it was>.nullable()   # back on ${on}; then x db gen "relax ${c}", deploy; then `;
  return stands === 'key' ? `${move}${relax}` : relax;
}

/**
 * `x db gen`: a column left the entity with no `retired` in between. One the new release's inserts
 * cannot leave out (`stands`) is relaxed first, and out of the key before that: said here, because the author who learns
 * it from `retiredColumnRequired` has already followed one printed line into a second refusal.
 * `instead` is what goes before all of it (`renameInstead`), or nothing.
 */
export const columnDropNotRetired = (
  entity: string,
  table: string,
  { name: column, dataType }: Pick<ColumnDescription, 'name' | 'dataType'>,
  migration: string,
  stands: StandsInTheWay,
  instead: string,
): DbError =>
  new DbError({
    code: CODE,
    cause:
      `dropping "${table}"."${column}" in the release that stops declaring it fails every read and ` +
      'insert of the pods still running the previous release, which name it (X_DB_SCHEMA_STALE)' +
      WHY[stands ?? 'none'],
    fix: `${instead}${relaxFirst(entity, column, dataType, stands)}${twoReleases(entity, column)} — one instance that stops before the next starts: x db gen ${migrationNameArg(migration)} --allow-destructive --rolling-unsafe`,
    meta: { table, column },
  });

/**
 * `x db gen`: a plain column declared generated is dropped and added back computed
 * (`regenerate`), with no `retired` in between. The same fact as `columnDropNotRetired` from the
 * other side: the previous release still WRITES it. `migration` is the name as given: this one
 * prints it back as the argument it was (`migrationNameArg`), so the command can be pasted.
 */
export const columnRebuildNotRetired = (
  entity: string,
  table: string,
  column: string,
  migration: string,
): DbError => {
  const c = renderFixShellArg(column, '<column>');
  const gen = `x db gen ${migrationNameArg(migration)} --allow-destructive`;
  return new DbError({
    code: CODE,
    cause:
      `making "${table}"."${column}" a generated column drops it and adds it back computed, and the ` +
      'pods still running the previous release write it: Postgres refuses a value for a generated column (428C9)',
    fix: `entity('${renderFixShellArg(entity, '<entity>')}', { retired: ['${c}'] })   # with ${c} out of columns; then x db gen "retire ${c}", deploy, then declare it generated and ${gen} — one instance that stops before the next starts: ${gen} --rolling-unsafe`,
    meta: { table, column },
  });
};

/** `retired` names what no migration recorded, or a column the entity still declares. */
export const retiredNameUnknown = (entity: string, table: string, column: string): DbError =>
  new DbError({
    code: CODE,
    cause: `entity "${entity}" retires "${column}", and "${table}" records no such column to retire, or still declares it`,
    fix: `entity('${renderFixShellArg(entity, '<entity>')}', { retired: [] })   # drop "${renderFixShellArg(column, '<column>')}" from retired: list only a column the newest migration records and columns no longer declares`,
    meta: { table, column },
  });

/** The new release omits it from every insert, so the database must be able to fill it. */
export const retiredColumnRequired = (
  entity: string,
  table: string,
  { name: column, dataType }: Pick<ColumnDescription, 'name' | 'dataType'>,
  stands: StandsInTheWay,
): DbError =>
  new DbError({
    code: CODE,
    cause:
      `"${table}"."${column}" is NOT NULL with no default or part of the primary key, so an ` +
      'insert from the release that retires it would fail: that release no longer writes it',
    fix: `${relaxFirst(entity, column, dataType, stands)}retire it`,
    meta: { table, column },
  });

/** The drop this retire promises would be `2BP01` at apply, so it is refused while it is cheap. */
export const retiredColumnReferenced = (entity: string, table: string, column: string): DbError =>
  new DbError({
    code: CODE,
    cause: `"${table}"."${column}" is the target of a foreign key an entity still declares, so the drop that follows this retire could never apply (2BP01)`,
    fix: `references(() => target.id)   # repoint or remove every references() to "${renderFixShellArg(column, '<column>')}" of entity('${renderFixShellArg(entity, '<entity>')}'), then x db gen`,
    meta: { table, column },
  });

/**
 * What a rename written by hand is told: the name the code uses is the entity's to change, and the
 * database's stays. Never the drop's path, which is the one way to lose what a rename kept.
 */
function keptInPlace(first: RollingUnsafeStatement): string {
  const old = renderFixShellArg(first.column ?? undefined, '<the old name>');
  // Its sidecar records the new name too, so the file goes whole and what else it did is written anew.
  const again =
    'then, only if x db status --json shows this migration pending on every database, delete it and run x db gen, which writes again whatever else the entities changed (carry over what was written by hand): no';
  return first.kind === 'rename-table'
    ? `table: '${old}'   # on the renamed entity(), ${again} row moves, and the pods of both releases read it`
    : `.column('${old}')   # on the renamed property of ${renderFixShellArg(first.table, '<entity>')}, ${again} data moves, and the pods of both releases read it`;
}

const STATED: Readonly<Record<RollingUnsafeStatement['kind'], string>> = {
  'drop-column': 'drops a column no earlier migration retired',
  'rename-column': 'renames a column the previous release still names',
  'rename-table': 'renames a table the previous release still names',
};

/** The gate's half, over a committed file. One per migration, as `migrationDestructive` is. */
export const migrationRollingUnsafe = (
  file: string,
  first: RollingUnsafeStatement,
  more = 0,
): DbError =>
  new DbError({
    code: CODE,
    cause: `${file} ${STATED[first.kind]}${more === 0 ? '' : ` (and ${more} more)`}: ${first.statement}`,
    fix: `${first.kind === 'drop-column' ? twoReleases(first.table, first.column ?? '<column>') : keptInPlace(first)} — one instance that stops before the next starts: add the line "-- rolling-unsafe: true" to ${file} before it is applied`,
    meta: { file, kind: first.kind, table: first.table, column: first.column },
  });

/** `migrate()`, before the first BEGIN: both are fine, both in one deploy is not. */
export const retireAndContractTogether = (pair: RetireAndContract): DbError =>
  new DbError({
    code: CODE,
    cause:
      `migrations "${pair.retire}" and "${pair.contract}" retire and drop "${pair.table}"."${pair.column}" in ` +
      'one deploy, so the pods of the release before them meet the drop; nothing was applied',
    fix: `git log --oneline -- packages/db/migrations   # deploy the build whose newest migration is the retire, then this one`,
    meta: { retire: pair.retire, contract: pair.contract },
  });

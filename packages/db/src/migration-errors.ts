// Single responsibility: the refusals a MIGRATION earns — the lock it could not take, a ledger that
// disagrees with this build, a plan that cannot be reversed, a plan that destroys rows without
// saying so, a snapshot never written, a view in a retype's way, a concurrent build.
//
// Split out of `errors.ts` only because that file reached the 500-line ceiling, exactly as
// `invariant-errors.ts` was: every code below is still declared, titled and registered there, and
// `DbError` is still the one class. One direction only — nothing here is imported back.

import { renderFixShellArg, singleLine, stringField } from '@ultimat3/core';
import { DESTRUCTIVE_CAUSE, DESTRUCTIVE_MARKER, type DestructiveStatement } from './destructive';
import { DbError, type DbErrorCode } from './errors';
import { embeddedDev, embeddedResetFix } from './migrate-dev-fix';
import type { ForkCollision, MigrationFork } from './migration-fork';
import { statementExcerpt } from './statement-excerpt';

/** Where `x new` puts an app's migrations: this package names the files, the CLI reads them. */
export const APP_MIGRATIONS_DIR = 'packages/db/migrations';

/**
 * The migration advisory lock was still held when the wait ran out. `pg_advisory_lock` blocks with
 * no timeout, so a migrator wedged on a partition — or OOM-killed with its backend still alive —
 * left `helm upgrade --wait` sitting inside one statement, printing nothing, with the job never
 * failing so `backoffLimit` never fired. A bounded `pg_try_advisory_lock` poll turns that into an
 * exit code.
 */
export const migrateConcurrent = (lockKey: number, waitedMs: number): DbError =>
  new DbError({
    code: 'X_MIGRATE_CONCURRENT',
    cause:
      `another session still holds pg_advisory_lock(${lockKey}) after waiting ${waitedMs}ms, ` +
      'so this migrator refused rather than block a deploy forever',
    fix: `psql "$DATABASE_URL" -c "select pid, application_name, state from pg_stat_activity join pg_locks using (pid) where locktype = 'advisory'"   # pg_terminate_backend(pid) the wedged migrator, then: x db migrate`,
    meta: { lockKey, waitedMs },
  });

export const migrationConflict = (cause: string, fix: string): DbError =>
  new DbError({ code: 'X_MIGRATION_CONFLICT', cause, fix });

export const migrationIrreversible = (cause: string, fix: string): DbError =>
  new DbError({ code: 'X_MIGRATION_IRREVERSIBLE', cause, fix });

/**
 * A view standing in the way of a retype, refused one statement before Postgres would have.
 *
 * `restore` is the caller's, the way `migrationIrreversible`'s `fix:` is: it is a pair of
 * `psql "$DATABASE_URL" -c '…'` invocations — the shape `migrationConflict` above already writes —
 * built out of live catalog values through `identifier()`. This file may not import `sql.ts`: that
 * module imports `identifierUnsafe` from here, and an import cycle around the module whose
 * evaluation REGISTERS every code is not a cycle worth having for one quoted name.
 */
export const migrationViewDepends = (
  view: string,
  table: string,
  column: string,
  restore: string,
): DbError =>
  new DbError({
    code: 'X_MIGRATION_VIEW_DEPENDS',
    cause:
      `view "${view}" is compiled against "${table}"."${column}", which this migration retypes; ` +
      'Postgres answers 0A000 and rolls the whole migration back',
    fix: restore,
    meta: { view, table, column },
  });

/**
 * A rollback step count this build cannot honour. `steps` reaches `Array.prototype.slice`, where a
 * negative count counts from the END: `steps: -1` selected every applied migration except the
 * newest and reversed four of five, which is the one class of mistake a rollback cannot undo.
 * Refused rather than coerced, exactly as `DATABASE_POOL_MAX` is — a number silently reinterpreted
 * as a different one is the failure a validated argument exists to prevent.
 */
export const rollbackStepsInvalid = (received: number): DbError =>
  new DbError({
    code: 'X_INVARIANT',
    cause: `rollback was asked to reverse ${String(received)} migrations, which is not a positive integer`,
    fix: 'rollback({ migrations, steps: 1 })   # a whole number of migrations, newest first',
    meta: { steps: received },
  });

/**
 * `packages/db/migrations/0000_initial.snapshot.json` → `packages/db/migrations/0000_initial` —
 * the stem every file that one migration owns shares, so `<stem>.*` is one `rm` argument.
 */
const snapshotStem = (file: string): string => file.replace(/\.snapshot\.json$/, '');

/**
 * `20260817120000_add_posts` → `add_posts`, the argument `x db gen` takes. The name is free text
 * and only ever labels a *new* id, so an id carrying no stamp answers with itself rather than with
 * the empty string — a `fix:` ending in `x db gen ""` is a command that cannot be run.
 */
const migrationNameOf = (id: string): string => id.replace(/^\d+_/, '') || id;

/**
 * Can a command spell this value at all? `renderFixShellArg` (`@ultimat3/core`) answers the
 * placeholder for anything a shell would READ, so a value that comes back unchanged is one that
 * travels verbatim. `shellInertIdentifier` is `sql.ts`'s answer to the same question and is
 * deliberately not used here: that module imports `identifierUnsafe` from this one, and an import
 * cycle around the module whose evaluation REGISTERS every code is not a cycle worth having.
 */
const shellSpellable = (value: string): boolean =>
  value !== '' && renderFixShellArg(value, '') === value;

/**
 * The sidecar every generated migration writes is what the *next* generation diffs against, so a
 * newest migration without one leaves nothing to diff. Refused rather than defaulted to the empty
 * schema, which would generate `create table` for every table the database already holds.
 */
export const migrationSnapshotMissing = (id: string, file: string): DbError => {
  // Both values are FILENAME text — `parseMigrationSql` reads the id off the file — so whoever can
  // add a file to the migrations directory picks what a reader pastes, and `rm` is the one command
  // in this package that cannot be taken back. The name lands inside SHELL DOUBLE QUOTES, where
  // `$(…)` and a backtick substitute before `x` is reached at all, and a migration description has
  // no quoted form that would make a hostile one safe to pass. So the whole line degrades to prose
  // rather than half of it being escaped — the same screen and the same degradation `unknownSchema`
  // (`drift-findings.ts`) runs on the same condition. A `rm` whose argument was substituted away
  // still reads as a command, and now removes something else.
  // Each value below is screened where it is spliced as well, and `spellable` is what makes the
  // screen's placeholder unreachable: a line is spelled whole or not at all.
  const spellable =
    shellSpellable(file) &&
    shellSpellable(snapshotStem(file)) &&
    shellSpellable(migrationNameOf(id));
  return new DbError({
    code: 'X_MIGRATION_SNAPSHOT_MISSING',
    cause: singleLine(
      `migration "${id}" records no schema snapshot (${file}), so there is nothing to diff against`,
    ),
    // Two remedies, both commands, in the order they are safe to try. "restore from version
    // control" alone was neither: on a scaffolded app the sidecar was never written, so there is
    // nothing to restore — and the drift this refusal answers named `x db gen` as *its* fix, so
    // the two errors pointed at each other and an app's first migration had no way out.
    // `x db gen` is named only *after* the files it would trip over are gone.
    fix: spellable
      ? `git checkout -- ${renderFixShellArg(file, '')}   # or, if it was never written and no database applied this migration: ` +
        `rm ${renderFixShellArg(snapshotStem(file), '')}.* && x db gen "${renderFixShellArg(migrationNameOf(id), '')}"`
      : `git status --short -- "*.snapshot.json"   # shows the sidecar that is gone: restore the .snapshot.json committed beside this migration, or, unless a database applied it, delete every file that migration owns and rerun x db gen with its description — the file named in this error's cause carries a backtick, a dollar sign, a quote, a backslash or whitespace, so no command here can spell it`,
    meta: { id, file },
  });
};

const sidecarOf = (id: string): string => `${APP_MIGRATIONS_DIR}/${id}.snapshot.json`;

/**
 * `id`'s sidecar changes the state of `after`, and that one's sidecar is not here. The same code as a
 * newest migration without a sidecar, and the same way out: bring the file back, or generate again.
 */
export const migrationSnapshotParentMissing = (id: string, after: string): DbError => {
  // A line is spelled whole or not at all, as in `migrationSnapshotMissing`.
  const spellable = [sidecarOf(after), sidecarOf(id), migrationNameOf(id)].every(shellSpellable);
  return new DbError({
    code: 'X_MIGRATION_SNAPSHOT_MISSING',
    cause: singleLine(
      `migration "${id}" records what it changed after "${after}", and no readable ${after}.snapshot.json is here to change`,
    ),
    fix: spellable
      ? `git checkout -- ${renderFixShellArg(sidecarOf(after), '')}   # or, if that migration is gone for good and no database applied ${id}: ` +
        `rm ${renderFixShellArg(snapshotStem(sidecarOf(id)), '')}.* && x db gen "${renderFixShellArg(migrationNameOf(id), '')}"`
      : 'git status --short -- "*.snapshot.json"   # shows the sidecar that is gone: restore it, or delete every file of the migration this error names first, unless a database applied it, and rerun x db gen with its description',
    meta: { id, after },
  });
};

/**
 * A sidecar of a form this release does not know. The file is whole and the migration right: only the
 * install is behind, so nothing here names a command that restores or deletes one.
 */
export const migrationSnapshotNewer = (id: string, needs: string): DbError =>
  new DbError({
    code: 'X_MIGRATION_SNAPSHOT_MISSING',
    cause: singleLine(
      `${id}.snapshot.json was written by a newer release (it needs ${needs}), and the one installed here cannot read it`,
    ),
    fix: 'bun install   # brings the release package.json asks for. If package.json still asks for the older one, merge the branch that upgraded it. Delete no migration',
    meta: { id, needs },
  });

/**
 * An older sidecar edited by hand, or repaired by `--merge-fork` under a branch stacked on it. The
 * states after it are made of it, so nobody else would say which file moved them.
 */
export const migrationSnapshotEdited = (id: string, after: string): DbError =>
  new DbError({
    code: 'X_MIGRATION_SNAPSHOT_EDITED',
    cause: singleLine(
      `${after}.snapshot.json is not what it was when "${id}" was generated after it: edited by hand, or merged with another branch since`,
    ),
    fix: `git log -p -- ${renderFixShellArg(sidecarOf(after), '"*.snapshot.json"')}   # restore an edit nobody meant. If the file is right as it stands: x db gen --merge-fork, which changes no SQL`,
    meta: { id, after },
  });

/** A refusal stays readable however far the branches diverged; `meta` carries the counts. */
const FORK_CAUSES_SHOWN = 3;

/** Each cause on one line: a name or id read off a file never adds a line of its own (`fix:`). */
function forkCauses(fork: MigrationFork): readonly string[] {
  return forkCauseLines(fork).map(singleLine);
}

function forkCauseLines(fork: MigrationFork): readonly string[] {
  const label = (kind: string, table: string, name: string): string =>
    kind === 'table' || kind === 'view' ? `${kind} "${name}"` : `${kind} "${table}"."${name}"`;
  return [
    ...fork.collisions.map(
      (entry) =>
        `${entry.again} ${
          entry.missing === true
            ? `needs ${label(entry.is ?? entry.kind, entry.table, entry.name)}, which ${entry.first} dropped or renamed`
            : `creates ${label(entry.is ?? entry.kind, entry.table, entry.name)} again after ${entry.first}`
        }, so the chain cannot replay`,
    ),
    ...fork.lost.map(
      (entry) =>
        `${fork.newest}.snapshot.json omits ${label(entry.kind, entry.table, entry.name)}, which ${entry.recordedBy} recorded and no migration removes`,
    ),
    ...fork.stale.map(
      (entry) =>
        `${fork.newest}.snapshot.json still records ${label(entry.is ?? entry.kind, entry.table, entry.name)}, which ${entry.droppedBy} removed`,
    ),
    ...(fork.unresolvedIndexes ?? []).map(
      (entry) =>
        `${entry.by} drops index "${entry.name}" by its bare name, which more than one schema holds, so no merge can tell which one is gone`,
    ),
    ...(fork.staleIndexes ?? []).map(
      (entry) =>
        `${fork.newest}.snapshot.json still records ${label('index', entry.table, entry.name)}, which ${entry.droppedBy} dropped`,
    ),
  ];
}

/**
 * The status check comes first because no file says whether a migration ran, and a migration some
 * database applied must never be deleted. Prose after the command, as `migrationSnapshotMissing`
 * degrades: an id a shell would read stays out of the line entirely.
 */
function forkCollisionFix({ first, again, missing }: ForkCollision): string {
  const named = shellSpellable(first) && shellSpellable(again);
  const later = named ? again : 'the later migration named in this error';
  const earlier = named ? first : 'the earlier one';
  return (
    `x db status --json   # on every database this app runs against: ${later} ${missing === true ? `needs what ${earlier} took away` : `repeats what ${earlier} created`}. ` +
    `Only if data.pending lists ${later} on all of them was it never applied: remove its .sql, .snapshot.json and .hash from packages/db/migrations, then run x db gen --merge-fork. ` +
    `If any database applied it, keep all three files and make the same check for ${earlier}; if each was applied somewhere, keep both, those databases disagree and need a hand-written reconciliation`
  );
}

/**
 * Two branches generated from one parent and were merged. Merging repairs the sidecar and touches
 * no SQL, so it is the fix whether or not either migration was applied: the checksum covers `up`
 * alone. Only a collision needs a migration gone, and only one no database has applied.
 */
export const migrationForked = (fork: MigrationFork): DbError => {
  const causes = forkCauses(fork);
  const hidden = causes.length - FORK_CAUSES_SHOWN;
  const collision = fork.collisions[0];
  const unresolved = fork.unresolvedIndexes?.[0];
  return new DbError({
    code: 'X_MIGRATION_FORKED',
    cause:
      'two branches generated migrations from one parent and were merged: ' +
      causes.slice(0, FORK_CAUSES_SHOWN).join('; ') +
      (hidden > 0 ? `; and ${hidden} more` : ''),
    fix:
      unresolved !== undefined && collision === undefined
        ? 'x db status --json   # on every database: if data.pending lists the migration this error names on all of them, write the schema into its bare-name drop index or alter index (drop index <schema>.<name>). If any applied it, keep its SQL (its checksum covers it) and add the index of the schema it did NOT drop to that migration\'s .snapshot.json, which no checksum covers: under "changed", or "tables" in an older file. Then run x db gen --merge-fork'
        : collision === undefined
          ? 'x db gen --merge-fork   # records in the newest .snapshot.json what the merged migrations really build; no SQL changes and no migration is deleted, so it is safe after either was applied'
          : forkCollisionFix(collision),
    meta: {
      newest: fork.newest,
      lost: fork.lost.length,
      stale: fork.stale.length + (fork.staleIndexes?.length ?? 0),
      collisions: fork.collisions.length,
      unresolved: fork.unresolvedIndexes?.length ?? 0,
    },
  });
};

/**
 * One error per file, never one per statement: the marker declares the whole migration, so a
 * second finding would repeat an instruction the first already gave. `file` is app-relative and
 * arrives from the caller — `db` is tier 1 and does not know where an app keeps its migrations.
 *
 * Irreversible and destructive are two questions. `X_MIGRATION_IRREVERSIBLE` refuses to *generate*
 * a plan whose `down` cannot restore the rows; this one refuses to *ship* a plan whose `up`
 * destroys them without saying so — a retype is reversible in DDL and still rewrites every row.
 */
export const migrationDestructive = (
  file: string,
  first: DestructiveStatement,
  more = 0,
): DbError =>
  new DbError({
    code: 'X_MIGRATION_DESTRUCTIVE',
    cause:
      `${file} ${DESTRUCTIVE_CAUSE[first.kind]} and does not declare it` +
      `${more === 0 ? '' : ` (and ${more} more destructive)`}: ${first.statement}`,
    fix: `x db gen "<name>" --allow-destructive   # regenerate it — or add the line "${DESTRUCTIVE_MARKER}" to ${file}`,
    meta: { file, kind: first.kind, statements: more + 1 },
  });

/**
 * A concurrent index statement in a migration the runner would wrap in a transaction, refused
 * BEFORE `BEGIN` — Postgres answers `25001` only after the transaction is open, in words that name
 * neither the migration nor the marker that fixes it. `-- transaction: false` is the marker
 * (`concurrent-index.ts`); the path is the one directory `x db gen` writes, `packages/db/migrations`.
 * The id is FILENAME text, so it reaches the command through `renderFixShellArg`.
 */
export const migrationConcurrentInTransaction = (id: string, statement: string): DbError =>
  new DbError({
    code: 'X_MIGRATION_CONCURRENT_IN_TRANSACTION',
    cause:
      `migration "${id}" runs inside a transaction and holds a statement Postgres refuses there ` +
      `(25001): ${statementExcerpt(statement)}`,
    // The marker is spelled out rather than spliced: it is `NO_TRANSACTION_MARKER`, and
    // `concurrent-index.ts` imports nothing from here, but a constant in the command position is
    // one the shell-argument screen cannot tell from caller input.
    fix: `sed -i '1i -- transaction: false' packages/db/migrations/${renderFixShellArg(id, '<id>')}.sql   # before it is applied — or move the statement into a migration of its own`,
    meta: { id },
  });

/**
 * The same statement in a `-- transaction: false` file, between the block that reads what was granted
 * on a view and the one that gives it again: those are one transaction in every file, since a right
 * taken away between two would be given back. Before the first statement is sent. `down` is covered by
 * no checksum, so there the file may be changed after it was applied.
 */
export const migrationConcurrentInRebuild = (
  id: string,
  statement: string,
  direction: 'up' | 'down',
): DbError => {
  const file = `packages/db/migrations/${renderFixShellArg(id, '<id>')}.sql`;
  return new DbError({
    code: 'X_MIGRATION_CONCURRENT_IN_TRANSACTION',
    cause:
      `migration "${id}" rebuilds a view, from its first "ultimate_view_grants" block to its last in ` +
      `one transaction, and holds a statement between them that Postgres refuses there (25001): ${statementExcerpt(statement)}`,
    fix:
      direction === 'up'
        ? `x db status --json   # it is pending; then move that statement below the last "ultimate_view_grants" block in ${file}, and x db migrate`
        : `x db rollback   # once that statement stands below the last "ultimate_view_grants" block under -- down in ${file}`,
    meta: { id },
  });
};

/**
 * A concurrent index build on a PARTITIONED parent, which Postgres refuses (`0A000`) — reached as
 * a bare `X_DB_STATEMENT_FAILED` that named the refusal and not the sequence that replaces it.
 * `sourceError` keeps the server's own error, SQLSTATE included. The sequence is pg_dump's: each
 * partition built concurrently, the parent's index `on only` (instant, no rows), then attached.
 */
export const migrationConcurrentPartitioned = (
  id: string,
  statement: string,
  sourceError: unknown,
): DbError =>
  new DbError({
    code: 'X_MIGRATION_CONCURRENT_PARTITIONED',
    cause:
      `migration "${id}" builds an index concurrently on a partitioned table, which Postgres ` +
      `refuses (0A000): ${statementExcerpt(statement)}`,
    // Three pieces, each opening with the statement it is: the parent's index is attached to,
    // never built over, so `on only` is instant and valid once every partition's is attached.
    fix:
      'CREATE INDEX CONCURRENTLY <index>_<partition> ON <partition> (<columns>);   # per partition, then ' +
      'CREATE INDEX <index> ON ONLY <parent> (<columns>);   # then, per partition, ' +
      'ALTER INDEX <index> ATTACH PARTITION <index>_<partition>;   # in a -- transaction: false migration',
    meta: { id, sqlState: '0A000' },
    sourceError,
  });

export interface RowsHoldNull {
  readonly id: string;
  readonly table: string;
  readonly column: string;
  readonly sourceError: unknown;
}

/**
 * A column the entity made required while rows still hold NULL in it: the generated step's own scan
 * refused (`not-null-contract.ts`). Bare, it read as a CHECK the author never wrote, and its fix
 * asked for psql and a `DATABASE_URL` the embedded database has neither of. The pending step stays
 * ahead of every later migration, so making the column optional again changes nothing by itself —
 * which is why the embedded line rebuilds: it ends the wait whichever way the author goes.
 */
export const migrationRowsHoldNull = (held: RowsHoldNull): DbError => {
  const { id, table, column, sourceError } = held;
  const file = `packages/db/migrations/${renderFixShellArg(id, '<id>')}.sql`;
  const inTable = renderFixShellArg(table, '<table>');
  const inColumn = renderFixShellArg(column, '<column>');
  return new DbError({
    code: 'X_DB_STATEMENT_FAILED',
    cause:
      `[SQLSTATE 23514] migration "${id}" makes "${table}"."${column}" required, and rows of ` +
      `"${table}" hold NULL in it; every later migration waits behind this one`,
    fix: embeddedDev()
      ? embeddedResetFix(
          `an empty table has no NULL to refuse; to keep the rows, put update "${inTable}" set "${inColumn}" = <value> where "${inColumn}" is null; above the validate line of ${file} and run x db migrate`,
        )
      : `psql "$DATABASE_URL" -c 'update "${inTable}" set "${inColumn}" = <value> where "${inColumn}" is null'   # with a value for those rows, then run the migration again: this step picks up where it stopped`,
    meta: { id, table, column, sqlState: '23514' },
    sourceError,
  });
};

/** The two codes a script's own SQL earns: the text or the names in it, not the rows or the server. */
const SCRIPT_REFUSED: ReadonlySet<string> = new Set(['X_DB_STATEMENT_FAILED', 'X_DB_SCHEMA_STALE']);

/**
 * A migration's statement the server refused, told at the file that holds it. The refusal quoted
 * the statement and named no file, and a missing relation in a script was answered `x db gen`,
 * which does not touch that script. `line` is the statement's, in the file. `undefined` for every
 * other failure: its own fix stands.
 */
export const migrationStatementRefused = (
  id: string,
  line: number,
  error: unknown,
): DbError | undefined => {
  if (!(error instanceof DbError) || !SCRIPT_REFUSED.has(error.code)) return undefined;
  const file = `packages/db/migrations/${renderFixShellArg(id, '<id>')}.sql`;
  // What to do about it, where the server knows: the blocks `x db gen` writes say it there.
  const hint = stringField(error.sourceError, 'hint');
  const cause = `${String(error.cause)}${hint === undefined || hint === '' ? '' : ` — hint: ${singleLine(hint)}`}`;
  return new DbError({
    code: error.code as DbErrorCode,
    cause: `migration "${singleLine(id)}": ${cause}`,
    fix: `edit ${file}:${line} — correct the statement the cause quotes; then: x db migrate`,
    meta: { ...error.meta, id, line },
    sourceError: error.sourceError,
  });
};

// Single responsibility: prove the live schema and the migration ledger agree. Drift is the
// failure an agent creates most often — it edits a table by hand, the next deploy diverges, and
// nothing complains until production. The rendered `X_DB_DRIFT` output is byte-for-byte pinned
// by the framework contract; `x verify` fails on it and `--json` carries every difference.

import { singleLine } from '@ultimat3/core';
import { baseClient, type DbClient } from './client';
import { APPEND_ONLY_DRIFT_CODE, compareAppendOnly } from './drift-append-only';
import type { DriftDifference, DriftKind } from './drift-findings';
import {
  changedColumn,
  changedForeignKey,
  changedPrimaryKey,
  missingCheck,
  notValidConstraint,
  unexpectedColumn,
  unexpectedTable,
  unknownSchema,
} from './drift-findings';
import { keyPartsChange, ownsDirection, ownsKeys } from './drift-index-keys';
import {
  changedIndex,
  missingColumn,
  missingForeignKey,
  missingIndex,
  missingTable,
} from './drift-missing';
import { compareRowSecurity, ROW_SECURITY_DRIFT_CODE } from './drift-row-security';
import { compareTriggers, LIFECYCLE_DRIFT_CODE, RETAIN_DRIFT_CODE } from './drift-triggers';
import { DbError, type DbErrorCode } from './errors';
import { foreignKeyTarget, onDeleteRule } from './foreign-key';
import { indexMethodOf } from './index-method';
import {
  findTable,
  introspectSchema,
  type SchemaDescription,
  type TableDescription,
} from './introspect';
import { type LedgerRow, type Migration, readLedger } from './migrate';
import { partitionSetupIn } from './partition-written';
import { sameColumns } from './primary-key';
import { schemaLockedIn, tenantPoliciesIn } from './row-security-written';

// Re-exported explicitly, never `export *`: `src/index.ts` publishes both from `'./drift'`, so the
// split is invisible to `@ultimat3/db`'s public surface and no consumer moves with it.
export type { DriftDifference, DriftKind } from './drift-findings';

export interface DriftReport {
  readonly ok: boolean;
  readonly differences: readonly DriftDifference[];
}

/**
 * Indexes migrations declare, against the ones the catalog holds — by column list and by
 * uniqueness, which is what caught a composite index rebuilt with its columns the other way round
 * while `ok: true` said the schema agreed.
 *
 * Only the declared side is judged. A live index no snapshot names is **not** drift: Postgres
 * creates one for every primary key and every unique constraint, no migration declares those, and
 * an index a DBA added is a planner decision rather than a schema divergence — reporting them
 * would be eight findings against a correct database, which is how a drift check earns being
 * ignored (`appTables` exists for the same reason).
 *
 * Three of the four parts of an index are compared here; the fourth never will be. The predicate's
 * **text** is uncomparable and stays so — the catalog answers its own rewriting of the expression
 * (`(deleted_at IS NULL)`) where the snapshot holds the author's spelling (`deleted_at is null`),
 * and normalising that means shipping an expression parser to compete with the server's. `x db gen`
 * compares the text instead, where both sides are generated (`redefineIndex`).
 *
 * Its **presence** is not text but a boolean, and the direction is a closed enum on both sides, so
 * both are compared: a partial index recreated as a total one silently widens the constraint, and
 * a `desc` index rebuilt ascending by hand serves a feed's newest page off the wrong end. `asc` is
 * normalised to `null` first — `createIndex` writes `"col" asc`, which Postgres stores as
 * not-descending, so the raw values differ on every ascending index in a correct database.
 *
 * The **access method** is compared for the same reason and normalised the same way (`indexMethodOf`,
 * absent = `btree`). Without it an emitter that can write `using gin` ships a btree for a declared
 * GIN index and nothing anywhere says so — a declared-and-never-wired key, which is worse than the
 * missing capability, and the reason `using` could not land in `@ultimat3/entity` before it landed
 * here.
 */
function compareIndexes(live: TableDescription, expected: TableDescription): DriftDifference[] {
  const differences: DriftDifference[] = [];
  const present = new Map(live.indexes.map((index) => [index.name, index]));
  for (const index of expected.indexes) {
    const counterpart = present.get(index.name);
    if (counterpart === undefined) {
      differences.push(missingIndex(live.schema, live.name, index));
      continue;
    }
    // The method first, and before the column list: a GIN index and a btree over the same column
    // are not the same index with a detail different, they are two structures the planner uses for
    // different operators — `@>` on a jsonb column is a sequential scan on the wrong one. Both
    // sides go through `indexMethodOf`, so a snapshot that predates the field and an index the
    // catalog reports as `btree` agree instead of reporting drift on a correct database.
    if (indexMethodOf(counterpart) !== indexMethodOf(index)) {
      differences.push(
        changedIndex(
          live.schema,
          live.name,
          index,
          counterpart,
          `is a ${indexMethodOf(counterpart)} index`,
        ),
      );
      continue;
    }
    // The key parts past a plain column list (`drift-index-keys.ts`): an expression key, per-key
    // directions, INCLUDE, the operator class. Asked before the column list, which an expression
    // key's catalog spelling could never equal.
    const keyChange = keyPartsChange(counterpart, index);
    if (keyChange !== null) {
      differences.push(changedIndex(live.schema, live.name, index, counterpart, keyChange));
      continue;
    }
    if (!ownsKeys(index) && counterpart.columns.join(',') !== index.columns.join(',')) {
      differences.push(
        changedIndex(
          live.schema,
          live.name,
          index,
          counterpart,
          `covers (${counterpart.columns.join(', ')})`,
        ),
      );
      continue;
    }
    if (counterpart.unique !== index.unique) {
      differences.push(
        changedIndex(
          live.schema,
          live.name,
          index,
          counterpart,
          counterpart.unique ? 'is unique' : 'is not unique',
        ),
      );
      continue;
    }
    if (
      !ownsDirection(counterpart, index) &&
      (counterpart.order ?? 'asc') !== (index.order ?? 'asc')
    ) {
      differences.push(
        changedIndex(
          live.schema,
          live.name,
          index,
          counterpart,
          counterpart.order === 'desc' ? 'is descending' : 'is ascending',
        ),
      );
      continue;
    }
    if ((counterpart.where === null) !== (index.where === null)) {
      differences.push(
        changedIndex(
          live.schema,
          live.name,
          index,
          counterpart,
          counterpart.where === null ? 'covers every row' : 'is partial',
        ),
      );
    }
  }
  return differences;
}

/**
 * Foreign keys migrations declare, against the ones the catalog holds — matched on **where the key
 * points**, never on its name. `snapshotOf` names one the way Postgres names an inline `references`
 * clause (`posts_org_id_fkey`), a hand-written migration may have said `constraint fk_posts_org`,
 * and a constraint that points the same columns at the same table is the same constraint whatever
 * it is called; comparing the name would report drift on a database that is exactly right.
 *
 * `onDelete` **is** compared now, through `onDeleteRule`. It is not part of a key's identity — a
 * key is the same key under a different rule, which is why the difference is `changed-foreign-key`
 * rather than one `missing` — but it is a fact about the database a snapshot records truthfully
 * since `addForeignKey` spells the clause out. Both sides go through the same normalisation: the
 * catalog answers `c` where a snapshot holds `cascade`, and Postgres records `a` (`no action`) on
 * every key that declared nothing.
 *
 * Only the declared side is judged, for the reason `compareIndexes` gives.
 */
function compareForeignKeys(live: TableDescription, expected: TableDescription): DriftDifference[] {
  // The same identity `x db gen` diffs on (`foreign-key.ts`): a generator and a detector that
  // disagreed about whether two keys are the same key is drift on a correct database.
  const present = new Map(live.foreignKeys.map((key) => [foreignKeyTarget(key), key] as const));
  const differences: DriftDifference[] = [];
  for (const key of expected.foreignKeys) {
    const counterpart = present.get(foreignKeyTarget(key));
    if (counterpart === undefined) {
      differences.push(missingForeignKey(live.schema, live.name, key));
      continue;
    }
    if (onDeleteRule(counterpart.onDelete) !== onDeleteRule(key.onDelete)) {
      differences.push(changedForeignKey(live.schema, live.name, key, counterpart));
    }
  }
  return differences;
}

/**
 * CHECK constraints migrations declare, against the NAMES the catalog holds — `checkNames`, which
 * is a separate field from `checks` precisely so this comparison cannot reach a definition it must
 * not read (`introspect.ts`).
 *
 * Two absences, and they mean opposite things. `expected.checks` absent is a sidecar written
 * before constraints were recorded: it declares nothing, so nothing can be missing. `live.checkNames`
 * absent is a description that never asked the catalog — a stub, a fake client's rows, a
 * `TableDescription` built by hand — and reading that as "the database holds none" is one finding
 * per declared constraint against a database nobody looked at. `introspectSchema()` always answers with
 * the field, `[]` included, so a real read is never mistaken for an unread one.
 *
 * Only the declared side is judged, the rule `compareIndexes` and `compareForeignKeys` both state:
 * a NOT NULL, an `enumerated()` column's old anonymous form, a constraint an extension brought and
 * every hand-written CHECK an app has ever added would each be a finding against a database that
 * is exactly right.
 */
function compareChecks(live: TableDescription, expected: TableDescription): DriftDifference[] {
  const declared = expected.checks;
  const held = live.checkNames;
  if (declared === undefined || held === undefined) return [];
  const present = new Set(held);
  return declared
    .filter((check) => !present.has(check.name))
    .map((check) => missingCheck(live.schema, live.name, check));
}

/**
 * A declared constraint the catalog holds but never validated. Only the declared side, as everywhere
 * here: a hand-written `NOT VALID` no snapshot records is the app's decision. Foreign keys are read
 * by where they point, the identity `compareForeignKeys` uses, so a name the catalog holds and the
 * snapshot does not still counts.
 */
function compareValidated(live: TableDescription, expected: TableDescription): DriftDifference[] {
  const unvalidated = new Set(live.notValidNames ?? []);
  if (unvalidated.size === 0) return [];
  const declared = new Set((expected.checks ?? []).map((check) => check.name));
  const pointed = new Set(expected.foreignKeys.map(foreignKeyTarget));
  for (const key of live.foreignKeys) {
    if (pointed.has(foreignKeyTarget(key))) declared.add(key.name);
  }
  return [...unvalidated]
    .filter((name) => declared.has(name))
    .map((name) => notValidConstraint(live.schema, live.name, name));
}

/**
 * The two key lists, compared in ORDER. The comment that used to stand here said a key on one side
 * only "is a difference the key comparison owns" — and no key comparison existed, so a table
 * re-keyed by hand, or one whose key no migration ever produced, read `ok: true`.
 */
function comparePrimaryKey(live: TableDescription, expected: TableDescription): DriftDifference[] {
  if (sameColumns(live.primaryKey, expected.primaryKey)) return [];
  const held = live.indexes.find((index) => index.primary)?.name;
  return [changedPrimaryKey(live.schema, live.name, live.primaryKey, held, expected.primaryKey)];
}

function compareTable(live: TableDescription, expected: TableDescription): DriftDifference[] {
  const differences: DriftDifference[] = [];
  const expectedColumns = new Map(expected.columns.map((column) => [column.name, column]));
  const liveColumns = new Map(live.columns.map((column) => [column.name, column]));
  // A primary key column is `NOT NULL` in the catalog whether or not anything declared it —
  // Postgres adds the constraint with the key — so a snapshot spelling its key column nullable is
  // not drift. The DECLARED key only: a column the database alone keys stays NOT NULL after the
  // stray constraint is dropped, which is a second fault and reported as one.
  const keyColumns = new Set(expected.primaryKey);
  for (const column of live.columns) {
    if (expectedColumns.has(column.name)) continue;
    differences.push(unexpectedColumn(live.name, column.name));
  }
  for (const column of expected.columns) {
    const counterpart = liveColumns.get(column.name);
    if (counterpart === undefined) {
      differences.push(missingColumn(live.schema, live.name, column));
      continue;
    }
    // Nullability, not the type: the catalog and a snapshot spell types differently often enough
    // that comparing them here would report drift on a correct database, and `x db gen`'s
    // `retypeColumn` already owns that question where both sides are generated.
    if (keyColumns.has(column.name)) continue;
    if (column.nullable !== counterpart.nullable) {
      differences.push(changedColumn(live.schema, live.name, column.name, counterpart.nullable));
    }
  }
  differences.push(...comparePrimaryKey(live, expected));
  differences.push(...compareIndexes(live, expected));
  differences.push(...compareChecks(live, expected));
  differences.push(...compareForeignKeys(live, expected));
  differences.push(...compareValidated(live, expected));
  differences.push(...compareAppendOnly(live, expected));
  differences.push(...compareRowSecurity(live, expected));
  differences.push(...compareTriggers(live, expected));
  return differences;
}

/**
 * Pure and total: the same inputs always produce the same ordered report. `schema` is where the
 * live side was read — a missing table has no live description to say so, and its repair has to
 * create it there. Default `public`, `introspectSchema()`'s own.
 */
export function diffSchema(
  live: SchemaDescription,
  expected: SchemaDescription,
  schema = 'public',
): DriftReport {
  const differences: DriftDifference[] = [];
  for (const table of live.tables) {
    const counterpart = findTable(expected, table.name);
    if (counterpart === undefined) differences.push(unexpectedTable(table.schema, table.name));
    else differences.push(...compareTable(table, counterpart));
  }
  for (const table of expected.tables) {
    if (findTable(live, table.name) === undefined) {
      differences.push(missingTable(schema, table.name, table.columns, table.primaryKey));
    }
  }
  differences.sort((a, b) => {
    if (a.table !== b.table) return a.table < b.table ? -1 : 1;
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    return (a.column ?? '') < (b.column ?? '') ? -1 : 1;
  });
  // The names in a cause are a file's or the catalog's: none of them adds a line of its own (`fix:`).
  return {
    ok: differences.length === 0,
    differences: differences.map((one) => ({ ...one, cause: singleLine(one.cause) })),
  };
}

/** The kinds that carry their own code — the guarantee each names is the entity's, not a column's. */
const OWN_CODE: ReadonlyMap<DriftKind, DbErrorCode> = new Map<DriftKind, DbErrorCode>([
  ['missing-append-only-trigger', APPEND_ONLY_DRIFT_CODE],
  ['missing-row-security', ROW_SECURITY_DRIFT_CODE],
  ['unexpected-row-security', ROW_SECURITY_DRIFT_CODE],
  ['missing-lifecycle-trigger', LIFECYCLE_DRIFT_CODE],
  ['retain-partitioned', RETAIN_DRIFT_CODE],
]);

export function driftError(difference: DriftDifference): DbError {
  return new DbError({
    code: OWN_CODE.get(difference.kind) ?? 'X_DB_DRIFT',
    cause: difference.cause,
    fix: difference.fix,
    meta: { kind: difference.kind, table: difference.table, column: difference.column },
  });
}

/**
 * Throws the first difference. The one caller is the release phase — `runRole` in `@ultimat3/cli`
 * under `ROLE=migrate`, where the exit code is the only channel a container has. `x db migrate`
 * and `x db reset` hold the same report and render every difference as a finding instead
 * (`driftFindings`), and `x verify`'s `drift` step is the *source* detector (`checkSourceDrift`),
 * which never reaches this function. There is no `x db drift` command.
 */
export function assertNoSchemaDrift(report: DriftReport): void {
  const first = report.differences[0];
  if (first !== undefined) throw driftError(first);
}

/**
 * The schema the migration files themselves declare, ledger or no ledger, or `undefined` when
 * they do not declare one. Each generated migration carries the snapshot it leaves behind, so the
 * **newest** migration's snapshot is the claim. No SQL is re-parsed but the tenant policies', the
 * lockdown of the schema's and the partition function's, whose text no snapshot holds
 * (`row-security-written.ts`, `partition-written.ts`).
 *
 * The newest one, never the newest one that happens to have a snapshot: a later migration without
 * a sidecar has changed the schema in ways nothing wrote down, so an earlier snapshot is not a
 * partial answer but a wrong one. `0001` records `posts`, `0002` adds a column by hand, and
 * reaching back to `0001` reports the column the database correctly holds as `unexpected-column`
 * — drift against a schema that is exactly right, with `x db gen "add …"` as the fix for a
 * migration that already exists.
 *
 * An empty list has nothing to declare and is `{ tables: [] }`, which is a real answer: an app
 * with no migration yet owes the database no table.
 *
 * This is what `x db gen` diffs the app's entities against, and why generating a migration needs
 * no database: the previous migration already wrote down what it left behind.
 */
export function declaredSchema(migrations: readonly Migration[]): SchemaDescription | undefined {
  const ordered = [...migrations].sort((a, b) => (a.id < b.id ? -1 : 1));
  const newest = ordered[ordered.length - 1];
  if (newest === undefined) return { tables: [] };
  if (newest.snapshot === undefined) return undefined;
  const tenantPolicies = tenantPoliciesIn(ordered);
  const partitionSetup = partitionSetupIn(ordered);
  return {
    ...newest.snapshot,
    ...(tenantPolicies.size === 0 ? {} : { tenantPolicies }),
    ...(partitionSetup === undefined ? {} : { partitionSetup }),
    ...(schemaLockedIn(ordered) ? { schemaLocked: true } : {}),
  };
}

/**
 * The schema migrations claim to have *applied* — `declaredSchema` over the ledger's own subset,
 * never a second reading of the same snapshots. Generation asks "what have we written down" and
 * drift asks "what does this database owe us"; two answers, one implementation, so a snapshot can
 * never mean one thing to `x db gen` and another to `x verify`.
 */
export function expectedSchema(
  migrations: readonly Migration[],
  ledger: readonly LedgerRow[],
): SchemaDescription | undefined {
  const applied = new Set(ledger.map((row) => row.id));
  return declaredSchema(migrations.filter((migration) => applied.has(migration.id)));
}

/**
 * Framework bookkeeping is not app schema. The ledger, the job queue's tables, the outbox and
 * every `@ultimat3/auth` table are created by `create table if not exists` at boot — no migration
 * declares them and no snapshot carries them, so each one reads as `unexpected-table` against a
 * schema that is in fact correct. The `x_` prefix is the convention every framework table already
 * follows, so a table a future package adds needs no second list here.
 *
 * `introspectSchema()` keeps its own narrower default (`x_migrations` alone) on purpose: the admin
 * dashboard's schema view and the MCP `schema.describe` tool legitimately show `x_users`. Only
 * drift wants the whole namespace gone, so only drift declares it.
 */
export const FRAMEWORK_TABLE_PREFIX = 'x_';

/** The live schema minus framework bookkeeping — what a migration snapshot can be compared to. */
export function appTables(live: SchemaDescription): SchemaDescription {
  return { tables: live.tables.filter((t) => !t.name.startsWith(FRAMEWORK_TABLE_PREFIX)) };
}

export interface DriftOptions {
  readonly migrations: readonly Migration[];
  readonly client?: DbClient | undefined;
  readonly schema?: string | undefined;
}

/**
 * **The post-migrate verification**: the live database against the ledger it just wrote. This is
 * the one drift question that needs a database, so it is asked where one is open — `runMigrations`
 * in `@ultimat3/cli`, which is `x db migrate`, `x db reset` and `ROLE=migrate` alike.
 *
 * The other drift question — "the entity source was edited and no migration recorded it" — needs
 * no database and is `x verify`'s `drift` step (`checkSourceDrift`, `@ultimat3/cli`). Two
 * conditions, two detectors, one `X_DB_DRIFT`; a check that opened a database in CI could not run
 * at all, and one that read files could not see a column added by hand.
 */
export async function checkDrift(options: DriftOptions): Promise<DriftReport> {
  const client = options.client ?? baseClient();
  const ledger = await readLedger(client);
  const expected = expectedSchema(options.migrations, ledger);
  // Unknowable, not clean: the newest applied migration wrote no snapshot, so there is nothing to
  // compare the catalog to. Reported as its own difference rather than answered with a stale
  // snapshot's verdict, because a wrong `ok: false` sends an author to fix a schema that is right
  // and a wrong `ok: true` is the failure this check exists to prevent.
  if (expected === undefined)
    return { ok: false, differences: [unknownSchema(options.migrations)] };
  const live = await introspectSchema({
    client,
    ...(options.schema === undefined ? {} : { schema: options.schema }),
  });
  return diffSchema(appTables(live), expected, options.schema);
}

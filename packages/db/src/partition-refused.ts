// Single responsibility: why the serving role was refused partition maintenance, and the command
// that ends it. Postgres answers `permission denied for schema public`, which names neither the
// function an older release wrote nor the grant the operator has still to give.

import { renderFixShellArg, renderThrowable, singleLine, stringField } from '@ultimat3/core';
import type { DbClient } from './client';
import { psqlCommand } from './dependent-view';
import type { EntityDescriptionLike, PartitionDescriptionLike } from './entity-shape';
import { DbError } from './errors';
import { partitionKind } from './generate-partition';
import { embeddedDev } from './migrate-dev-fix';
import {
  EARLIER_PARTITION_FUNCTION,
  PARTITION_BACKFILL_REFUSED,
  PARTITION_ELSEWHERE,
  PARTITION_INSERT_REFUSED,
  PARTITION_LEFT_OPEN,
  PARTITION_SIGNATURE,
  PARTITION_UNREGISTERED,
} from './partition-function';
import { identifier, sql } from './sql';
import { sqlState } from './sqlstate';

const INSUFFICIENT_PRIVILEGE = '42501';
const WRONG_OBJECT_TYPE = '42809';
const REGENERATE = 'x db gen "partitions" && x db migrate';

interface FunctionRow {
  readonly role: string;
  /** Runs with its owner's rights: what every setup since the row-security repair writes. */
  readonly definer: boolean;
  readonly granted: boolean;
}

/**
 * A backfill's preparation, asked for by a role that does not own the table: the same call, to run as
 * the migrator. The owner's rights are what lets `from` be believed, so no grant would end this.
 */
function backfillRefused(
  entity: EntityDescriptionLike,
  partition: PartitionDescriptionLike,
  from: Date,
  sourceError: unknown,
): DbError {
  const table = renderFixShellArg(entity.table, '<the table>');
  const kind = renderFixShellArg(partitionKind(entity, partition), '<timestamptz or date>');
  const unit = renderFixShellArg(partition.interval, '<the interval>');
  const ahead = renderFixShellArg(String(Math.trunc(partition.ahead)), '<ahead>');
  const since = renderFixShellArg(from.toISOString(), '<the oldest row, ISO>');
  return new DbError({
    code: 'X_DB_STATEMENT_FAILED',
    cause: `the partitions of table "${entity.table}" back to ${from.toISOString()} were asked for by a role that does not own it: that range is its owner's to make, so none was made and a backfill of older rows would fail`,
    // Every argument typed, as the migration's own call is (`partitionMigrationCall`).
    // The embedded database has no URL to hand psql, and its migrator runs migrations alone: there
    // the line is pasted whole into one, which the drift step asks to say it was written by hand.
    fix: embeddedDev()
      ? `SELECT "ultimate_maintain_partitions"('${table}', '${kind}', '${unit}', ${ahead}, null::bigint, now(), '${since}'::timestamptz);   -- in a new packages/db/migrations/<stamp>_older_partitions.sql, under a first line "-- ungeneratable: 1", beside a copy of the newest .snapshot.json named alike; then \`x db migrate\` and the backfill()`
      : `psql "$DATABASE_URL" -c "select \\"ultimate_maintain_partitions\\"('${table}', '${kind}', '${unit}', ${ahead}, null::bigint, now(), '${since}'::timestamptz)"   # DATABASE_URL as the migrator's; then run the backfill()`,
    meta: { table: entity.table, sqlState: INSUFFICIENT_PRIVILEGE },
    sourceError,
  });
}

/**
 * Partitions with no row security of their own, which the function may not alter: a role that may
 * read one by name reads every tenant's rows in it. `open` is the function's own list of them.
 */
export function partitionsLeftOpen(table: string, open: unknown, sourceError?: unknown): DbError {
  const parts = (Array.isArray(open) ? open : []).flatMap((each: unknown) => {
    const { name, owner } = (each ?? {}) as { readonly name?: unknown; readonly owner?: unknown };
    return typeof name === 'string' && typeof owner === 'string' ? [{ name, owner }] : [];
  });
  const give = parts.map(
    (part) => `alter table ${part.name} owner to ${identifier(part.owner).text}`,
  );
  return new DbError({
    code: 'X_DB_ROW_SECURITY_DRIFT',
    cause: `${parts.map((part) => part.name).join(', ')} ${PARTITION_LEFT_OPEN} "${table}": another role owns it, so partition maintenance may not close it to a statement that names it${sourceError === undefined ? '. The partitions that were due are made' : ''}`,
    fix: `${psqlCommand(give.join('; '))}   # as a superuser, or the owner of each that is in the new owner's role; the next partitions() run closes them`,
    meta: { table, open: parts.length },
    ...(sourceError === undefined ? {} : { sourceError }),
  });
}

/** A detached table that was to be dropped, and has rows the range it was marked with cannot hold. */
export const partitionUsedAgain = (table: string, name: string, end: string): DbError =>
  new DbError({
    code: 'X_MIGRATION_PARTITION_CHANGE',
    cause: `"${name}" was marked to be dropped as a partition of "${table}" with its range up to ${end} UTC, and holds rows from then on: somebody attached it over another range since, so it is kept, detached`,
    fix: `${psqlCommand(`comment on table ${identifier(name).text} is null`)}   # as its owner: no run takes it for its own then; attach it again to "${renderFixShellArg(table, '<the table>')}" for the range it is to have`,
    meta: { table, partition: name },
  });

/** What a detach reached by its name, and is not the partition that was marked a moment before. */
export const partitionSwapped = (table: string, name: string): DbError => {
  const look = psqlCommand(`\\d ${identifier(name).text}`);
  return new DbError({
    code: 'X_MIGRATION_PARTITION_CHANGE',
    cause: `"${name}" was marked to be dropped as a partition of "${table}", and what the detach then found under that name has no such mark: somebody put another table there or took the mark off, so it is kept, detached, and its range has no partition`,
    fix: `${look}   # its constraint has the range it had: as its owner, attach it to "${renderFixShellArg(table, '<the table>')}" for that again`,
    meta: { table, partition: name },
  });
};

/** The function's own refusal of the same, to the table's owner: from a run, or from a migration. */
export function partitionsOpenIn(error: unknown): DbError | undefined {
  if (!(error instanceof DbError)) return undefined;
  const message = stringField(error.sourceError, 'message') ?? '';
  const table = / a partition of (.*) may be read past /.exec(message)?.[1];
  if (table === undefined || !message.includes(PARTITION_LEFT_OPEN)) return undefined;
  const detail = stringField(error.sourceError, 'detail');
  return detail === undefined
    ? undefined
    : partitionsLeftOpen(table, JSON.parse(detail) as unknown, error.sourceError);
}

/** `PARTITION_HERE_SQL`'s refusal. Its detail is the statement that ends it. */
export function partitionsElsewhere(error: unknown): DbError | undefined {
  if (!(error instanceof DbError)) return undefined;
  const message = stringField(error.sourceError, 'message') ?? '';
  const line = stringField(error.sourceError, 'detail');
  if (!message.startsWith(PARTITION_ELSEWHERE) || line === undefined) return undefined;
  return new DbError({
    code: 'X_MIGRATION_PARTITION_CHANGE',
    cause: `${singleLine(message)}: the function serves the tables of its own schema, so a second one would leave them without`,
    fix: `${psqlCommand(line)}   # DATABASE_URL as the role that migrates, and no search_path in it; then x db migrate. An app has its partitioned tables in one schema`,
    sourceError: error.sourceError,
  });
}

/** The error to throw for `error`: itself, unless the role or the function is what refused. */
export async function partitionRoleRefused(
  client: DbClient,
  entity: EntityDescriptionLike,
  error: unknown,
  from?: Date | undefined,
): Promise<unknown> {
  const { table, partition } = entity;
  const refusedAs = sqlState(error);
  // Two branches that each added a partitioned entity: the function merged last lists its own.
  if (refusedAs === WRONG_OBJECT_TYPE && renderThrowable(error).includes(PARTITION_UNREGISTERED)) {
    return new DbError({
      code: 'X_MIGRATION_PARTITION_CHANGE',
      cause: `${PARTITION_UNREGISTERED} "${table}" as partitioned, so a role that does not own it cannot have its partitions maintained, and inserts fail once the last one ends`,
      fix: `${REGENERATE}   # writes the function again, for every entity that declares partitionBy`,
      meta: { table, sqlState: refusedAs },
      sourceError: error,
    });
  }
  if (refusedAs !== INSUFFICIENT_PRIVILEGE) return error;
  const open = partitionsOpenIn(error);
  if (open !== undefined) return open;
  if (partition !== undefined && from !== undefined) {
    if (renderThrowable(error).includes(PARTITION_BACKFILL_REFUSED)) {
      return backfillRefused(entity, partition, from, error);
    }
  }
  const [found] = await client.query<FunctionRow>(sql`
    select current_user::text as role, p.prosecdef as definer,
      has_function_privilege(p.oid, 'execute') as granted
    from pg_proc p where p.oid = coalesce(to_regprocedure(${PARTITION_SIGNATURE}), to_regproc(${identifier(EARLIER_PARTITION_FUNCTION).text}))`);
  if (found === undefined) return error;
  const refused = `the partitions of table "${table}" were not maintained: role "${found.role}"`;
  if (renderThrowable(error).includes(PARTITION_INSERT_REFUSED)) {
    return new DbError({
      code: 'X_DB_STATEMENT_FAILED',
      cause: `${refused} may not insert into it, and may ask for the partitions of no other table`,
      fix: `psql "$DATABASE_URL" -c 'grant insert on table "${renderFixShellArg(table, '<the table>')}" to "${renderFixShellArg(found.role, '<the serving role>')}"'   # DATABASE_URL as the migrator's`,
      meta: { table, sqlState: refusedAs },
      sourceError: error,
    });
  }
  if (found.definer && found.granted) return error;
  return new DbError({
    code: 'X_DB_STATEMENT_FAILED',
    cause: found.definer
      ? `${refused} may not execute ${PARTITION_SIGNATURE}, so no next partition is made and inserts fail once the last one ends`
      : `${refused} owns nothing, and the function an older release wrote runs with the caller's rights, so no next partition is made and inserts fail once the last one ends`,
    fix: found.definer
      ? // The function's name in full and not spliced; `partition-refused.test.ts` holds it to `PARTITION_SIGNATURE`.
        `psql "$DATABASE_URL" -c 'grant execute on function "ultimate_maintain_partitions"(text, text, text, integer, bigint, timestamptz, timestamptz) to "${renderFixShellArg(found.role, '<the serving role>')}"'   # DATABASE_URL as the migrator's`
      : `${REGENERATE}   # writes the function that runs with its owner's rights`,
    meta: { table, sqlState: INSUFFICIENT_PRIVILEGE },
    sourceError: error,
  });
}

// A worker's clone: made, marked as the framework's, and dropped only with that mark, or while
// still unopened (#1962). The drop ends every session on the database, and a name alone cannot say
// whose it is.
//
// `CREATE DATABASE` runs in no transaction, so a run killed after it would leave a clone without a
// mark. Hence two steps: the CREATE itself says it is one of ours and lets nobody in; the second
// statement opens and marks it, whole or not at all.

import { renderFixShellArg, renderThrowable, UltimateError } from '@ultimat3/core';
import { psqlTo } from './psql-line';
import type { SqlRunner } from './template-db';
import { identifier, literal } from './template-db-mark';

/**
 * What the comment opens with; then the server's identity, the database's oid and its name. A format:
 * other versions read it. Not the template's: their sweep takes what carries that one.
 */
export const CLONE_MARK = 'ultimate:test-clone:';

/** The connection limit of a clone not yet opened: with `ALLOW_CONNECTIONS false`, ours alone. */
const UNOPENED = 1_962_001_886;

export const cloneSql = (template: string, target: string): string =>
  `CREATE DATABASE ${identifier(target)} TEMPLATE ${identifier(template)}`;

export const dropSql = (target: string): string =>
  `DROP DATABASE IF EXISTS ${identifier(target)} WITH (FORCE)`;

/** Nobody has ever been in it, so nothing in it is anybody's. */
export const unopenedCloneSql = (template: string, target: string): string =>
  `${cloneSql(template, target)} ALLOW_CONNECTIONS false CONNECTION LIMIT ${String(UNOPENED)}`;

/**
 * One statement that knows the mark `name` has to carry, as `mark`. The oid is no copy's and the
 * name no renamed one's; a role that may not read the server's identity goes without it.
 */
const withMark = (name: string, body: string): string =>
  `DO ${literal(`DECLARE
  server text := 'unknown';
  mark text;
BEGIN
  BEGIN
    SELECT system_identifier::text INTO server FROM pg_control_system();
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  SELECT ${literal(CLONE_MARK)} || server || ':' || d.oid || ':' || d.datname INTO mark
    FROM pg_database d WHERE d.datname = ${literal(name)};
  ${body}
END`)}`;

export const openCloneSql = (name: string): string =>
  withMark(
    name,
    `ALTER DATABASE ${identifier(name)} ALLOW_CONNECTIONS true CONNECTION LIMIT -1;
  EXECUTE format(${literal(`COMMENT ON DATABASE ${identifier(name).replaceAll('%', '%%')} IS %L`)}, mark);`,
  );

/** What the server answers for a database without the proof; the one text that is looked for. */
const NOT_OURS = 'ultimate: no clone of a test template';

/** Raises when `name` is there and is not provably a clone; passes when it is one, or is not there. */
export const provenCloneSql = (name: string): string =>
  withMark(
    name,
    `IF EXISTS (SELECT 1 FROM pg_database d WHERE d.datname = ${literal(name)}
    AND shobj_description(d.oid, 'pg_database') IS DISTINCT FROM mark
    AND NOT (NOT d.datallowconn AND d.datconnlimit = ${String(UNOPENED)})) THEN
    RAISE EXCEPTION ${literal(NOT_OURS)};
  END IF;`,
  );

/** A database with a worker's name that the framework cannot show it made. It was left alone. */
export class WorkerDatabaseNotOursError extends UltimateError {
  constructor(name: string, adminUrl: string) {
    super({
      code: 'X_TEST_DB_NOT_OURS',
      cause: `the database "${name}" has the name a test worker's clone gets, and no mark that says the framework made it, so it was not dropped`,
      fix: `${psqlTo(adminUrl)} -c 'DROP DATABASE "${renderFixShellArg(name, '<its name>')}"'   # only when nobody needs what is in it: a clone left by 33.3.0 or older has no mark either. Else pass acquireWorkerDatabase another templateName`,
    });
  }
}

/** Drop the clone `name`, sessions and all: proven to be one first, and refused without the proof. */
export async function dropClone(session: SqlRunner, adminUrl: string, name: string): Promise<void> {
  try {
    await session.exec(provenCloneSql(name));
  } catch (error) {
    if (renderThrowable(error).includes(NOT_OURS)) {
      throw new WorkerDatabaseNotOursError(name, adminUrl);
    }
    throw error;
  }
  await session.exec(dropSql(name));
}

// The templates nobody uses any more, dropped (#1886): by the first acquire of a run, those of its
// own family unused for hours; by `x clean`, every one unused for minutes. What may go is
// `template-db-mark.ts`'s proof plus this file's look, repeated in the statement that takes it.
//
// Taken, then dropped: a template is renamed first, in one statement that Postgres does or undoes
// whole. From then on its name is free, and nothing that happens to the drop reaches an acquire.
//
// `@ultimat3/testing/template-sweep`: its own entry point, so `x clean` loads no test harness.

import { renderThrowable, stringField } from '@ultimat3/core';
import type { SqlRunner } from './template-db';
import { TEMPLATE_RECENT_MS } from './template-db-claim';
import { connectSql } from './template-db-connect';
import type { TemplateLock } from './template-db-lock';
import { lockedByAnotherSql, templateLock } from './template-db-lock';
import type { TemplateMark } from './template-db-mark';
import {
  identifier,
  literal,
  MARKED_COLUMNS,
  markSql,
  readMark,
  TEMPLATE_MARK,
  templateFamily,
} from './template-db-mark';

/** Longer than a break, shorter than a day of branches: a wrong guess costs one migration. */
export const TEMPLATE_IDLE_MS = 4 * 60 * 60 * 1000;

/** What one acquire pays for the others, ~60 ms each: a test's own setup is waiting on it. */
export const DROPS_PER_ACQUIRE = 4;

/** `x clean` asks a server that may not be running. */
const CONNECT_TIMEOUT_SECONDS = 5;

/** What a template is called between its rename and its drop; its oid, so no two are ever the same. */
const TAKEN = 'ultimate_dropped_template_';

type Row = Readonly<Record<string, unknown>>;
type Session = Required<SqlRunner>;

/**
 * Somebody is on the database of the row `d`: a session or a prepared transaction in it, a lock on
 * it (a copy being made of it, a comment not committed, a connection waiting), or its advisory lock
 * in ANY database: 33.2.0 takes it in its own alone. `pids` are this run's sessions.
 */
const busySql = (name: string, pids?: string): string => `(
    EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datid = d.oid)
    OR EXISTS (SELECT 1 FROM pg_prepared_xacts p WHERE p.database = d.datname)
    OR EXISTS (SELECT 1 FROM pg_locks l WHERE ${lockedByAnotherSql(name, pids)}
      OR l.locktype = 'object' AND l.classid = 'pg_database'::regclass AND l.objid = d.oid
        AND l.pid <> pg_backend_pid()))`;

/** Another role's is left out: Postgres would refuse it. */
const LOOK_SQL = `SELECT ${MARKED_COLUMNS}, ${busySql('d.datname::text')} AS busy
  FROM pg_database d
  WHERE NOT d.datistemplate AND pg_has_role(d.datdba, 'USAGE')
    AND shobj_description(d.oid, 'pg_database') LIKE ${literal(`${TEMPLATE_MARK}%`)}
  ORDER BY d.oid`;

interface Unused {
  readonly mark: TemplateMark;
  /** The comment as it was read, to the letter: a renewed or edited one is another. */
  readonly comment: string;
  readonly idleMs: number;
}

/** The row as a template of ours nobody is using, or `undefined`. */
function unusedOf(row: Row): Unused | undefined {
  const mark = readMark(row);
  if (mark === undefined || row['busy'] !== false) return undefined;
  const idleMs = Date.parse(String(row['now'])) - mark.usedMs;
  return { mark, comment: String(row['mark']), idleMs };
}

const look = async (session: Session): Promise<readonly Unused[]> =>
  (await session.query(LOOK_SQL)).flatMap((row) => unusedOf(row) ?? []);

/**
 * Take the template's name away, or raise and leave all as it was. The rename holds the database's
 * own lock, which every session and every admin database shares, so what the condition reads after
 * it stays true until the end; it waits for a lock a second and is refused while a session is on it.
 * Every setting is this statement's alone: a pooler may hand the connection to somebody else.
 */
const takeSql = ({ mark, comment }: Unused, pids: string): string => {
  const taken = `${TAKEN}${mark.oid}`;
  return `DO ${literal(`BEGIN
  PERFORM set_config('lock_timeout', '1s', true);
  ALTER DATABASE ${identifier(mark.name)} RENAME TO ${identifier(taken)};
  IF NOT EXISTS (SELECT 1 FROM pg_database d WHERE d.datname = ${literal(taken)} AND d.oid = ${literal(mark.oid)}::oid
    AND NOT d.datistemplate AND shobj_description(d.oid, 'pg_database') = ${literal(comment)}
    AND NOT ${busySql(literal(mark.name), pids)}) THEN
    RAISE EXCEPTION 'it was used meanwhile';
  END IF;
  ${markSql({ ...mark, name: taken })};
END`)}`;
};

/** Never FORCE. Cut off half way it leaves a name nobody asks for, which a later sweep drops again. */
const dropTakenSql = ({ mark }: Unused): string =>
  `DROP DATABASE IF EXISTS ${identifier(`${TAKEN}${mark.oid}`)}`;

const isTaken = ({ mark }: Unused): boolean => mark.name === `${TAKEN}${mark.oid}`;

/** Take one. Its lock is tried, never waited for: held is in use. `false` when it is not to be had. */
async function take(session: Session, lock: TemplateLock, template: Unused): Promise<boolean> {
  if (isTaken(template)) return true;
  const { name } = template.mark;
  if (!(await lock.tryTake(name))) return false;
  try {
    await session.exec(takeSql(template, lock.pids));
    return true;
  } catch (error) {
    // 3D000: gone. Another sweep had it first.
    if (stringField(error, 'errno') === '3D000') return false;
    throw error;
  } finally {
    await lock.release(name);
  }
}

const canQuery = (session: SqlRunner): session is Session => session.query !== undefined;

/**
 * After the first acquire of a run, and after its own lock is free: this session never holds two. A
 * mark from a clock that was ahead has a negative age and stays.
 */
export async function sweepFamily(
  session: SqlRunner,
  lock: TemplateLock,
  current: string,
): Promise<void> {
  const family = templateFamily(current);
  if (family === current || !canQuery(session)) return;
  const found = await look(session).catch(() => []);
  const old = found.filter(
    (one) =>
      !isTaken(one) &&
      one.mark.name !== current &&
      templateFamily(one.mark.name) === family &&
      one.idleMs >= TEMPLATE_IDLE_MS,
  );
  let drops = 0;
  // Those an earlier sweep took and could not drop come last: one that never goes keeps none waiting.
  for (const template of [...old, ...found.filter(isTaken)]) {
    if (drops === DROPS_PER_ACQUIRE) return;
    try {
      if (!(await take(session, lock, template))) continue;
      drops += 1;
      await session.exec(dropTakenSql(template));
    } catch {
      // Refused: that one stays, the others are looked at, and the test run is none the wiser. It is
      // the next run's to try again, or `x clean`'s, which reports it.
    }
  }
}

export interface TemplateSweep {
  /** The templates dropped; with `dryRun`, those that would be. */
  readonly dropped: readonly string[];
  /** Those used within the last 10 minutes, which stay: a run may still be going. */
  readonly recent: readonly string[];
  /** Those the server refused to drop, with its reason. */
  readonly refused: readonly { readonly name: string; readonly cause: string }[];
}

export interface TemplateSweepOptions {
  /** Name what would go and drop nothing. */
  readonly dryRun?: boolean;
  /** Seam: how the server is reached. Defaults to one `Bun.SQL` connection. */
  readonly connect?: (url: string, timeoutSeconds: number) => Required<SqlRunner>;
}

/**
 * Every test template on `url`'s server that nobody is using and nobody used for 10 minutes, of any
 * app: the next acquire of one builds it again. Rejects when the server gives no answer.
 */
export async function dropTestTemplates(
  url: string,
  options: TemplateSweepOptions = {},
): Promise<TemplateSweep> {
  const connect = (to: string): Required<SqlRunner> =>
    (options.connect ?? connectSql)(to, CONNECT_TIMEOUT_SECONDS);
  const session = connect(url);
  let lock: TemplateLock | undefined;
  const [dropped, recent]: [string[], string[]] = [[], []];
  const refused: { name: string; cause: string }[] = [];
  try {
    const found = await look(session);
    lock = await templateLock(session, url, connect);
    for (const template of found) {
      const { name } = template.mark;
      if (!isTaken(template) && Math.abs(template.idleMs) < TEMPLATE_RECENT_MS) {
        recent.push(name);
        continue;
      }
      try {
        if (options.dryRun !== true) {
          if (!(await take(session, lock, template))) continue;
          await session.exec(dropTakenSql(template));
        }
        dropped.push(name);
      } catch (error) {
        refused.push({ name, cause: renderThrowable(error) });
      }
    }
    return { dropped, recent, refused };
  } finally {
    await lock?.close();
    await session.close();
  }
}

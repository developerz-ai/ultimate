// The lock of a template, held from its create to the clone and while a sweep takes it. An advisory
// lock exists in one database only, and two runs may reach one server through two: so it is taken in
// `postgres`, which every server has, and in the run's own admin database as well, the only place
// 33.2.0 takes it. In that order, always. A role that may not open `postgres` has the second alone.

import { UltimateError } from '@ultimat3/core';
import { psqlTo } from './psql-line';
import type { SqlRunner } from './template-db';
import { urlFor } from './template-db-connect';
import { literal } from './template-db-mark';

/** Past any migration a run waits for; what is still held then is held by a run that hangs. */
export const LOCK_WAIT_MS = 10 * 60 * 1000;

/** When a run says for whom it waits: `bun test` ends a hook at 5 s, long before the wait ends. */
export const LOCK_NOTICE_MS = 4000;

/**
 * hashtext-based advisory lock: one worker migrates the template, the rest wait for it, each in its
 * turn. The bound is this statement's alone, so a pooler hands it to nobody.
 */
export const lockSql = (template: string, waitMs: number = LOCK_WAIT_MS): string =>
  `SELECT set_config('lock_timeout', '${String(waitMs)}', true), pg_advisory_lock(hashtext(${literal(template)}))`;

export const unlockSql = (template: string): string =>
  `SELECT pg_advisory_unlock(hashtext(${literal(template)}))`;

/**
 * The row `l` of `pg_locks`, which lists every database's, is the advisory lock on `name`, held or
 * awaited by none of `pids`. A one-argument key is split over `classid` and `objid`.
 */
export const lockedByAnotherSql = (name: string, pids = 'pg_backend_pid()'): string =>
  `(l.locktype = 'advisory' AND l.objsubid = 1 AND l.pid NOT IN (${pids})
    AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtext(${name})::bigint)`;

/** A session of this run and where it is; unknown for one that answers no rows. */
interface Place {
  readonly session: SqlRunner;
  readonly database?: string;
  readonly pid?: string;
}

/**
 * By the server's own word: a URL may leave the database out, name it in its query, or lead through
 * a pooler's alias.
 */
async function placeOf(session: SqlRunner): Promise<Place> {
  const [row] =
    (await session.query?.(
      'SELECT current_database()::text AS database, pg_backend_pid()::text AS pid',
    )) ?? [];
  const [database, pid] = [row?.['database'], row?.['pid']];
  if (typeof database !== 'string' || typeof pid !== 'string') return { session };
  return { session, database, pid };
}

interface Holder {
  readonly pid: string;
  readonly database: string;
  readonly who: string;
}

/** Whom `place` waits for, asked through any connection to the server. */
async function holderOf(
  looking: SqlRunner,
  template: string,
  { database, pid: waiting }: Place,
): Promise<Holder | undefined> {
  if (database === undefined) return undefined;
  const [row] =
    (await looking.query?.(`SELECT a.pid::text AS pid, a.application_name AS app,
  a.client_addr::text AS client, a.backend_start::text AS since
  FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
  WHERE l.granted AND l.database = (SELECT oid FROM pg_database WHERE datname = ${literal(database)})
    AND ${lockedByAnotherSql(literal(template), `pg_backend_pid(), ${waiting}`)}`)) ?? [];
  if (row === undefined) return undefined;
  const pid = String(row['pid']);
  const from = `from ${String(row['client'] ?? 'this host')} as "${String(row['app'])}"`;
  const who = `pid ${pid} in database ${database}, connected ${from} since ${String(row['since'])}`;
  return { pid, database, who };
}

const endSql = (adminUrl: string, { pid, database }: Holder): string =>
  `${psqlTo(adminUrl, database)} -c 'select pg_terminate_backend(${pid})'`;

/** The wait for a lock ended with its lock still held: by a run that hangs, or was suspended. */
export class TemplateLockedError extends UltimateError {
  constructor(what: string, adminUrl: string, holder: Holder) {
    super({
      code: 'X_TEST_DB_UNAVAILABLE',
      cause: `another run holds the lock of ${what} and does not let go: ${holder.who}`,
      fix: `${endSql(adminUrl, holder)}   # that run hangs: stop it, or end its connection like this`,
    });
  }
}

export interface TemplateLock {
  /** `what` is what a run that waits says it waits for: the test template of that name. */
  take(name: string, what?: string): Promise<void>;
  /** `false` when somebody has it: in use. */
  tryTake(template: string): Promise<boolean>;
  release(name: string): Promise<void>;
  /** This run's own sessions as SQL, for `lockedByAnotherSql`. */
  readonly pids: string;
  close(): Promise<void>;
}

/** The second session, in `postgres`, or `undefined`: the role may not open that one. */
async function inPostgres(
  adminUrl: string,
  connect: (url: string) => SqlRunner,
): Promise<Place | undefined> {
  const session = connect(urlFor(adminUrl, 'postgres'));
  // Refused, or not there: a hosted server may hide it. The lock of 33.2.0 is what is left.
  const place = await placeOf(session).catch(() => undefined);
  if (place?.database === 'postgres') return place;
  await session.close();
  return undefined;
}

export async function templateLock(
  admin: SqlRunner,
  adminUrl: string,
  connect: (url: string) => SqlRunner,
  waitMs?: number,
): Promise<TemplateLock> {
  const own = await placeOf(admin);
  // In `postgres` already: a second session there would wait for this one, and this one for it.
  const alone = own.database === undefined || own.database === 'postgres';
  const shared = alone ? undefined : await inPostgres(adminUrl, connect);
  const places = shared === undefined ? [own] : [shared, own];

  const release = async (template: string, held: readonly Place[] = places) => {
    for (const { session } of held.toReversed()) await session.exec(unlockSql(template));
  };
  /**
   * Through a connection of its own: the one that waits answers nothing until it is served. A plain
   * line, no `warnTest`: that one says what a test did not prove, and a wait is no fault of a test.
   */
  const sayWhoHolds = async (name: string, what: string, waiting: Place): Promise<void> => {
    const looking = connect(adminUrl);
    try {
      const by = await holderOf(looking, name, waiting);
      if (by === undefined) return;
      process.stderr.write(
        `x test: waiting for ${what}, in use by ${by.who}. If that run hangs, stop it, or end its connection: ${endSql(adminUrl, by)}\n`,
      );
    } finally {
      await looking.close();
    }
  };

  return {
    pids: shared === undefined ? 'pg_backend_pid()' : `pg_backend_pid(), ${shared.pid}`,
    release: (template) => release(template),
    async take(name, what = `the test template ${name}`) {
      for (const place of places) {
        const notice = setTimeout(() => {
          // No connection to spare: the end of the wait asks again, on the one it has.
          sayWhoHolds(name, what, place).catch(() => undefined);
        }, LOCK_NOTICE_MS);
        try {
          await place.session.exec(lockSql(name, waitMs));
        } catch (error) {
          const by = await holderOf(place.session, name, place).catch(() => undefined);
          throw by === undefined ? error : new TemplateLockedError(what, adminUrl, by);
        } finally {
          clearTimeout(notice);
        }
      }
    },
    async tryTake(template) {
      const held: Place[] = [];
      for (const place of places) {
        const [row] =
          (await place.session.query?.(
            `SELECT pg_try_advisory_lock(hashtext(${literal(template)})) AS held`,
          )) ?? [];
        if (row?.['held'] !== true) {
          await release(template, held);
          return false;
        }
        held.push(place);
      }
      return true;
    },
    close: async () => shared?.session.close(),
  };
}

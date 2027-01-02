// Single responsibility: the index the audit sweep reads by, built when an app first switches retention on, on a
// trail that may be years long. A plain build stops every write to the table while it runs, and every audited
// request writes one row. So a large table's is built beside its writes, after the boot and not in its way, and
// one that was cut off is dropped and built again: nothing reads an INVALID index, and every insert pays for it.

import type { PgExecutor } from '@ultimat3/core';
import { failureFields, logger, renderThrowable } from '@ultimat3/core';
import {
  type DbClient,
  MIGRATION_LOCK_KEY,
  MIGRATION_LOCK_WAIT_MS,
  type PostgresClient,
  poolerSessionRequired,
  raw,
  withMigrationLock,
  withTransaction,
} from '@ultimat3/db';
import { ADMIN_AUDIT_TABLE } from './audit-schema';

export const ADMIN_AUDIT_RETENTION_INDEX = 'x_admin_audit_retention_idx';

const INDEX = `${ADMIN_AUDIT_RETENTION_INDEX} on ${ADMIN_AUDIT_TABLE} (actor_class, at, id)`;

/** The plain build, which holds every write until it is done: for a table that takes milliseconds. */
export const PLAIN_BUILD = `create index if not exists ${INDEX}`;

/** As the migrate step draws the line (`LARGE_TABLE_BYTES`): some 50,000 rows, a moment's build. */
const LARGE_TABLE_BYTES = 8 * 1024 * 1024;
const IS_LARGE = `pg_relation_size(to_regclass('${ADMIN_AUDIT_TABLE}')) >= ${LARGE_TABLE_BYTES}`;

const FIELDS = { index: ADMIN_AUDIT_RETENTION_INDEX, table: ADMIN_AUDIT_TABLE } as const;

/** Each `-c` is a statement of its own, in no transaction. What serves an app that calls no boot of ours too. */
const BUILD_BY_HAND = `psql "$DATABASE_URL" -c "set statement_timeout = 0" -c "drop index concurrently if exists ${ADMIN_AUDIT_RETENTION_INDEX}" -c "create index concurrently ${INDEX}"   # at the server port, not through a transaction pooler; or restart any one server that is connected so: its boot does the same`;

const SEE_THE_BUILD =
  'psql "$DATABASE_URL" -c "select phase, current_locker_pid, blocks_done, blocks_total from pg_stat_progress_create_index"   # how far it is; a pid there is the transaction it waits for';

const howTo = (building: boolean): string => (building ? SEE_THE_BUILD : BUILD_BY_HAND);

interface Standing {
  readonly ready: boolean;
  readonly building: boolean;
}

/** One catalog read a pass. The size only where the index is not there: it waits for whoever locked the table. */
const SQL_READY = `
select case when exists (select 1 from pg_index
                          where indexrelid = to_regclass('${ADMIN_AUDIT_RETENTION_INDEX}') and indisvalid)
            then true else (${IS_LARGE}) is not true end as ready,
       exists (select 1 from pg_stat_progress_create_index
                where relid = to_regclass('${ADMIN_AUDIT_TABLE}')) as building`;

/**
 * Whether a sweep may read the trail: by its VALID index, or all of a small one. Any other pass would read a
 * large trail end to end fifty times an hour, so it takes no row and says so, each time: a retention that
 * deletes nothing must not look like one with nothing to delete. No index at all reads as not ready too, which
 * it is between the drop of a build that was cut off and the next, and where nobody ever built one.
 */
export async function auditTrailReady(executor: PgExecutor): Promise<boolean> {
  const [row] = await executor.query<Standing>(SQL_READY, []);
  if (row?.ready === true) return true;
  const building = row?.building === true;
  logger.warn('admin audit retention deleted nothing', {
    ...FIELDS,
    cause: building
      ? 'the index it reads by is still being built: the pass after that deletes what is due'
      : 'the index it reads by is missing or INVALID on a large table, and nobody is building it: no audit row is deleted until it is there',
    fix: howTo(building),
  });
  return false;
}

/**
 * `null`: there is none. `false`: a build was cut off, or is running now. Of the catalog alone: with the index
 * there, which is every boot but one, the table is not locked.
 */
async function isValid(client: DbClient): Promise<boolean | null> {
  const row = await client.one<{ readonly valid: boolean }>(
    raw(
      `select indisvalid as valid from pg_index where indexrelid = to_regclass('${ADMIN_AUDIT_RETENTION_INDEX}')`,
    ),
  );
  return row?.valid ?? null;
}

async function isLarge(client: DbClient): Promise<boolean> {
  const row = await client.one<{ readonly large: boolean | null }>(
    raw(`select ${IS_LARGE} as large`),
  );
  return row?.large === true;
}

/**
 * The index there before the first sweep, where the table is small. A large one's is begun and not waited for: a
 * boot that waits for minutes is a boot its platform ends, and the build with it. Until it is done a sweep takes
 * no row (`auditTrailReady`), and the trail grows as it did before. Never throws for the large one: what becomes
 * of it is a log line, and the next boot looks again.
 *
 * Nor through a transaction pooler: no session is ours there, so no lock holds two builds apart and a timeout of
 * the role's ends one, and a plain build would hold every audited request. It is refused, and not the boot: a
 * server of another role, connected directly, may be building it.
 */
export async function prepareAdminAuditRetention(client: DbClient): Promise<void> {
  const found = await isValid(client);
  if (found === true) return;
  if (!(await isLarge(client))) {
    await buildNow(client, found === false ? 'access exclusive' : 'share row exclusive');
  } else if ((client as Partial<PostgresClient>).pooler === 'transaction') {
    const refused = poolerSessionRequired(`the build of ${ADMIN_AUDIT_RETENTION_INDEX}`);
    logger.warn('admin audit retention index not built', { ...FIELDS, ...failureFields(refused) });
  } else void buildBeside(client);
}

/**
 * In one transaction that holds the table, so of two servers that boot at once the second finds it built. Every read
 * goes on, a backup's too, but where there is one to drop: that takes the whole table, asked for at the start,
 * since a transaction that read before and writes now would wait for this one and this one for it.
 */
async function buildNow(
  client: DbClient,
  mode: 'share row exclusive' | 'access exclusive',
): Promise<void> {
  await withTransaction(
    async (tx) => {
      await tx.execute(raw(`lock table ${ADMIN_AUDIT_TABLE} in ${mode} mode`));
      const valid = await isValid(tx);
      if (valid === false) await tx.execute(raw(`drop index ${ADMIN_AUDIT_RETENTION_INDEX}`));
      if (valid !== true) await tx.execute(raw(PLAIN_BUILD));
    },
    { client },
  );
}

/** The build's own, of its session: whoever does not get it leaves the index to the server that has it. */
const BUILD_LOCK = `pg_try_advisory_lock(hashtext('${ADMIN_AUDIT_RETENTION_INDEX}'))`;
const BUILD_UNLOCK = `select pg_advisory_unlock(hashtext('${ADMIN_AUDIT_RETENTION_INDEX}'))`;

/**
 * On a session no timeout ends, and begun while no migration runs. A concurrent build waits for every transaction
 * older than itself, an hour's dump too, and a deploy waits for the migration lock for a minute. So that one is given
 * back before the build (letting go of it again at the end does nothing), which holds a lock of its own: one server
 * builds, and no other takes the INVALID index it finds there for one to drop. A migration that wants this very
 * table still waits for it, since Postgres lets no DDL near a table while an index of it is built, so none takes the
 * half-built one for a whole one. What the session finds INVALID is a build nobody is running any more.
 */
async function buildBeside(client: DbClient): Promise<void> {
  const drop = raw(`drop index concurrently if exists ${ADMIN_AUDIT_RETENTION_INDEX}`);
  try {
    await withMigrationLock(client, MIGRATION_LOCK_WAIT_MS, async (session) => {
      const turn = await session.one<{ readonly ours: boolean }>(
        raw(`select ${BUILD_LOCK} as ours`),
      );
      if (turn?.ours !== true) return;
      try {
        await session.execute(raw(`select pg_advisory_unlock(${MIGRATION_LOCK_KEY})`));
        const valid = await isValid(session);
        if (valid === true) return;
        if (valid === false) await session.execute(drop);
        logger.info('admin audit retention index building', FIELDS);
        try {
          await session.execute(raw(`create index concurrently if not exists ${INDEX}`));
        } catch (error) {
          // Best effort, and the failure is the build's: what stays is dropped by the next boot.
          await session.execute(drop).catch(() => undefined);
          throw error;
        }
        logger.info('admin audit retention index built', FIELDS);
      } finally {
        // It can only fail on a session that is gone, and its locks with it.
        await session.execute(raw(BUILD_UNLOCK)).catch(() => undefined);
      }
    });
  } catch (error) {
    // A migration had the lock for longer than this one waited, or the build failed: another server's may be there.
    const now = await client.one<Standing>(raw(SQL_READY)).catch(() => null);
    if (now?.ready === true) return;
    logger.warn('admin audit retention index not built', {
      ...FIELDS,
      cause: `${renderThrowable(error)}; no audit row is deleted until it is there`,
      fix: howTo(now?.building === true),
    });
  }
}

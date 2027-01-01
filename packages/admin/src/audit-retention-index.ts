// Single responsibility: the index the audit sweep reads by, built when an app first switches retention on, on a
// trail that may be years long. A plain build stops every write to the table while it runs, and every audited
// request writes one row. So a large table's is built beside its writes, after the boot and not in its way, and
// one that was cut off is dropped and built again: nothing reads an INVALID index, and every insert pays for it.

import { logger, renderThrowable } from '@ultimat3/core';
import {
  type DbClient,
  MIGRATION_LOCK_WAIT_MS,
  type PostgresClient,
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
    raw(
      `select pg_relation_size(to_regclass('${ADMIN_AUDIT_TABLE}')) >= ${LARGE_TABLE_BYTES} as large`,
    ),
  );
  return row?.large === true;
}

/**
 * The index there before the first sweep, where the table is small. A large one's is begun and not waited for: a
 * boot that waits for minutes is a boot its platform ends, and the build with it. Until it is done a sweep finds
 * no row (`SQL_PURGE`), and the trail grows as it did before. Never throws for the large one: what becomes of it
 * is a log line, and the next boot looks again.
 */
export async function prepareAdminAuditRetention(client: DbClient): Promise<void> {
  const found = await isValid(client);
  if (found === true) return;
  // Through a transaction pooler no session is ours, and nothing can be built outside a transaction.
  const sessionless = (client as Partial<PostgresClient>).pooler === 'transaction';
  if (!sessionless && (await isLarge(client))) void buildBeside(client);
  else await buildNow(client, found === false ? 'access exclusive' : 'share row exclusive');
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

/**
 * Under the migration lock, so one server builds and no migration runs beside it, and on a session no timeout
 * ends: a concurrent build waits for every transaction older than itself. What it finds INVALID there is a build
 * nobody is running any more.
 */
async function buildBeside(client: DbClient): Promise<void> {
  const drop = raw(`drop index concurrently if exists ${ADMIN_AUDIT_RETENTION_INDEX}`);
  const fields = { index: ADMIN_AUDIT_RETENTION_INDEX, table: ADMIN_AUDIT_TABLE };
  try {
    await withMigrationLock(client, MIGRATION_LOCK_WAIT_MS, async (session) => {
      const valid = await isValid(session);
      if (valid === true) return;
      if (valid === false) await session.execute(drop);
      logger.info('admin audit retention index building', fields);
      try {
        await session.execute(raw(`create index concurrently if not exists ${INDEX}`));
      } catch (error) {
        // Best effort, and the failure is the build's: what stays is dropped by the next boot.
        await session.execute(drop).catch(() => undefined);
        throw error;
      }
      logger.info('admin audit retention index built', fields);
    });
  } catch (error) {
    // Another server had the lock for longer than this one waited: most likely it built it.
    if ((await isValid(client).catch(() => null)) === true) return;
    logger.warn('admin audit retention index not built', {
      ...fields,
      cause: `${renderThrowable(error)}; no audit row is deleted while it is INVALID`,
      fix: 'docker compose restart web   # or any one server, however yours are run: its boot drops what is left of the index and builds it again',
    });
  }
}

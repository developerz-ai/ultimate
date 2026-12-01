// Single responsibility: telling every serving process that the schema moved. `migrate()` and
// `rollback()` send it once they applied anything; a process that cached a reading of the catalog
// (`watchRowSecurityReach`) listens and reads again. Delivered on commit, to every session of the
// database that LISTENs, and lost by one that was down: a listener re-reads on every (re)connect.

import { logger, renderThrowable } from '@ultimat3/core';
import type { DbClient } from './client';
import { raw } from './sql';

/** The one channel. An identifier, so `LISTEN` takes it unquoted (`listen.ts`). */
export const SCHEMA_CHANGED_CHANNEL = 'x_schema_changed';

/** The payload of an announcement sent after a step that failed: a listener may tell it apart. */
export const SCHEMA_CHANGE_AFTER_FAILURE = 'failed';

/**
 * `NOTIFY` on `client`, the session that changed the schema: a command, not a call, so no
 * `EXECUTE` privilege on `pg_notify` gates it and a migrator always may. Its payload is one of two
 * constants, spelled as literals: `NOTIFY` binds no parameter.
 */
export async function announceSchemaChange(
  client: DbClient,
  payload: '' | typeof SCHEMA_CHANGE_AFTER_FAILURE = '',
): Promise<void> {
  await client.execute(
    raw(
      payload === ''
        ? `NOTIFY ${SCHEMA_CHANGED_CHANNEL}`
        : `NOTIFY ${SCHEMA_CHANGED_CHANNEL}, '${SCHEMA_CHANGE_AFTER_FAILURE}'`,
    ),
  );
}

/**
 * The announcement after a statement that already committed on its own (`create database`, a
 * concurrent index): logged when it cannot be sent (a full notification queue), never thrown, so
 * the migration goes on to its ledger row, whose own announcement follows. Throwing would leave
 * the committed statement unrecorded, and running the migration again would repeat it.
 */
export async function announceCommitted(client: DbClient): Promise<void> {
  await announceSchemaChange(client).catch((unsent: unknown) => {
    logger.warn('db.schema_change_unannounced', { error: renderThrowable(unsent) });
  });
}

/**
 * `step`, and an announcement when it fails: a migration outside a transaction may have committed
 * part of itself (`enable row level security`, then a failing statement) with no ledger row to
 * carry the news. An announcement that cannot be sent is logged; the step's own error is thrown.
 */
export async function announcingFailure<T>(client: DbClient, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    await announceSchemaChange(client, SCHEMA_CHANGE_AFTER_FAILURE).catch((unsent: unknown) => {
      logger.warn('db.schema_change_unannounced', { error: renderThrowable(unsent) });
    });
    throw error;
  }
}

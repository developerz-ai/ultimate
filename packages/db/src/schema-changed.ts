// Single responsibility: telling every serving process that the schema moved. `migrate()` and
// `rollback()` send it once they applied anything; a process that cached a reading of the catalog
// (`watchRowSecurityReach`) listens and reads again. Delivered on commit, to every session of the
// database that LISTENs, and lost by one that was down: a listener re-reads on every (re)connect.

import { logger, renderThrowable } from '@ultimat3/core';
import type { DbClient } from './client';
import { sql } from './sql';

/** The one channel. An identifier, so `LISTEN` takes it unquoted (`listen.ts`). */
export const SCHEMA_CHANGED_CHANNEL = 'x_schema_changed';

/** `pg_notify` on `client`, the session that changed the schema: no payload, the change is the news. */
export async function announceSchemaChange(client: DbClient): Promise<void> {
  await client.execute(sql`select pg_notify(${SCHEMA_CHANGED_CHANNEL}, ${''})`);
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
    await announceSchemaChange(client).catch((unsent: unknown) => {
      logger.warn('db.schema_change_unannounced', { error: renderThrowable(unsent) });
    });
    throw error;
  }
}

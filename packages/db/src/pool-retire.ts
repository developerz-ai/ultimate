// Single responsibility: letting go of a pool. One that stopped answering is cut in the background:
// Bun.SQL exposes no one connection to close, and a statement past its bound means a dead path, so its
// siblings on that path are suspect too, and the next statement builds a new pool. One a larger pool
// replaced is alive: it stays open until the work it admitted is done, within the role's budget.

import { logger, renderThrowable, type Scheduler } from '@ultimat3/core';
import type { BunSqlDriver } from './bun-sql';
import type { PoolGate } from './pool-gate';
import { unrefSchedule } from './pool-timer';

/**
 * Measured against a TCP proxy blackholing every connection: `close({ timeout: 1 })` returned at
 * 1003 ms, the hung statement rejected `ERR_POSTGRES_CONNECTION_CLOSED`, a new pool answered on the
 * same proxy. **The unit is seconds.** Total: a caller is already holding the error that matters.
 */
export async function closeRetiredPool(pool: Pick<BunSqlDriver, 'close'>): Promise<void> {
  try {
    await pool.close({ timeout: 1 });
  } catch (error) {
    logger.warn('db.pool.retire_failed', { error: renderThrowable(error) });
  }
}

export interface ReplacedPool {
  readonly pool: Pick<BunSqlDriver, 'close'>;
  readonly gate: Pick<PoolGate, 'emptied'>;
}

/**
 * A pool replaced by a larger one (`grow`). Closed only once every slot it gave out came back: the
 * driver refuses what it has not sent yet (`Connection closed`) the moment `close()` is called, and
 * a statement or a pin that holds its slot may not have reached the wire. Past `drainTimeoutMs`
 * whatever is left is cut; `0` (`migrate`, `replicator`) waits for it, as their `close()` does.
 *
 * Answers whether the work finished, and never rejects: `close()` awaits it, and nobody else does.
 */
export async function drainReplacedPool(
  { pool, gate }: ReplacedPool,
  drainTimeoutMs: number,
  schedule: Scheduler = unrefSchedule,
): Promise<boolean> {
  let disarm: (() => void) | undefined;
  const finished = await Promise.race([
    gate.emptied().then(() => true),
    ...(drainTimeoutMs === 0
      ? []
      : [
          new Promise<false>((resolve) => {
            disarm = schedule(() => resolve(false), drainTimeoutMs);
          }),
        ]),
  ]);
  disarm?.();
  if (!finished) logger.warn('db.pool.replaced_cut', { drainTimeoutMs });
  await closeRetiredPool(pool);
  return finished;
}

// Single responsibility: letting go of a pool. One that stopped answering is cut in the background:
// Bun.SQL exposes no one connection to close, and a statement past its bound means a dead path, so its
// siblings on that path are suspect too, and the next statement builds a new pool. One a larger pool
// replaced is alive: it stays open until the work it admitted is done, within the role's budget.

import { logger, type Role, renderThrowable, type Scheduler } from '@ultimat3/core';
import type { BunSqlDriver } from './bun-sql';
import { dbUnavailable, drainTimeout } from './errors';
import type { GatedPool, PoolGate } from './pool-gate';
import { unrefSchedule } from './pool-timer';

/**
 * Measured against a TCP proxy blackholing every connection: `close({ timeout: 1 })` returned at
 * 1003 ms, the hung statement rejected `ERR_POSTGRES_CONNECTION_CLOSED`, a new pool answered on the
 * same proxy. **The unit is seconds.** Total: a caller is already holding the error that matters.
 */
export async function closeRetiredPool(
  pool: Pick<BunSqlDriver, 'close'>,
  timeoutSeconds = 1,
): Promise<void> {
  try {
    await pool.close({ timeout: timeoutSeconds });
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

/** `close()`'s half: the pool in force, refused to anyone waiting and drained within the budget. */
export async function drainClosingPool(
  closing: GatedPool & ReplacedPool,
  drainTimeoutMs: number,
  role: Role,
): Promise<void> {
  // A queued statement must not outlive this and open a pool in a process shutting down.
  closing.gate.refuseWaiting(
    dbUnavailable('the pool closed while this statement waited for a slot'),
  );
  // Only THIS pool's counter leaves the totals; its in-flight work settles against it.
  closing.demand.close();
  const { pool } = closing;
  // BOUNDED, `As of 2026-08-27`, and through the driver's OWN option rather than a race here.
  // This was a bare `await pool.close()`, and `Bun.SQL`'s `end()` waits on an outstanding
  // reserved connection without ever giving up — measured three runs per case on Bun 1.3.14
  // AND 1.4.0, no database outage involved (#394). So a role whose database went away
  // mid-shutdown never finished shutting down, and the operator's only signal was a container
  // that burned its whole termination grace period before SIGKILL.
  //
  // `BunSqlDriver.close` has declared `{ timeout }` since this port was written and NOTHING
  // ever passed it — the capability was in the seam, unused, exactly like `setOfflineMode` on
  // the CDP port. Measured with a reserve outstanding: `close({ timeout: 1 })` returns in
  // ~1002ms on 1.3.14, 1.4.0 and 1.4.1-canary alike, where a bare `close()` never returns.
  //
  // **The unit is SECONDS**, not milliseconds. `timeout: 5000` would be an eighty-three minute
  // shutdown budget, which is the same hang with extra steps.
  if (drainTimeoutMs === 0) {
    // `migrate` and `replicator`, for `acquireTimeoutMs`' reason: a run-once role cutting off
    // its own session mid-statement is worse than a slow exit.
    await pool.close();
    return;
  }
  // `performance.now()`, never `Date.now()`, and the reason is this repo rather than NTP: the
  // framework preload freezes `Date` for every test in the tree (`installDeterminism`), so a
  // duration subtracted from `Date.now()` is 0 in all of them — the branch below could not
  // fire, and the test asserting it would have been one that cannot fail.
  const started = performance.now();
  await pool.close({ timeout: drainTimeoutMs / 1000 });
  // The driver RESOLVES when it gives up — it does not reject — so the elapsed time is the only
  // thing that separates "drained" from "abandoned". Reporting it is the point: a drain that
  // silently gave up looks exactly like a clean one, and the work still in flight is lost with
  // no line anywhere saying so. The pool is gone either way, which is why this is terminal.
  if (performance.now() - started >= drainTimeoutMs) {
    throw drainTimeout(drainTimeoutMs, role);
  }
}

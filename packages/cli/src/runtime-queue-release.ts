// Stopping what `runtime-queue.ts` started: every ambient accessor back to its default, then the
// queue, the primary and the standby closed. Every step runs, whatever the one before it did.

import { logger, mapBounded, renderThrowable } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { setDbClient } from '@ultimat3/db';
import type { JobDriver } from '@ultimat3/jobs';
import type { PortRelease } from './runtime-ports';
import type { DevDbClient } from './runtime-queue';

/**
 * Release every ambient accessor, then the resources behind them, in that order: a driver reset
 * after its database is closed leaves a window where `jobDriver()` answers over a dead socket.
 * A stale driver is worse than none — the next command sees one installed and skips queue
 * startup entirely, so every query it makes fails on a connection this process already dropped.
 *
 * The facade goes with the driver for the same reason: an enqueue routed through a store bound to
 * a closed client is a staged row nothing will ever publish — and the event bus with both, or a
 * `publishEvent` after `stop()` runs over the closed pool.
 */
export async function releaseQueue(
  db: DevDbClient,
  jobs: JobDriver | undefined,
  replica?: PostgresClient,
  releases: readonly PortRelease[] = [],
): Promise<void> {
  const steps: readonly (() => void | Promise<void>)[] = [
    // Every queue port back to its package default, newest first — the idempotency store, the
    // facade and the bus all hold this client, and the next command in this process would otherwise
    // reserve keys, stage rows or publish over a closed one.
    ...[...releases].reverse(),
    () => setDbClient(undefined),
    () => jobs?.close?.(),
    () => db.close(),
    // After the primary, and never instead of it: a standby pool left open is a connection slot on
    // the other server that nothing in this process can reach again.
    () => replica?.close(),
  ];
  // Every step runs and the first failure is rethrown, as `releaseOrThrow` does for the stops above
  // this one: an app's own queue that would not close left both pools open behind it. The first is the
  // cause; each later one is a connection still open that nothing else would name.
  const ended = await mapBounded(steps, (step) => step(), { width: 1, settle: 'all' });
  const [first, ...others] = ended.filter((step) => step.status === 'rejected');
  for (const { reason } of others) {
    logger.warn('queue.release.failed', { error: renderThrowable(reason) });
  }
  if (first !== undefined) throw first.reason;
}

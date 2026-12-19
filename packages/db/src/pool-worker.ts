// Single responsibility: a worker's pool sized from the job slots it serves. The slots come from
// the caller (the boot has read `jobs.concurrency` by then); this package never imports `jobs`,
// so the number arrives as a number and the reserve is `WORKER_POOL_RESERVE`.

import { assert, logger } from '@ultimat3/core';
import {
  POOL_MAX_ENV,
  type PoolProfile,
  poolMaxFromEnv,
  WORKER_POOL_RESERVE,
} from './pool-profile';

/** The one log message the shortfall writes: a subscriber matches `log.record`'s `message`. */
export const POOL_BELOW_CONCURRENCY = 'db.pool.below_concurrency';

/** What a worker pool too small for its slots is told — logged, never thrown. */
export interface PoolShortfall {
  readonly code: 'X_DB_POOL_BELOW_CONCURRENCY';
  readonly cause: string;
  readonly fix: string;
  readonly max: number;
  readonly slots: number;
}

/**
 * A supervised child's container: `DATABASE_POOL_MAX`, once set, is the CONTAINER's, split evenly
 * across its `processes` — so the number a short child is told is `max`, the container total whose
 * even split covers every child's slots + reserve, never the child's own need.
 */
export interface ContainerPoolNeed {
  readonly processes: number;
  readonly max: number;
}

/** The connections a worker with `slots` job slots needs: one per slot, plus its own reserve. */
export function workerPoolMax(slots: number): number {
  assert(
    Number.isSafeInteger(slots) && slots >= 0,
    `worker slots is ${String(slots)}; it must be a whole number of 0 or more`,
    'pass the slots the worker serves (the sum of jobs.concurrency over its queues) to workerPoolMax(slots)',
  );
  return slots + WORKER_POOL_RESERVE;
}

/**
 * The warning for a pool of `max` under `slots` busy job slots, or nothing when it fits. Below
 * `slots + reserve` every busy slot leaves the announce, heartbeat or outbox claim waiting on a
 * full pool — the registry row lapses and staged jobs sit unpublished while the jobs run.
 */
export function poolBelowConcurrency(
  max: number,
  slots: number,
  container?: ContainerPoolNeed,
): PoolShortfall | undefined {
  const needed = workerPoolMax(slots);
  if (max >= needed) return undefined;
  if (container !== undefined) return childBelowConcurrency(max, slots, container);
  const fewer = max - WORKER_POOL_RESERVE;
  const lower =
    fewer >= 1
      ? `   # or jobs.maxInFlight: ${fewer} in app.config.ts — caps this process's runs across every queue at ${POOL_MAX_ENV} - ${WORKER_POOL_RESERVE}; jobs.concurrency is per queue`
      : '';
  return {
    code: 'X_DB_POOL_BELOW_CONCURRENCY',
    cause: `${POOL_MAX_ENV}=${max} is below this worker's ${slots} job slot(s) + ${WORKER_POOL_RESERVE} for its own announce, heartbeat and outbox claim: with every slot busy those wait on a full pool, end in X_DB_POOL_EXHAUSTED, and the worker's registry row lapses while it is working`,
    fix: `export ${POOL_MAX_ENV}=${needed}${lower}`,
    max,
    slots,
  };
}

/**
 * A child's shortfall. Its own need exported at the container would be split N ways and starve
 * every child's reserve; and `jobs.concurrency` is per container, so no child-sized hint is offered.
 */
function childBelowConcurrency(
  max: number,
  slots: number,
  container: ContainerPoolNeed,
): PoolShortfall {
  const { processes } = container;
  return {
    code: 'X_DB_POOL_BELOW_CONCURRENCY',
    cause: `this process's pool of ${max} (its share of the container's ${POOL_MAX_ENV}, split across ${processes} processes) is below its ${slots} job slot(s) + ${WORKER_POOL_RESERVE} for its own announce, heartbeat and outbox claim: with every slot busy those wait on a full pool, end in X_DB_POOL_EXHAUSTED, and the worker's registry row lapses while it is working`,
    fix: `export ${POOL_MAX_ENV}=${container.max}   # the CONTAINER's total: split across its ${processes} processes, each share covers that child's slots + ${WORKER_POOL_RESERVE}`,
    max,
    slots,
  };
}

export interface WorkerPoolOptions {
  /** Job slots this process serves: Σ `jobs.concurrency` over its queues, capped by `maxInFlight`. */
  readonly slots: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Where the shortfall goes; the logger's `warn` unless a test captures it. */
  readonly warn?: (shortfall: PoolShortfall) => void;
  /** Set in a supervised child: the fix then names the container's total (`ContainerPoolNeed`). */
  readonly container?: ContainerPoolNeed | undefined;
}

// No process-wide "already logged" memo: one outlived the boot it deduplicated, so a second boot
// in one process (a re-run test, a restarted server) went silent. Once per boot is structural —
// the boot asks here once, and the worker's start re-asks only when its slots outgrew the boot's.
const logShortfall = (shortfall: PoolShortfall): void => {
  logger.warn(POOL_BELOW_CONCURRENCY, { ...shortfall });
};

/**
 * A pool of `max` judged against `slots`: the shortfall, logged through `warn` (the process
 * logger by default) on every call that finds one, and answered either way. A caller that asks
 * twice about one pool dedups itself, as the worker's start does (`recheckWorkerPool`).
 */
export function notePoolShortfall(
  max: number,
  slots: number,
  warn: (shortfall: PoolShortfall) => void = logShortfall,
  container?: ContainerPoolNeed,
): PoolShortfall | undefined {
  const shortfall = poolBelowConcurrency(max, slots, container);
  if (shortfall !== undefined) warn(shortfall);
  return shortfall;
}

/**
 * The worker's pool override, called once at boot. Unset `DATABASE_POOL_MAX` → `slots + reserve`.
 * Set → the operator's number, kept even when short: a refusal would stop a fleet whose database
 * may have no room for more, so the shortfall is one coded warning instead.
 */
export function workerPoolFor(options: WorkerPoolOptions): Partial<PoolProfile> {
  const set = poolMaxFromEnv(options.env).max;
  if (set === undefined) return { max: workerPoolMax(options.slots) };
  notePoolShortfall(set, options.slots, options.warn, options.container);
  return { max: set };
}

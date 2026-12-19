// The job slots a worker runs, and the pool it was booted with judged against them at its start.
// The boot sized the pool before the app's modules loaded (`runtime-queue-pool.ts`), so a queue only
// a registered job names was not counted; the start counts it, and says so when the pool is short.

import type { JobsConcurrency, SupervisedChild } from '@ultimat3/core';
import { childShare, logger } from '@ultimat3/core';
import type { PoolShortfall, WorkerPoolOptions } from '@ultimat3/db';
import {
  baseClient,
  dbClientInstalled,
  POOL_BELOW_CONCURRENCY,
  poolBelowConcurrency,
  workerPoolMax,
} from '@ultimat3/db';
import { DEFAULT_QUEUE, registeredJobs } from '@ultimat3/jobs';
import type { WorkerConfig } from './runtime-jobs';
import { childWorkerShare } from './runtime-jobs-share';

/** The container's only process: `childWorkerShare` then answers each total unsplit. */
const ALONE = { index: 0, count: 1 } as const;

/** What `jobWorker` is handed that decides how many jobs it runs at once. */
export interface SlotOptions {
  readonly queues?: readonly string[] | undefined;
  readonly concurrency?: JobsConcurrency | undefined;
  readonly maxInFlight?: number | undefined;
}

/**
 * Σ slots over `queues` (none named: `default`, `jobWorker`'s own), capped by `maxInFlight` — a
 * supervised `child`'s share of each when one is given. Read through `childWorkerShare`, so a table
 * is read by own key with the default for the rest, by the one rule the worker's share uses.
 */
export function slotsOf(options: SlotOptions, child: SupervisedChild = ALONE): number {
  const named = options.queues ?? [];
  const share = childWorkerShare({
    queues: named.length === 0 ? [DEFAULT_QUEUE] : named,
    concurrency: options.concurrency,
    maxInFlight: options.maxInFlight,
    child,
  });
  const slots = Object.values(share.concurrency).reduce((sum, count) => sum + count, 0);
  return share.maxInFlight === undefined ? slots : Math.min(slots, share.maxInFlight);
}

/**
 * The container-wide options a worker's config serves NOW: `WORKER_QUEUES` exactly, else
 * `jobs.queues` plus every job registered so far — at boot, before the app loads, that is the
 * configured queues alone.
 */
export function servedOptions(worker: WorkerConfig): SlotOptions {
  const queues = worker.exact
    ? worker.queues
    : [...new Set([...worker.queues, ...registeredJobs().map((handle) => handle.queue)])];
  return { queues, concurrency: worker.concurrency, maxInFlight: worker.maxInFlight };
}

/** The slots `servedOptions` runs in this process: a supervised child's share of them. */
export function servedSlots(worker: WorkerConfig): number {
  return slotsOf(servedOptions(worker), worker.child ?? ALONE);
}

/** What a short supervised child is told: `@ultimat3/db`'s `ContainerPoolNeed`. */
export type ContainerPoolNeed = NonNullable<WorkerPoolOptions['container']>;

/**
 * The container's `DATABASE_POOL_MAX` for `count` children serving `options`: the least total whose
 * even split (`childShare`, the supervisor's for a number the operator set) gives every child its
 * own slots + the reserve. Their sum is not it: an uneven table's busy child would get the average.
 */
export function containerPoolNeed(options: SlotOptions, count: number): ContainerPoolNeed {
  const needs = Array.from({ length: count }, (_, index) =>
    workerPoolMax(slotsOf(options, { index, count })),
  );
  let max = needs.reduce((sum, need) => sum + need, 0);
  while (needs.some((need, index) => childShare(max, index, count) < need)) max += 1;
  return { processes: count, max };
}

/**
 * The installed pool's `max`, when it is one pool this boot can read: a replicated pair or PGlite
 * has no single `profile`, and none installed means no boot sized one.
 */
export function installedPoolMax(): number | undefined {
  if (!dbClientInstalled()) return undefined;
  const client: object = baseClient();
  if (!('profile' in client)) return undefined;
  const profile = (client as { readonly profile: { readonly max?: unknown } }).profile;
  return typeof profile.max === 'number' ? profile.max : undefined;
}

/** The installed client when it is one pool that can grow; a replicated pair or PGlite cannot. */
function growableClient(): { grow(max: number): boolean } | undefined {
  if (!dbClientInstalled()) return undefined;
  const client: object = baseClient();
  if (!('grow' in client) || typeof client.grow !== 'function') return undefined;
  return client as { grow(max: number): boolean };
}

/**
 * At the worker's start, for a pool the FRAMEWORK sized (`DATABASE_POOL_MAX` unset, no supervisor):
 * when the slots outgrew the `sized` ones the boot built it for, the pool grows to slots + the
 * reserve before the first claim, where a warning would have left it short. Answers the new `max`.
 */
export function growWorkerPool(options: SlotOptions, sized: number): number | undefined {
  const slots = slotsOf(options);
  const client = growableClient();
  if (slots <= sized || client === undefined) return undefined;
  const from = installedPoolMax();
  const to = workerPoolMax(slots);
  if (!client.grow(to)) return undefined;
  logger.info('db.pool.grown', { from, to, slots });
  return to;
}

const logShortfall = (shortfall: PoolShortfall): void => {
  logger.warn(POOL_BELOW_CONCURRENCY, { ...shortfall });
};

/**
 * At the worker's start: `pool` against the slots it will run — `child`'s share of the container's
 * `options` — only when they outgrew the `sized` slots the boot built the pool for; otherwise the
 * boot already said what there was to say (`workerPoolFor`), and saying it twice is noise.
 */
export function recheckWorkerPool(
  options: SlotOptions,
  sized: number,
  pool: number | undefined,
  warn: (shortfall: PoolShortfall) => void = logShortfall,
  child?: SupervisedChild,
): PoolShortfall | undefined {
  const slots = slotsOf(options, child ?? ALONE);
  if (pool === undefined || slots <= sized) return undefined;
  const container = child === undefined ? undefined : containerPoolNeed(options, child.count);
  const shortfall = poolBelowConcurrency(pool, slots, container);
  if (shortfall !== undefined) warn(shortfall);
  return shortfall;
}

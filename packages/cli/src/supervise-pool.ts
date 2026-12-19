// The container's database pool — `DATABASE_POOL_MAX`, else the role's profile, else for a sized
// worker its job slots plus a reserve per process — which the supervisor splits across its
// children (`childShare`) and the count never exceeds.

import type { AppConfig, Role } from '@ultimat3/core';
import { POOL_PROFILES, poolMaxFromEnv, WORKER_POOL_RESERVE } from '@ultimat3/db';
import { workerSlots } from './runtime-queue-pool';
import type { ServeOptions } from './serve-types';

/** What sizes a worker container: the app's `jobs.*` and how many processes share the pool. */
export interface ContainerPoolSizing {
  readonly config: AppConfig | undefined;
  readonly processes: number;
}

/**
 * The container's pool: `DATABASE_POOL_MAX`, else the role's profile. A worker given `sizing` is its
 * container's job slots + `WORKER_POOL_RESERVE` per process — each child runs its own announce,
 * heartbeat and outbox claim, so one reserve split N ways starved all but the first.
 */
export function containerPool(
  options: ServeOptions,
  role: Role,
  sizing?: ContainerPoolSizing,
): number {
  const set = poolMaxFromEnv(options.env).max;
  if (set !== undefined) return set;
  if (role !== 'worker' || sizing === undefined) return POOL_PROFILES[role].max;
  // The CONTAINER's slots: a child's own `ULTIMATE_CHILD` would answer one share of them.
  const container = { ...options.env, ULTIMATE_CHILD: undefined };
  return workerSlots(sizing.config, container) + WORKER_POOL_RESERVE * sizing.processes;
}

/**
 * Each child's pool, by index: its OWN slots (`ULTIMATE_CHILD`'s share of every queue) + the
 * reserve. An even split of the container's pool gave an uneven table's busy child too few — a
 * `{ a: 1, b: 1 }` worker over 2 is 2 slots and 0. Only for a worker whose operator set no
 * `DATABASE_POOL_MAX`: a number they set is split evenly, as it always was.
 */
export function childPools(
  options: ServeOptions,
  role: Role,
  config: AppConfig | undefined,
  count: number,
): readonly number[] | undefined {
  if (role !== 'worker' || poolMaxFromEnv(options.env).max !== undefined) return undefined;
  return Array.from(
    { length: count },
    (_, index) =>
      workerSlots(config, { ...options.env, ULTIMATE_CHILD: `${String(index)}/${String(count)}` }) +
      WORKER_POOL_RESERVE,
  );
}

/**
 * The connections a container of `count` processes holds from its pool: the children's own pools
 * summed when the boot sizes each (`childPools`), else `containerPool` — what `x doctor` reports,
 * asked of the same two functions `supervise-run.ts` hands the supervisor.
 */
export function heldPool(
  options: ServeOptions,
  role: Role,
  config: AppConfig | undefined,
  count: number,
): number {
  const own = childPools(options, role, config, count);
  if (own !== undefined) return own.reduce((sum, pool) => sum + pool, 0);
  return containerPool(options, role, { config, processes: count });
}

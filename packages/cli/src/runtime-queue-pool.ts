// The boot's pool override for this process: a worker's is its job slots plus the reserve its own
// announce, heartbeat and outbox claim query on (`@ultimat3/db`'s `workerPoolFor`); every other
// role's is `DATABASE_POOL_MAX` alone. Split from `runtime-queue.ts`, which only applies it.

import type { AppConfig } from '@ultimat3/core';
import { resolveRole } from '@ultimat3/core';
import type { PoolProfile } from '@ultimat3/db';
import { poolMaxFromEnv, workerPoolFor } from '@ultimat3/db';
import type { Env } from './runtime-bindings';
import { workerConfigOf } from './runtime-jobs';
import { containerPoolNeed, servedOptions, servedSlots } from './runtime-jobs-pool';

/**
 * The job slots this process runs at once: Σ `jobs.concurrency` over the queues it serves, capped
 * by `jobs.maxInFlight`, a supervised child's share of each. Read at `startDb`, before the app's
 * modules load, so the served queues are `WORKER_QUEUES`, else `jobs.queues` plus every job
 * registered so far, else `default` — `jobWorker`'s own fallback.
 */
export function workerSlots(config: AppConfig | undefined, env: Env): number {
  return servedSlots(workerConfigOf(config, env));
}

/**
 * What `startDb` layers over the role's profile. A worker: `slots + 3` unless `DATABASE_POOL_MAX`
 * says, and one `X_DB_POOL_BELOW_CONCURRENCY` line when what it says leaves no reserve. The role is
 * read from `env` as `postgresClient` reads it, so the override and the profile name one role.
 */
export function bootPoolProfile(env: Env, config: AppConfig | undefined): Partial<PoolProfile> {
  if (resolveRole({ env }) !== 'worker') return poolMaxFromEnv(env);
  const worker = workerConfigOf(config, env);
  const slots = servedSlots(worker);
  // A child's `DATABASE_POOL_MAX` is its share of the container's: a shortfall names the container's.
  if (worker.child === undefined) return workerPoolFor({ slots, env });
  const container = containerPoolNeed(servedOptions(worker), worker.child.count);
  return workerPoolFor({ slots, env, container });
}

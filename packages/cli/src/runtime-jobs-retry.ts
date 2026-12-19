// The retry of a job that declares none, from `jobs.maxAttempts` / `jobs.backoff`: every role's,
// installed by `startQueue`. Apart from `runtime-jobs.ts` (the worker's queues and slots) so the
// boot every role shares — `ROLE=migrate` included — never loads the worker's pool sizing.

import type { AppConfig } from '@ultimat3/core';
import { installDefaultRetry, resetDefaultRetry } from '@ultimat3/jobs/adapter';

/**
 * `jobs.maxAttempts` and `jobs.backoff`, installed as the retry of a job that declares none. In
 * EVERY role, never the worker alone: the process that enqueues stamps the row's `max_attempts`
 * from the policy the worker retries by. No config is the framework's own default again.
 */
export function installJobsRetry(config: AppConfig | undefined): void {
  if (config === undefined) resetDefaultRetry();
  else installDefaultRetry({ attempts: config.jobs.maxAttempts, backoff: config.jobs.backoff });
}

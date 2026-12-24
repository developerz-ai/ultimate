// The steps of a run its claim handed over without them (`ClaimedJob.steps`): one taken over, on
// Postgres, from a worker whose lease had lapsed. Read by the worker before the body starts.

import { ambientClock } from '@ultimat3/core';
import type { ClaimedJob, JobDriver } from './driver';
import type { StepRecord } from './steps-store';

const FIRST_PAUSE_MS = 100;

/**
 * Complete, because the claim has committed: a step write locks the run's row to read whose it is
 * (`SQL_STEP_PUT`), so one of the worker before landed ahead of the claim, or waits for it and is
 * refused.
 *
 * Asked again for up to `patienceMs`: an attempt is spent once the row's lease lapses, and a database
 * away for less than that cost none while the claim carried the steps. The caller renews the lease
 * meanwhile, and hands the row back uncounted on a throw. `signal` ends the wait: a drain, a lost lease.
 */
export async function takenOverSteps(
  driver: JobDriver,
  { runId }: Pick<ClaimedJob, 'runId'>,
  { patienceMs, signal }: { readonly patienceMs: number; readonly signal: AbortSignal },
): Promise<readonly StepRecord[]> {
  let waitedMs = 0;
  for (let pauseMs = FIRST_PAUSE_MS; ; pauseMs *= 2) {
    try {
      return await driver.steps.list(runId);
    } catch (error) {
      if (waitedMs + pauseMs > patienceMs) throw error;
    }
    await ambientClock().sleep(pauseMs, signal);
    waitedMs += pauseMs;
  }
}

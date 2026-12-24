// What a worker's `interrupted` counts: the attempts its own drain cut short, and never a run somebody
// cancelled — a rollout alert on the counter is not to go off because an operator stopped a job.

import { expect, test } from 'bun:test';
import type { JobExecution } from './execute-result';
import { JOB_OUTCOME_LABELS } from './metrics';
import { createWorkerTally } from './worker-tally';

const attempt = (outcome: JobExecution['outcome']): JobExecution => ({
  outcome,
  jobId: 'j',
  job: 'checkout',
  attempt: 1,
  durationMs: 0,
  steps: [],
  replayed: [],
});

test('a drained attempt is counted as interrupted, a cancelled run as nothing', () => {
  const tally = createWorkerTally();
  const untouched = tally.snapshot();
  tally.count(attempt('cancelled'));
  expect(tally.snapshot()).toEqual(untouched);
  tally.count(attempt('interrupted'));
  expect(tally.snapshot()).toEqual({ ...untouched, interrupted: 1 });
  // Neither is a finished job, nor a failed one, in `jobs_total`.
  expect([JOB_OUTCOME_LABELS.interrupted, JOB_OUTCOME_LABELS.cancelled]).toEqual([null, null]);
});

// What a worker's `interrupted` counts: the attempts its own drain cut short. A run somebody cancelled
// answers that outcome too, once it is undone, and is told apart by `cancelled` — a rollout alert on the
// counter is not to go off because an operator stopped a job.

import { expect, test } from 'bun:test';
import type { JobExecution } from './execute-result';
import { JOB_OUTCOME_LABELS } from './metrics';
import { createWorkerTally } from './worker-tally';

const attempt = (
  extra: Pick<JobExecution, 'outcome' | 'cancelled' | 'turnedRound'>,
): JobExecution => ({
  ...extra,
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
  tally.count(attempt({ outcome: 'interrupted', cancelled: true }));
  expect(tally.snapshot()).toEqual(untouched);
  // Nor one whose body threw as it was stopped: it kept the word for the throw.
  tally.count(attempt({ outcome: 'dead-lettered', cancelled: true }));
  tally.count(attempt({ outcome: 'retried', cancelled: true }));
  // Nor one a cancel turned round: the attempt that undoes its steps ends the run.
  tally.count(attempt({ outcome: 'retried', turnedRound: true }));
  tally.count(attempt({ outcome: 'completed', turnedRound: true }));
  expect(tally.snapshot()).toEqual(untouched);
  tally.count(attempt({ outcome: 'interrupted' }));
  expect(tally.snapshot()).toEqual({ ...untouched, interrupted: 1 });
  // Neither is a finished job, nor a failed one, in `jobs_total`.
  expect(JOB_OUTCOME_LABELS.interrupted).toBeNull();
});

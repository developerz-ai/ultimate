// The `JobDriver` contract as shared examples: `behavesLike(jobDriverConformance, () => driver)`
// runs every check in `job-driver-checks.ts` against a driver of your own, one test per check.
// The subject is called once per test — hand back a fresh driver, or one store with no rows a
// check could mistake for its own (each check claims only from a queue it named).

import { test } from 'bun:test';
import { paced } from '@ultimat3/core/test-pace';
import type { JobDriver } from '@ultimat3/jobs';
import { holdTo } from './conformance-rule';
import { JOB_DRIVER_CHECKS } from './job-driver-checks';
import type { SharedExamples } from './shared-examples';
import { sharedExamples } from './shared-examples';

/** A new rule may not turn a slow store red by the clock either: the longest waits out 2 s of it. */
const ADDED_MS = 30_000;
const SUITE = { name: 'jobDriverConformance', examples: 'a job driver', subject: 'job driver' };

export const jobDriverConformance: SharedExamples<JobDriver | Promise<JobDriver>> = sharedExamples(
  SUITE.examples,
  (subject) => {
    for (const check of JOB_DRIVER_CHECKS) {
      const deadline = check.addedInMinor === true ? paced(ADDED_MS) : undefined;
      test(
        check.name,
        () => holdTo(SUITE, check, async () => check.run(await subject())),
        deadline,
      );
    }
  },
);

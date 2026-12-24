// The `JobDriver` contract as shared examples: `behavesLike(jobDriverConformance, () => driver)`
// runs every check in `job-driver-checks.ts` against a driver of your own, one test per check.
// The subject is called once per test — hand back a fresh driver, or one store with no rows a
// check could mistake for its own (each check claims only from a queue it named).

import { test } from 'bun:test';
import { renderThrowable, stringField } from '@ultimat3/core';
import { paced } from '@ultimat3/core/test-pace';
import type { JobDriver } from '@ultimat3/jobs';
import type { JobDriverCheck } from './job-driver-checks';
import { JOB_DRIVER_CHECKS } from './job-driver-checks';
import type { SharedExamples } from './shared-examples';
import { sharedExamples } from './shared-examples';
import { isStrictProof, TEST_PROOF_ENV } from './test-proof';
import { warnTest } from './test-warning';

/** A new rule may not turn a slow store red by the clock either: the longest waits out 2 s of it. */
const ADDED_MS = 30_000;
const SHOWN_CHARS = 240;

/** What the check found, as one plain line: an assertion's message is a coloured diff. */
const found = (error: unknown): string => {
  const text = Bun.stripANSI(stringField(error, 'message') ?? renderThrowable(error));
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > SHOWN_CHARS ? `${line.slice(0, SHOWN_CHARS)}…` : line;
};

/** `check` held against `driver`; a rule added in a minor warns where the proof is not strict. */
async function hold(check: JobDriverCheck, driver: JobDriver): Promise<void> {
  if (check.addedInMinor !== true || isStrictProof()) return check.run(driver);
  try {
    await check.run(driver);
  } catch (error) {
    warnTest({
      cause: `jobDriverConformance: this job driver breaks "${check.name}", a rule it is red on without ${TEST_PROOF_ENV}=warn: ${found(error)}`,
      fix: `${TEST_PROOF_ENV}=strict bun test -t 'behaves like a job driver'   # shows the whole difference; change the driver until it is green`,
    });
  }
}

export const jobDriverConformance: SharedExamples<JobDriver | Promise<JobDriver>> = sharedExamples(
  'a job driver',
  (subject) => {
    for (const check of JOB_DRIVER_CHECKS) {
      const deadline = check.addedInMinor === true ? paced(ADDED_MS) : undefined;
      test(check.name, async () => hold(check, await subject()), deadline);
    }
  },
);

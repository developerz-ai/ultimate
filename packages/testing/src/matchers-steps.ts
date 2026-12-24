// `recordSteps`, behind `toEmitSteps`: runs a job body against a step API that records names
// instead of persisting outputs. The body gets the arguments the worker hands it (`execute.ts`),
// so a job written against the documented surface runs here exactly as it reads.

import { ctxOf, runWithContext, stringField } from '@ultimat3/core';
import type { JobRunArgs, RetryPolicy, StepApi, StepOutput } from '@ultimat3/jobs';
import {
  isFinalAttempt,
  isStepSuspension,
  JobTimeoutError,
  memoryStepStore,
  stepRunner,
} from '@ultimat3/jobs';
import { TestJobExpectedError } from './errors';
import { PRELOAD_CLOCK } from './fixture-jobs';
import { isStrictProof } from './test-proof';
import { warnTest } from './test-warning';

/** A `job()` handle, structurally: `retry` is absent only on a hand-written look-alike. */
export interface JobLike {
  readonly name?: string;
  readonly retry?: RetryPolicy;
  run(args: JobRunArgs<unknown>): Promise<unknown>;
}

export const isJob = (value: unknown): value is JobLike =>
  typeof value === 'object' && value !== null && typeof Reflect.get(value, 'run') === 'function';

/** `step.waitForEvent`'s documented default, when the call names no `timeout`. */
const WAIT_DEFAULT = '24h';

/** The one answer a recorder can give a wait: no event came, so the timeout branch runs. */
async function timedOut(
  jobName: string,
  name: string,
  event: string,
  options: { readonly timeout?: string | number; readonly required?: boolean },
): Promise<undefined> {
  if (options.required !== true) return undefined;
  // The worker's own refusal for a required wait that timed out, so the body ends as it would.
  // `@ultimat3/time` is dynamic-only from this package's barrel (CLAUDE.md).
  const timeout = options.timeout ?? WAIT_DEFAULT;
  const timeoutMs =
    typeof timeout === 'number' ? timeout : (await import('@ultimat3/time')).parseDuration(timeout);
  throw new JobTimeoutError({
    job: jobName,
    step: name,
    timeoutMs,
    fix: `step.waitForEvent('${name}', '${event}', { timeout: '1h' })   # recordSteps delivers no event: drop required: true, or drive the run with runJobs and publish "${event}"`,
  });
}

type Duration = Parameters<StepApi['sleep']>[0];

/**
 * The worker's own rule for step names, asked of a real runner over an empty store: a name taken
 * twice or one the framework writes is refused there with the worker's error, and the recorder took
 * both, so `toEmitSteps(['mail', 'mail'])` was green on a job that dead-letters on its first run.
 */
function stepNames(jobName: string) {
  const runner = stepRunner({ runId: `step-names:${jobName}`, jobName, store: memoryStepStore() });
  /** Strict, the worker's refusal is the test's; under `ULTIMATE_TEST_PROOF=warn` it is said (`test-proof.ts`). */
  const refused = (error: unknown): void => {
    const [cause, fix] = [stringField(error, 'cause'), stringField(error, 'fix')];
    if (isStrictProof() || cause === undefined || fix === undefined) throw error;
    warnTest({ cause: `toEmitSteps passed on a job a worker refuses to run: ${cause}`, fix });
  };
  return {
    take: async (name: string): Promise<void> => {
      await runner.step.run(name, () => null).catch(refused);
    },
    /** A sleep suspends a real run; here its name is all that is wanted. */
    sleep: async (...args: readonly [string | Duration, Duration?]): Promise<void> => {
      const [first, duration] = args;
      const slept =
        duration === undefined
          ? runner.step.sleep(first as Duration)
          : runner.step.sleep(String(first), duration);
      await slept.catch((error: unknown) => {
        if (!isStepSuspension(error)) refused(error);
      });
    },
  };
}

/**
 * Runs the job with a recording step API, so the assertion is on the sequence, not the effects.
 * Typed as `StepApi`, so a member the real API gains is a compile error here rather than a
 * TypeError in a caller's test. `sleep` is not a step in the sequence; `waitForEvent` is.
 */
export async function recordSteps(job: unknown, input: unknown = {}): Promise<readonly string[]> {
  if (!isJob(job)) throw new TestJobExpectedError();
  const jobName = job.name ?? 'recordSteps';
  const names: string[] = [];
  // Never aborted: the recorder imposes no ceiling, and the run is never cancelled.
  const signal = new AbortController().signal;
  const claims = stepNames(jobName);
  const step: StepApi = {
    run: async <T>(name: string, body: (signal: AbortSignal) => Promise<T> | T) => {
      await claims.take(name);
      names.push(name);
      // Passed through, not round-tripped through JSON: the matcher asserts names, not outputs.
      return (await body(signal)) as StepOutput<T>;
    },
    sleep: async (...args: readonly [string | Duration, Duration?]) => claims.sleep(...args),
    waitForEvent: async (name, event, options) => {
      await claims.take(name);
      names.push(name);
      return timedOut(jobName, name, event, options);
    },
  };
  // The worker's shape: a `role: 'worker'` ctx on the frozen clock the `runJobs` fixture uses,
  // installed as the AMBIENT context too — the ctx a body is handed and the one entity's tenant
  // guard reads are one object, as in `execute.ts`.
  const ctx = ctxOf({ role: 'worker', clock: PRELOAD_CLOCK });
  const runId = `record-steps:${jobName}`;
  await runWithContext(ctx, () =>
    job.run({
      input,
      step,
      ctx,
      attempt: 1,
      finalAttempt: job.retry === undefined ? true : isFinalAttempt(job.retry, 1),
      progress: () => undefined,
      jobId: runId,
      runId,
    }),
  );
  return names;
}

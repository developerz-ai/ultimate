// A `compensates: true` run that failed for good, settled: its compensators run, last-in first-out,
// and only then is the row dead-lettered with the failure it unwound from. A compensator that fails
// hands the row back while the unwind has attempts left (`isFinalUnwindAttempt`); past them, or on
// an unknown `once` step, the row is dead with `X_JOB_COMPENSATION_FAILED`. Split from `execute.ts`.

import type { Clock, Ctx } from '@ultimat3/core';
import {
  failureStack,
  isUltimateError,
  logger,
  renderThrowable,
  reportError,
  runToCompletion,
} from '@ultimat3/core';
import { endCancelled } from './cancel-end';
import { nowMs } from './clock';
import type { ClaimedJob, JobDriver, SettleBy } from './driver';
import { claimOf, LEASE_LAPSED_FINAL_ATTEMPT } from './driver';
import { COMPENSATE_PREFIX, JobCompensationFailedError, UNWINDING_STEP } from './errors-saga';
import { drainedBy } from './execute-ctx';
import { settledOrTold } from './execute-report';
import type { JobExecution, JobOutcome } from './execute-result';
import type { AnyJobHandle } from './job';
import { NEVER_UNDONE } from './requeue-steps';
import { backoffDelayMs, isFinalUnwindAttempt } from './retry';
import type { JobStopReason } from './retry-classification';
import { failureForRow, rateLimitDeferralMs } from './retry-classification';
import type { AnnounceOptions } from './settled';
import { announceSettled, settledCode } from './settled';
import type { StepRunner } from './steps';
import { owedUndos, type UnwindMark, unwindMark } from './steps-owed';

/** What the attempt that failed for good knows about its own failure. Absent: already unwinding. */
export interface UnwindFailure {
  readonly thrown: unknown;
  /** As the row records it (`recordedFailure`). */
  readonly recorded: string;
  readonly stop: JobStopReason | undefined;
}

export interface UnwindSettleOptions {
  readonly driver: JobDriver;
  readonly claimed: ClaimedJob;
  readonly handle: AnyJobHandle;
  readonly runner: StepRunner;
  readonly ctx: Ctx;
  readonly clock?: Clock;
  /** When the attempt began, on `clock`. */
  readonly startedAt: number;
  readonly by: () => SettleBy;
  readonly landed: (did: boolean, settling: string) => boolean;
  /** `executeJob`'s: the run's steps and replay trace onto the execution it answers. */
  readonly settle: (execution: JobExecution) => Promise<JobExecution>;
  /** The body's scope and parsed payload, for `onSettled`. */
  readonly run: AnnounceOptions['run'];
  /**
   * What ends the compensators early: the caller's signal, so a drain or a lost lease — and never
   * the job's own deadline, which has already passed when it is what ended the run.
   */
  readonly signal: AbortSignal;
  /** Cancel the body: whatever it left in flight is told to stop before anything is undone. */
  readonly stopBody: () => void;
  /** What ended the body on THIS attempt, for a step it never got back to. */
  readonly stopped: string | undefined;
}

type Ending = Pick<JobExecution, 'error' | 'code' | 'resumeAt' | 'stopReason' | 'cancelled'>;

/** The execution's `code`, when the thrown value carried one. */
const codeOf = (thrown: unknown): Pick<JobExecution, 'code'> => {
  const code = settledCode(thrown);
  return code === undefined ? {} : { code };
};

/** The execution this attempt answers, and `onSettled` after a settle that landed. */
function endings(options: UnwindSettleOptions) {
  const { handle, claimed } = options;
  return {
    finish: (outcome: JobOutcome, extra: Ending): Promise<JobExecution> =>
      options.settle({
        outcome,
        jobId: claimed.id,
        job: handle.name,
        attempt: claimed.attempt,
        durationMs: nowMs(options.clock) - options.startedAt,
        ...extra,
        steps: [],
        replayed: [],
      }),
    announce: (
      outcome: 'dead-lettered' | 'dropped',
      error: string,
      code: string | undefined,
    ): Promise<void> =>
      announceSettled({
        handle,
        claimed,
        ctx: options.ctx,
        ...(options.run === undefined ? {} : { run: options.run }),
        owed: { debt: options.driver.settleDebt, claim: claimed.claim },
        settlement: { outcome, error, code },
      }),
  };
}

/** A cancel turned this run round (`cancel-pg.ts`), as far as the attempt has read its steps. */
export const cancelledMark = (runner: StepRunner): UnwindMark | undefined => {
  const mark = unwindMark(runner.known()?.find((step) => step.name === UNWINDING_STEP));
  return mark?.cancelled === true ? mark : undefined;
};

/**
 * A cancelled run whose job no longer declares `compensates`: a release dropped it while the run was
 * owed an undo, and there is no compensator left to call. It ends as what it is, cancelled. Each step
 * still owed gets the record its undo would have had, saying why there was none — that is what lets
 * the store end the row — and the log names them, because somebody may have money to give back.
 */
export async function endUndeclared(
  options: UnwindSettleOptions,
  mark: UnwindMark,
): Promise<JobExecution> {
  const { driver, claimed, handle, runner, landed } = options;
  const owed = owedUndos(runner.known() ?? []);
  const at = nowMs(options.clock);
  for (const step of owed) {
    await driver.steps.put(
      {
        runId: claimed.runId,
        name: `${COMPENSATE_PREFIX}${step}`,
        status: 'completed',
        output: NEVER_UNDONE,
        startedAt: at,
        completedAt: at,
        attempts: 1,
      },
      { job: handle.name, jobId: claimed.id, ...claimOf(claimed) },
    );
  }
  landed(await endCancelled(driver, claimed), 'cancelled');
  logger.warn('jobs.unwind.undeclared', { job: handle.name, jobId: claimed.id, notUndone: owed });
  return endings(options).finish('interrupted', { error: mark.error, cancelled: true });
}

/** An unknown `once` step stops the unwind on any attempt: only a person can answer it. */
const isUnknownOutcome = (thrown: unknown): boolean =>
  isUltimateError(thrown) &&
  thrown.code === 'X_JOB_COMPENSATION_FAILED' &&
  thrown.meta?.['outcome'] === 'unknown';

export async function unwindAndSettle(
  options: UnwindSettleOptions,
  failure: UnwindFailure | undefined,
): Promise<JobExecution> {
  const { driver, claimed, handle, runner, by, landed } = options;
  const { finish, announce } = endings(options);
  const policy = handle.retry;
  const keep = policy.deadLetter ?? true;
  const settledAs = keep ? 'dead-lettered' : 'dropped';
  const { signal, stopped } = options;
  const report = (thrown: unknown): void =>
    reportError(thrown, {
      source: 'job',
      severity: 'error',
      scope: { operation: handle.name, extra: { jobId: claimed.id, runId: claimed.runId } },
    });
  /**
   * By the attempt that holds what was thrown: a later one has the text of it and no more. So before the
   * undo and not behind it: a worker killed in a refund left a failure nobody was told of. Nor sooner than
   * `unwinding` is on record: until then the run may yet go forward. Where the store does not say whether it
   * is, it is told all the same, and a run that does go forward and fails again is told of twice.
   */
  const begins = (): void => {
    if (failure !== undefined) report(failure.thrown);
  };
  let original: string;
  try {
    options.stopBody();
    // In the body's own scope — a refund writes as the job's tenant, as its charge did — on a signal
    // of its own: the ambient one is the run's, and a run past its deadline has it aborted.
    original = await (options.run?.scope ?? ((fn) => fn()))(() =>
      runToCompletion(
        () =>
          // A crash on the final attempt left no failure to read: the claim re-offered the row.
          runner.unwind(failure?.recorded ?? LEASE_LAPSED_FINAL_ATTEMPT, {
            ...{ signal, begins },
            ...(stopped === undefined ? {} : { stopped }),
          }),
        { signal },
      ),
    );
  } catch (thrown) {
    const message = renderThrowable(thrown);
    if (drainedBy(signal)) {
      landed(
        await driver.nack(claimed.id, { ...by(), delayMs: 0, countsAsAttempt: false }),
        'interrupted',
      );
      return finish('interrupted', { error: message });
    }
    // "Not yet", as it is on the way forward: counted, a refund a full budget turned away three
    // times was dead-lettered, and nobody was refunded.
    const raised = thrown instanceof JobCompensationFailedError ? thrown.raised : undefined;
    const deferMs = rateLimitDeferralMs(policy, claimed.attempt, raised);
    if (deferMs !== undefined) {
      landed(
        await driver.nack(claimed.id, { ...by(), delayMs: deferMs, countsAsAttempt: false }),
        'retried',
      );
      return finish('retried', {
        error: message,
        ...codeOf(raised),
        resumeAt: nowMs(options.clock) + deferMs,
      });
    }
    if (!isUnknownOutcome(thrown) && !isFinalUnwindAttempt(policy, claimed.attempt)) {
      const delayMs = backoffDelayMs(policy, claimed.attempt);
      // The failure the run unwinds from stays `last_error`: no error here keeps the row's own.
      landed(
        await driver.nack(claimed.id, {
          ...by(),
          delayMs,
          ...(failure === undefined ? {} : { error: failure.recorded }),
          countsAsAttempt: true,
        }),
        'retried',
      );
      logger.warn('jobs.unwind.retried', {
        job: handle.name,
        jobId: claimed.id,
        attempt: claimed.attempt,
        error: message,
      });
      return finish('retried', {
        error: message,
        resumeAt: nowMs(options.clock) + delayMs,
      });
    }
    const recorded = failureForRow(thrown);
    const stack = failureStack(thrown);
    const nacked = driver.nack(claimed.id, {
      ...by(),
      delayMs: 0,
      error: recorded,
      ...(stack === undefined ? {} : { stack }),
      countsAsAttempt: true,
      deadLetter: keep,
      fail: !keep,
    });
    const settled = landed(await settledOrTold(nacked, () => report(thrown)), settledAs);
    logger.warn('jobs.unwind.failed', { job: handle.name, jobId: claimed.id, error: message });
    // Not where another worker has the run and is about to find the same: it tells. Past the last
    // attempt none does, for the claim that finds this lease lapsed buries the row.
    if (settled || isFinalUnwindAttempt(policy, claimed.attempt)) report(thrown);
    if (settled) await announce(settledAs, recorded, settledCode(thrown));
    return finish(settledAs, { error: message, ...codeOf(thrown), stopReason: 'terminal' });
  }

  if (cancelledMark(runner) !== undefined) {
    landed(await endCancelled(driver, claimed), 'cancelled');
    // info: a rare outcome — the run was cancelled, and this is every step it had completed undone.
    logger.info('jobs.unwind.cancelled', {
      job: handle.name,
      jobId: claimed.id,
      attempt: claimed.attempt,
    });
    return finish('interrupted', { error: original, cancelled: true });
  }

  const stack = failure === undefined ? undefined : failureStack(failure.thrown);
  const settled = landed(
    await driver.nack(claimed.id, {
      ...by(),
      delayMs: 0,
      error: original,
      ...(stack === undefined ? {} : { stack }),
      countsAsAttempt: true,
      deadLetter: keep,
      fail: !keep,
    }),
    settledAs,
  );
  logger.warn('jobs.unwind.completed', {
    job: handle.name,
    jobId: claimed.id,
    attempt: claimed.attempt,
    error: original,
  });
  if (settled) await announce(settledAs, original, settledCode(failure?.thrown));
  return finish(settledAs, {
    error: original,
    ...codeOf(failure?.thrown),
    stopReason: failure?.stop ?? 'attempts-exhausted',
  });
}

// One step body, run under its ceiling and recorded, and the fence on every write a runner makes.
// Two writers share it, one after the other: the BODY, which stops being believed at the run's
// deadline, and the UNWIND that follows it, which must still write then — the run is over, and its
// refunds are not. Split from `steps.ts` at the file-size ceiling.

import {
  ambientClock,
  isUltimateError,
  logger,
  renderFixShellArg,
  renderThrowable,
} from '@ultimat3/core';
import { expectedQueryLoop } from '@ultimat3/db';
import { DriverUnavailableError, JobAbortedError, JobTimeoutError } from './errors';
import { drainedBy } from './execute-ctx';
import { createRunSignal } from './run-signal';
import { inStep } from './step-scope';
import type { StepOrder } from './steps-order';
import type { StepOutput, StepOutputCeiling } from './steps-output';
import { jsonForm } from './steps-output';
import type { StepFence, StepRecord, StepStore } from './steps-store';
import { isStepSuspension } from './steps-suspension';
import { withStepTimeout } from './steps-timeout';

export type StepWriter = 'body' | 'unwind';

export interface StepWritesOptions {
  readonly runId: string;
  readonly jobName: string;
  readonly store: StepStore;
  readonly fence: StepFence | undefined;
  /** The body's cancellation (`StepRunnerOptions.signal`). */
  readonly runSignal: AbortSignal;
  /** The attempt's own end (`StepRunnerOptions.ended`). */
  readonly ended: AbortSignal | undefined;
  readonly stepTimeoutMs: number | undefined;
  /** A compensator's ceiling: `stepTimeoutMs`, else the job's own deadline, counted afresh. */
  readonly undoTimeoutMs: number | undefined;
  readonly outputCeiling: StepOutputCeiling;
  readonly now: () => number;
  /** Keep the hydrated view in step with a write that landed. */
  readonly remember: (record: StepRecord) => void;
  /** Where a completed step takes its place among the run's others. */
  readonly order: StepOrder;
}

interface ExecuteHow<T> {
  readonly by?: StepWriter;
  /** The mark of a step declared with `compensate` (`steps-owed.ts`). */
  readonly owes?: string | undefined;
  /** The body succeeded. Told before its record is written: an undo is owed from here. */
  readonly ran?: ((output: StepOutput<T>) => void) | undefined;
  /** What its failure keeps on the record for the next attempt (`steps-draft.ts`). */
  readonly keeps?: (() => unknown) | undefined;
  /** Whether an effect of its own may have put the record since: a failure then leaves it as it is. */
  readonly unanswered?: (() => boolean) | undefined;
  /** Its output is stored however large: its own caller bounds it. */
  readonly uncapped?: boolean | undefined;
}

export interface StepWrites {
  /** Why the body may not start `step`, or `undefined` while it may. */
  refusal(step: string): JobAbortedError | undefined;
  /** Whether a step of the body's that ended now could still be recorded. */
  recordable(): boolean;
  /** `unsure`: called where a try got no answer, so the record may stand whatever this comes to. */
  put(record: StepRecord, by?: StepWriter, unsure?: () => void): Promise<void>;
  /**
   * Take a `started` back: the step was never called. Written though the attempt is over, which is
   * when it is needed: the store's fence decides alone, and refuses it once the row is another's.
   */
  takeBack(record: StepRecord): Promise<void>;
  execute<T>(
    name: string,
    existing: StepRecord | undefined,
    fn: (signal: AbortSignal) => Promise<T> | T,
    how?: ExecuteHow<T>,
  ): Promise<StepOutput<T>>;
  /**
   * The run is unwinding, under `signal`. Until `seal`, a step the body left in flight may still
   * record what it did — the row is this attempt's until it is settled — so that it is undone too.
   */
  unwindUnder(signal: AbortSignal): void;
  /** The row is about to go back: no step of the body's starts past here. */
  stop(): void;
  /** The undos begin, or the row goes back: nothing of the body's is recorded past here. */
  seal(): void;
}

/** How often the record of a step that ran is written before its attempt gives up on the store. */
const RECORD_TRIES = 3;
const RECORD_PAUSE_MS = 100;

/** The fence's answer: the row is not this claim's any more, and never will be again. */
const leaseLost = (error: unknown): boolean =>
  isUltimateError(error) && error.code === 'X_JOB_LEASE_LOST';

/** The write was refused, so it did not land: the fence's answer, or this attempt's own. */
const refusedWrite = (error: unknown): boolean =>
  leaseLost(error) || (isUltimateError(error) && error.code === 'X_ABORTED');

export function stepWrites(options: StepWritesOptions): StepWrites {
  const { runId, jobName, store, fence, runSignal, stepTimeoutMs, now, order } = options;
  let unwindSignal: AbortSignal | undefined;
  let stopped = false;
  let sealed = false;
  /** The store said so, up to a heartbeat before the signal does: a body may catch that answer. */
  let lost = false;

  const signalOf = (by: StepWriter): AbortSignal =>
    by === 'unwind' ? (unwindSignal ?? runSignal) : runSignal;

  /**
   * A cancelled run whose step result is still this attempt's to record: the worker's drain cut
   * it short (`X_DRAINING`, `worker-drain-cutoff.ts`), the write is fenced on the claim, and the
   * attempt has not ended. The side effect behind the record HAPPENED — refused, the next worker
   * runs it again. The fence is what makes this safe and not the in-process signal: a row the
   * drain has already handed back answers the write `X_JOB_LEASE_LOST` in the store.
   */
  const open = (by: StepWriter): boolean => {
    // `ended` also covers an attempt that COMPLETED, whose `ctx.signal` stays un-aborted on
    // purpose (`execute.ts`).
    if (options.ended?.aborted === true || lost || (by === 'body' && sealed)) return false;
    const signal = unwindSignal ?? runSignal;
    return !signal.aborted || (fence !== undefined && drainedBy(signal));
  };

  const refusal = (step: string, by: StepWriter, may: boolean): JobAbortedError | undefined =>
    may
      ? undefined
      : new JobAbortedError({
          job: jobName,
          step,
          ...(signalOf(by).aborted || lost ? {} : { ended: true }),
        });

  /**
   * The statement itself, declared deliberate to the N+1 detector. One write per step IS the
   * design `steps.ts`' header states — each step completes at its own instant and its output has
   * to be durable before the next one starts, so five steps are five `SQL_STEP_PUT`s that no
   * batch could replace. Without the declaration `x dev` warned `X_N_PLUS_ONE_WRITE` on every
   * job of five or more steps, a verdict against the framework's own persistence that an app
   * could neither fix nor silence. The scope ends with the write: the hydrating `list` and the
   * job's own statements are judged as before.
   */
  const persist = (record: StepRecord): Promise<void> =>
    expectedQueryLoop(
      'a durable step is written the instant it completes, one statement per step by design',
      () => store.put(record, fence),
    ).catch((error: unknown) => {
      // Past `stop` a `started` may be refused for coming late, which says nothing of the claim.
      lost ||= leaseLost(error) && !(stopped && record.status === 'started');
      throw error;
    });

  /**
   * EVERY write a runner makes, and the one place the cancellation is enforced. A step result
   * from a cancelled attempt is a write onto the attempt that replaced it: the deadline nacked
   * this job, another worker claimed the same `runId`, and a late `put` would hand it a step it
   * never ran — or overwrite one it did. The write is refused, and refusing it unwinds the body.
   */
  const assertOpen = ({ name, status }: StepRecord, by: StepWriter): void => {
    // One that begins now would be called by nobody (`stop`).
    const refused = refusal(name, by, open(by) && !(stopped && status === 'started'));
    if (refused !== undefined) throw refused;
  };
  const landed = (record: StepRecord): void => {
    options.remember(record);
    if (record.status === 'completed') order.ended(record.startedAt);
    order.landed(record.name);
  };

  /** A step of the body's, as it is recorded: `completedAt` is its place among the run's others. */
  const placed = (record: StepRecord, by: StepWriter): StepRecord =>
    record.status !== 'completed' || by === 'unwind'
      ? record
      : { ...record, completedAt: order.stamp(record.name, record.completedAt ?? now()) };

  const unanswered = (step: string): DriverUnavailableError =>
    new DriverUnavailableError({
      driver: 'step store',
      cause: `the record of step "${step}" got no answer for one lease of job "${jobName}": it may be stored or not, so no step that completed after it is answered in this attempt`,
      fix: `x jobs show ${renderFixShellArg(fence?.jobId ?? '', '<job id>')} --json   # says whether step "${step}" is on the record; x doctor --json asks the store itself`,
    });

  const put: StepWrites['put'] = async (step, by = 'body', unsure) => {
    if (step.status === 'completed' || step.status === 'started') return record(step, by, unsure);
    assertOpen(step, by);
    await persist(step);
    landed(step);
  };

  /**
   * The record of a completed step, or that a `once` one begins. It stands once the store takes it UNDER
   * THE CLAIM, and nothing else says so. A write that got no answer may have landed — a reset connection,
   * a pool that gave up waiting — so the same record is written again: under one claim twice is once, and
   * the fence refuses it where the run is somebody else's by now. A read has no fence: the next worker's
   * `started` read as this one's, and both called the function.
   *
   * After the last try a read may say that it is MISSING, and the steps behind it go on without it. With
   * a write still on the wire, or no such answer, it may be there on the next replay (`order.unsure`).
   *
   * A refused connection answers in a millisecond, so tries with no pause between them are all spent
   * before a restarting store is back. The pause is the `clock` port's wait and never a timer of its
   * own: a simulation installs that clock and moves it, and parked on a timer nothing could move it.
   * Not cut short by the run's signal: a drained run still records what it did.
   */
  const record = async (ran: StepRecord, by: StepWriter, unsure?: () => void): Promise<void> => {
    // Once, and before the first try: the next one is the same record.
    const done = placed(ran, by);
    const { name } = done;
    let onTheWire = false;
    for (let tries = 1; ; tries += 1) {
      let failure: unknown;
      try {
        assertOpen(done, by);
        const stored = persist(done).then(() => true);
        if (await order.inTime(name, stored)) return landed(done);
        onTheWire = true;
        failure = unanswered(name);
      } catch (error) {
        if (refusedWrite(error)) {
          order.gone(name);
          throw error;
        }
        failure = error;
      }
      unsure?.();
      await ambientClock().sleep(RECORD_PAUSE_MS * tries);
      if (tries < RECORD_TRIES) continue;
      const isMissing = async (): Promise<boolean> =>
        (await store.get(runId, name))?.status !== done.status;
      if (!onTheWire && (await order.inTime(name, isMissing()).catch(() => false)))
        order.gone(name);
      else order.unsure(name, failure);
      throw failure;
    }
  };

  const execute = async <T>(
    name: string,
    existing: StepRecord | undefined,
    fn: (signal: AbortSignal) => Promise<T> | T,
    how: ExecuteHow<T> = {},
  ): Promise<StepOutput<T>> => {
    const by = how.by ?? 'body';
    const mark = how.owes === undefined ? {} : { event: how.owes };
    const ceilingMs = by === 'unwind' ? options.undoTimeoutMs : stepTimeoutMs;
    const outer = signalOf(by);
    const startedAt = existing?.startedAt ?? order.starts(now());
    const attempts = (existing?.attempts ?? 0) + 1;
    // The step's own ceiling, folded into the run's cancellation so the body reads ONE signal and
    // sees whichever deadline lands first. Composed only when there is a second one to compose.
    const deadline = new AbortController();
    // `createRunSignal` and never `AbortSignal.any`, which is the rule this package's `CLAUDE.md`
    // states as absolute: a composite cannot be undone, so ONE dependent signal per STEP stayed on
    // the run's signal for the whole attempt. A `backfill()` at `batch: 1000` over 5M rows is
    // 5,000 of them held at once, and an app whose `WorkerOptions.context()` carries a
    // process-lifetime signal keeps them past the run. Composed only when there is a second signal
    // to compose, and DISPOSED in the `finally` below, which is the whole reason `run-signal.ts`
    // exists — `worker-run.ts` disposes the run's own the same way.
    const composed = ceilingMs === undefined ? null : createRunSignal([outer, deadline.signal]);
    const signal = composed?.signal ?? outer;
    let stored: StepOutput<T>;
    try {
      const output = await withStepTimeout(
        inStep(name, deadline.signal, () => fn(signal)),
        ceilingMs,
        deadline,
        () =>
          new JobTimeoutError({
            job: jobName,
            step: name,
            timeoutMs: ceilingMs ?? 0,
            fix: `job({ name: '${jobName}', stepTimeout: '5m' })   # raises the ceiling; or split step.run('${name}', …) into smaller steps`,
          }),
      );
      // What goes in the store is what comes back, so both attempts see one value.
      const ceiling = how.uncapped === true ? undefined : options.outputCeiling;
      stored = jsonForm(output as T, { job: jobName, step: name }, ceiling);
    } catch (error) {
      if (isStepSuspension(error)) throw error;
      order.ended(startedAt);
      // The failure is this run's own history, so it is recorded on the way out — unless the
      // attempt was cancelled, in which case the history is no longer ours to write.
      if (!outer.aborted && open(by) && how.unanswered?.() !== true) {
        // Deliberately NOT through `put`: the caller has to see the original error, never one
        // raised by the bookkeeping. The hydrated view is updated by hand for the same reason.
        const output = how.keeps?.();
        const failure: StepRecord = {
          runId,
          name,
          status: 'failed',
          startedAt,
          attempts,
          error: renderThrowable(error),
          ...(output === undefined ? {} : { output }),
          ...mark,
        };
        try {
          await persist(failure);
          options.remember(failure);
        } catch (unwritten) {
          logger.warn('jobs.step.failure-unrecorded', {
            job: jobName,
            step: name,
            error: renderThrowable(unwritten),
          });
        }
      }
      throw error;
    } finally {
      // Nothing of the run's is held past the step. Idempotent, and it never aborts: a step that
      // settled leaves its signal in whatever state it ended in.
      composed?.dispose();
    }
    // Past here the side effect HAPPENED, and no failure to record it is the step's: `failed` is
    // never written over it.
    how.ran?.(stored);
    // Persist BEFORE returning: a crash one line later must not re-run this step.
    const done = { runId, name, status: 'completed', output: stored, startedAt, attempts } as const;
    await record({ ...done, completedAt: Math.max(now(), startedAt), ...mark }, by);
    return stored;
  };

  return {
    refusal: (step) => refusal(step, 'body', open('body') && !stopped),
    recordable: () => open('body'),
    put,
    takeBack: async (record) => {
      // One attempt more, as at any end of it: a `started` still on the wire comes late (`comesLate`).
      const cleared: StepRecord = { ...record, status: 'cleared', attempts: record.attempts + 1 };
      if (fence === undefined) return put(cleared);
      await persist(cleared);
      options.remember(cleared);
    },
    execute,
    unwindUnder: (signal) => {
      unwindSignal = signal;
    },
    stop: () => {
      stopped = true;
    },
    seal: () => {
      sealed = true;
    },
  };
}

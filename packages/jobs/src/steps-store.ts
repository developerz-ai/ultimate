// What a run's steps are stored as: the records, their status vocabulary, the fence a write is made
// under, and the store seam every driver implements. Split from `steps.ts` at the file-size ceiling:
// that file is the runner, this is what it writes through.

/**
 * The runtime list is the declaration and `StepStatus` is derived from it, the shape
 * `BACKFILL_STATUSES` and `PRIMITIVE_KINDS` already have. A bare union cannot narrow a `text`
 * column, so `driver-pg-rows.ts` cast one instead — and a cast that lands an unknown status on a
 * record makes `stepRun`'s `existing?.status === 'completed'` false, which RE-EXECUTES a step
 * this file promises runs once.
 */
export const STEP_STATUSES = [
  'completed',
  'sleeping',
  'waiting',
  'failed',
  // A `once` step's record BEFORE its `fn` runs. Read back with no `completed`, it is an unknown
  // outcome (`X_STEP_OUTCOME_UNKNOWN`); `cleared` is an operator's "it did not run": run it again.
  'started',
  'cleared',
] as const;

export type StepStatus = (typeof STEP_STATUSES)[number];

/** Narrows a status read back out of a store. Never a cast — the list decides. */
export const isStepStatus = (value: string): value is StepStatus =>
  (STEP_STATUSES as readonly string[]).includes(value);

export interface StepRecord {
  readonly runId: string;
  readonly name: string;
  readonly status: StepStatus;
  /**
   * The memoized return value. Present when `status === 'completed'` — on a `waiting` record holding
   * its search floor (`waitFloor`), and on a `started` or `failed` one its draft (`steps-draft.ts`).
   */
  readonly output?: unknown;
  readonly startedAt: number;
  readonly completedAt?: number;
  /** Epoch ms at which a sleeping/waiting step becomes runnable. */
  readonly wakeAt?: number;
  /**
   * The event a `waiting` step waits for — and on a `step.run` declared with `compensate`, the mark
   * that says so (`steps-owed.ts`): its undo is owed, whichever attempt completed it.
   */
  readonly event?: string;
  readonly correlationKey?: string;
  /** How often it was tried: one that began and was taken back before its function was called counts. */
  readonly attempts: number;
  readonly error?: string;
}

/** The claim a step write is made under: `claimOf(claimed)`, plus the row it names. */
export interface StepFence {
  readonly job: string;
  readonly jobId: string;
  readonly workerId: string;
  readonly claim: number;
}

/**
 * Whether `record` was sent before what is stored: a `started` of an attempt at this step that is over
 * by now. Taken back or ended, a step has one attempt more than when it began.
 */
export const comesLate = (record: StepRecord, stored: StepRecord | undefined): boolean =>
  record.status === 'started' && stored !== undefined && record.attempts < stored.attempts;

export interface StepStore {
  get(runId: string, name: string): Promise<StepRecord | undefined>;
  /**
   * With `by`, the write lands only while that claim still holds the row (`running`, same worker,
   * same claim ordinal — `SQL_ACK`'s fence) and is `X_JOB_LEASE_LOST` otherwise: the in-process
   * signal cannot stop a body in ANOTHER process whose lease lapsed. Without it the write is
   * unfenced — a transfer (`x jobs drain`) or a runner driven by hand, with no row to hold.
   *
   * Under one claim a step only moves forward (`comesLate`): refused the same way, in the statement that
   * writes it. A `started` nobody waited for any more came back over the `cleared` that took it back, and
   * the next attempt asked a person about a step that never ran.
   */
  put(record: StepRecord, by?: StepFence): Promise<void>;
  list(runId: string): Promise<readonly StepRecord[]>;
  del(runId: string, name: string): Promise<void>;
  clear(runId: string): Promise<void>;
}

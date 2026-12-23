// What a run still owes: the completed steps whose compensator has not run, read off its step
// records alone. No closure is stored, so a step that declares one says so ON ITS OWN RECORD, in the
// write that completes it: an unwind that only counted what this attempt's replay had registered
// reported itself finished with a charge standing, whenever the body died before it was back there.

import { COMPENSATE_PREFIX, UNWINDING_STEP } from './errors-saga';
import type { StepRecord } from './steps-store';

/**
 * `StepRecord.event` of a step declared with `compensate`: owed once it has `completed`. A wait keeps
 * the app's own event name in the same field, so the mark is no name an event may have
 * (`isUndoMark`, refused by `step.waitForEvent`).
 */
export const OWES_UNDO = `${COMPENSATE_PREFIX}owed`;
/** The same for a `once` step: owed from `started` on, because whether it ran is then unknown. */
export const OWES_UNDO_ONCE = `${COMPENSATE_PREFIX}owed-once`;

export const isUndoMark = (event: string): boolean =>
  event === OWES_UNDO || event === OWES_UNDO_ONCE;

type Marked = Pick<StepRecord, 'name' | 'status' | 'event'>;

const owes = (step: Marked): boolean =>
  (step.event === OWES_UNDO && step.status === 'completed') ||
  (step.event === OWES_UNDO_ONCE && step.status !== 'cleared');

/** The names still to be undone, as the records were given. `cancel-pg.ts` and `job-status-redis.ts` say it again, in the store. */
export function owedUndos(steps: readonly Marked[]): readonly string[] {
  const undone = new Set(
    steps.filter((step) => step.status === 'completed').map((step) => step.name),
  );
  return steps
    .filter((step) => owes(step) && !undone.has(`${COMPENSATE_PREFIX}${step.name}`))
    .map((step) => step.name);
}

/** What `unwinding` holds: the failure the run unwinds from, and whether it was a cancel. */
export interface UnwindMark {
  readonly error: string;
  /** The row ends `cancelled` and not dead: nothing failed, somebody stopped it. */
  readonly cancelled?: true;
  /**
   * A cancel met a run already undoing itself. It ends as it was going to; the mark is the queue's
   * alone, which reads either as "no longer stands for its key" (`stopping`, `driver-pg-next-run-sql`).
   */
  readonly stopped?: true;
}

/** The error a cancelled run is unwound from, when the caller gave no reason. */
export const CANCELLED_UNWIND = 'cancelled';

/** `unwinding`'s record, read defensively: it is `jsonb` out of a store. */
export function unwindMark(record: StepRecord | undefined): UnwindMark | undefined {
  const output = record?.output;
  if (typeof output !== 'object' || output === null) return undefined;
  const { error, cancelled } = output as Record<string, unknown>;
  if (typeof error !== 'string') return undefined;
  return { error, ...(cancelled === true ? { cancelled } : {}) };
}

/** The record that turns a run round: every later attempt of it unwinds. */
export const unwindingRecord = (runId: string, at: number, mark: UnwindMark): StepRecord => ({
  runId,
  name: UNWINDING_STEP,
  status: 'completed',
  output: mark,
  startedAt: at,
  completedAt: at,
  attempts: 1,
});

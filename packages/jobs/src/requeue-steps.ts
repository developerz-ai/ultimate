// What a requeue drops of a run's step records, said twice: in memory here, and as the SQL both
// requeue statements splice. A retry replays what is recorded, so a record may stay only while what it
// says still holds. A step an unwind took back does not: kept, a run retried past it shipped an order
// whose charge had been refunded.

import { NEXT_RUN_STEP } from './driver-enqueue';
import { COMPENSATE_PREFIX, UNWINDING_STEP } from './errors-saga';
import { unwindMark } from './steps-owed';
import type { StepRecord } from './steps-store';

/** The record in place of an undo no release had the code for any more: that step still stands. */
export const NEVER_UNDONE = {
  undone: false,
  reason: 'the job no longer declares compensates',
} as const;

const isNeverUndone = (output: unknown): boolean => {
  if (typeof output !== 'object' || output === null) return false;
  const { undone, reason } = output as Record<string, unknown>;
  return undone === NEVER_UNDONE.undone && reason === NEVER_UNDONE.reason;
};

export interface RequeuePlan {
  /** `x jobs retry --from-step`: that step goes, and every step that started after it. */
  readonly fromStep?: string | undefined;
  /** The row had ended `cancelled`: whatever it owed is undone, so a retry is a run forward. */
  readonly cancelled: boolean;
}

/**
 * The records that go. A step sharing the named one's millisecond is not provably later, and stays:
 * running the charge before the receipt again is the worse mistake.
 *
 * The run goes FORWARD again when its `unwinding` goes, by `fromStep` or because the cancel that wrote
 * it is over. Then every step that was undone goes with it, and all that started after the first of
 * them, whatever step was named. A run that failed and is retried plainly keeps `unwinding`: it goes on
 * undoing.
 */
export function droppedOnRequeue(
  steps: readonly StepRecord[],
  { fromStep, cancelled }: RequeuePlan,
): readonly string[] {
  const from = fromStep === undefined ? undefined : steps.find((step) => step.name === fromStep);
  const dropped = new Set(
    from === undefined
      ? []
      : steps
          .filter((step) => step === from || step.startedAt > from.startedAt)
          .map((step) => step.name),
  );
  const mark = steps.find((step) => step.name === UNWINDING_STEP);
  const forward =
    mark !== undefined &&
    (dropped.has(mark.name) || (cancelled && unwindMark(mark)?.cancelled === true));
  if (!forward) return [...dropped];
  const taken = new Set(
    steps
      .filter((step) => step.status === 'completed' && !isNeverUndone(step.output))
      .map((step) => step.name),
  );
  const undone = steps.filter((step) => taken.has(`${COMPENSATE_PREFIX}${step.name}`));
  const first = Math.min(...undone.map((step) => step.startedAt));
  for (const step of steps) {
    const undo = step.name === UNWINDING_STEP || step.name.startsWith(COMPENSATE_PREFIX);
    if (undo || undone.includes(step) || step.startedAt > first) dropped.add(step.name);
  }
  return [...dropped];
}

const undone = (step: string): string => `exists (
       select 1 from x_job_steps c
        where c.run_id = ${step}.run_id and c.name = '${COMPENSATE_PREFIX}' || ${step}.name
          and c.status = 'completed'
          and not coalesce(c.output @> '${JSON.stringify(NEVER_UNDONE)}'::jsonb, false))`;

/**
 * `droppedOnRequeue` as a `delete` over `moved`, a CTE of the requeued rows naming `run_id`.
 * `fromStep` and `cancelled` are SQL: a placeholder, or `null` and a test of the statement's own.
 * Never the edit that waits on the run (`NEXT_RUN_STEP`): it is no step of it.
 */
export const dropOnRequeue = (
  moved: string,
  { fromStep, cancelled }: { readonly fromStep: string; readonly cancelled: string },
): string => {
  const from = (step: string): string =>
    `(${step}.name = ${fromStep}::text or ${step}.started_at > (
           select t.started_at from x_job_steps t
            where t.run_id = ${step}.run_id and t.name = ${fromStep}::text))`;
  return `delete from x_job_steps s
   using ${moved} r
   where s.run_id = r.run_id and s.name <> '${NEXT_RUN_STEP}'
     and (coalesce(${from('s')}, false) or (
       exists (
         select 1 from x_job_steps m
          where m.run_id = s.run_id and m.name = '${UNWINDING_STEP}'
            and (coalesce(${from('m')}, false)
              or (${cancelled} and m.output->>'cancelled' = 'true')))
       and (s.name = '${UNWINDING_STEP}' or s.name like '${COMPENSATE_PREFIX}%' or ${undone('s')}
         or s.started_at > (
           select min(f.started_at) from x_job_steps f
            where f.run_id = s.run_id and ${undone('f')}))))`;
};

// What a requeue drops of a run's step records, said twice: in memory here, and as the SQL both
// requeue statements splice. A retry replays what is recorded, so a record may stay only while what it
// says still holds. A step an unwind took back does not: kept, a run retried past it shipped an order
// whose charge had been refunded.

import type { JobRecord } from './driver';
import { REQUEUEABLE_STATES } from './driver';
import { NEXT_RUN_STEP } from './driver-enqueue';
import { JobNotRequeueableError } from './errors-requeue';
import { COMPENSATE_PREFIX, UNWINDING_STEP } from './errors-saga';
import { unwindMark } from './steps-owed';
import type { StepRecord } from './steps-store';

/**
 * What a retry is refused for on either driver, before anything moves. One from an undo is: with its
 * record gone and `unwinding` kept, the run took back a second time what it had taken back.
 */
export function assertRequeueable({ id: jobId, state }: JobRecord, fromStep?: string): void {
  if (!REQUEUEABLE_STATES.has(state)) throw new JobNotRequeueableError({ jobId, state });
  if (fromStep?.startsWith(COMPENSATE_PREFIX) === true) {
    throw new JobNotRequeueableError({ jobId, state, fromStep });
  }
}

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

const ofTheUndo = ({ name }: StepRecord): boolean =>
  name === UNWINDING_STEP || name.startsWith(COMPENSATE_PREFIX);

/** A step of the body, then what undid one, then the mark that says the run was being undone. */
const turnOf = (step: StepRecord): number =>
  step.name === UNWINDING_STEP ? 2 : Number(ofTheUndo(step));

/** Of two that started in one millisecond, the one later in the list first: the sort keeps that. */
const inOrder = (steps: readonly StepRecord[], dropped: ReadonlySet<string>): readonly string[] =>
  steps
    .filter((step) => dropped.has(step.name))
    .reverse()
    .sort((a, b) => turnOf(a) - turnOf(b) || b.startedAt - a.startedAt)
    .map((step) => step.name);

export interface RequeuePlan {
  /** `x jobs retry --from-step`: that step goes, and every step that started after it. */
  readonly fromStep?: string | undefined;
  /** The row had ended `cancelled`: whatever it owed is undone, so a retry is a run forward. */
  readonly cancelled: boolean;
}

/**
 * The records that go. A step begins a millisecond past every one that was over (`StepOrder.starts`), so
 * whatever came after the named one goes. One that shares its millisecond ran beside it, waits for an event
 * (the bus stamps those), or is a release's before 33.6: not provably later, it stays. Running the charge
 * before the receipt again is the worse mistake.
 *
 * The run goes FORWARD again when a step of it is named, or the cancel that wrote `unwinding` is over. No
 * step of the body starts once that is written, so the named one came first whatever two clocks say: told
 * by the time, a tie kept the mark and dropped the receipt of a refund, which was made twice. Every step
 * that was undone goes with it, and all that started after the first of them, whatever step was named. A
 * run that failed and is retried plainly keeps `unwinding`: it goes on undoing.
 *
 * In the order they may go one by one (`MemoryJobDriverOptions.steps`): the newest step first, so that
 * what is left is the run as it stood earlier, what says a step was undone only after that step, and
 * `unwinding` last: an undo left without it was taken for the next charge's, which nobody refunded.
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
    (from !== undefined || (cancelled && unwindMark(mark)?.cancelled === true));
  if (!forward) return inOrder(steps, dropped);
  const taken = new Set(
    steps
      .filter((step) => step.status === 'completed' && !isNeverUndone(step.output))
      .map((step) => step.name),
  );
  const undone = new Set(steps.filter((step) => taken.has(`${COMPENSATE_PREFIX}${step.name}`)));
  let first = Number.POSITIVE_INFINITY;
  for (const step of undone) first = Math.min(first, step.startedAt);
  for (const step of steps) {
    if (ofTheUndo(step) || undone.has(step) || step.startedAt > first) dropped.add(step.name);
  }
  return inOrder(steps, dropped);
}

const undone = (step: string): string => `exists (
       select 1 from x_job_steps c
        where c.run_id = ${step}.run_id and c.name = '${COMPENSATE_PREFIX}' || ${step}.name
          and c.status = 'completed'
          and not coalesce(c.output @> '${JSON.stringify(NEVER_UNDONE)}'::jsonb, false))`;

/**
 * `droppedOnRequeue` as a `delete` over `moved`, a CTE of the requeued rows naming `run_id`.
 * `fromStep` and `cancelled` are SQL: a placeholder, or `null` and a test of the statement's own or of
 * the moved row, `r`. Never the edit that waits on the run (`NEXT_RUN_STEP`): it is no step of it.
 *
 * What a run is asked, it is asked once: `offset 0` keeps the planner from asking it again for every
 * step, which over a run of 8,000 steps was 90 seconds.
 */
export const dropOnRequeue = (
  moved: string,
  { fromStep, cancelled }: { readonly fromStep: string; readonly cancelled: string },
): string => `delete from x_job_steps s
   using (
     select p.*, p.turned and (p.over or p.from_at is not null) as forward
       from (
         select r.run_id, t.started_at as from_at, m.run_id is not null as turned,
                coalesce(${cancelled} and m.output->>'cancelled' = 'true', false) as over,
                (select min(f.started_at) from x_job_steps f
                  where f.run_id = r.run_id and ${undone('f')}) as undone_at
           from ${moved} r
           left join x_job_steps t on t.run_id = r.run_id and t.name = ${fromStep}::text
           left join x_job_steps m on m.run_id = r.run_id and m.name = '${UNWINDING_STEP}'
         offset 0
       ) p
     offset 0
   ) r
   where s.run_id = r.run_id and s.name <> '${NEXT_RUN_STEP}'
     and (coalesce(s.name = ${fromStep}::text or s.started_at > r.from_at, false) or (
       r.forward
       and (s.name = '${UNWINDING_STEP}' or s.name like '${COMPENSATE_PREFIX}%' or ${undone('s')}
         or coalesce(s.started_at > r.undone_at, false))))`;

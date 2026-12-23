// A cancel, on Postgres, of a run that may owe an undo — the statements and their order, shared by the
// operator's `cancel` and the tenant's own (`job-status-pg.ts`), which differ only in their fence.
//
// A run that completed a step with a compensator is TURNED ROUND and not ended: `unwinding` is
// written and the row goes back to the queue in one statement, so no crash leaves a charge with
// nothing coming for it. Its undo done, the attempt that did it cancels the row (`cancel-end.ts`).

import type { PgExecutor } from '@ultimat3/core';
import { NEXT_RUN_STEP } from './driver-enqueue';
import { startNextRun, stopping } from './driver-pg-next-run-sql';
import { COMPENSATE_PREFIX, UNWINDING_STEP } from './errors-saga';
import { CANCELLED_UNWIND, OWES_UNDO, OWES_UNDO_ONCE } from './steps-owed';

/** `owedUndos()`, over the run of `row`: a primary-key range of the run's own steps. */
export const owes = (row: string): string => `exists (
     select 1 from x_job_steps s
      where s.run_id = ${row}.run_id
        and (s.event = '${OWES_UNDO}' and s.status = 'completed'
          or s.event = '${OWES_UNDO_ONCE}' and s.status <> 'cleared')
        and not exists (
          select 1 from x_job_steps u
           where u.run_id = s.run_id and u.name = '${COMPENSATE_PREFIX}' || s.name
             and u.status = 'completed'))`;

const unwinding = (row: string): string => `exists (
     select 1 from x_job_steps m where m.run_id = ${row}.run_id and m.name = '${UNWINDING_STEP}')`;

/**
 * A row no worker holds: waiting, or taken from its worker by `cancelHold` a moment ago. Columns only,
 * which a write that waited on the row lock reads again, so a claim that landed in between is seen.
 */
const UNHELD = `(state in ('ready', 'delayed', 'suspended')
        or (state = 'running' and claimed_by is null))`;

/**
 * End a waiting run that owes no undo: the plain cancel, and the last write of one whose undo is done
 * (`cancel-end.ts`). That one starts what was enqueued behind it since (`startNextRun`).
 */
export const cancelEnd = (fence: string, columns: string, reason: string): string =>
  `
with ended as (
  update x_jobs
     set state = 'cancelled', visible_at = null, claimed_by = null,
         last_error = coalesce(${reason}, last_error), updated_at = now()
   where ${fence} and state in ('ready', 'delayed', 'running', 'suspended')
     and ${UNHELD} and not ${owes('x_jobs')}
  returning *
), ${startNextRun('ended')}
select ${columns}, (select count(woke) from started_next)::int as woken from ended
`.trim();

/**
 * Take a running row out of its worker's hands, and decide nothing: from here no step of it can be
 * recorded, so the next statement's snapshot holds every step there will be. In one statement the
 * two raced — a charge recorded between the snapshot and the row lock was cancelled over. A run
 * already undoing itself is left to finish.
 *
 * It stays `running`, under the lease it had and with nobody holding it. Cut right here — the pool
 * exhausted, the pod killed — the cancel was never answered and the row is what a dead worker leaves:
 * reclaimed when that lease lapses, buried on its final attempt. Written back to `ready` it was a due
 * row, which no claim compares with `max_attempts`: a job of one attempt ran a second time.
 */
export const cancelHold = (fence: string): string =>
  `
update x_jobs
   set claimed_by = null, updated_at = now()
 where ${fence} and state = 'running'
   and not (${unwinding('x_jobs')} and ${owes('x_jobs')})
returning id
`.trim();

/**
 * Turn round a run that owes an undo and nobody holds. `reason` is the statement's own placeholder.
 * One just taken from its worker is not due before the lease it was running under would have lapsed:
 * by then the worker's next renewal has been refused, so the body has been stopped before its steps
 * are undone. An edit that waited on the run is stopped with it (`NEXT_RUN_STEP`): what is recorded
 * from here on was sent after the cancel, and runs.
 *
 * `debounced_id` is set, to the row's own id when nothing was: that puts the run in the partial index
 * `driver-pg-stranded.ts` finds it by, should a worker of an older release be the one that ends it.
 */
export const cancelUndo = (
  fence: string,
  columns: string,
  { reason }: { readonly reason: string },
): string =>
  `
with turned as (
  insert into x_job_steps (run_id, name, status, output, started_at, completed_at, attempts)
  select run_id, '${UNWINDING_STEP}', 'completed',
         jsonb_build_object('error', coalesce(${reason}::text, '${CANCELLED_UNWIND}'), 'cancelled', true),
         now(), now(), 1
    from x_jobs
   where ${fence} and ${UNHELD} and ${owes('x_jobs')}
     for update of x_jobs
  on conflict (run_id, name) do nothing
  returning run_id
), dropped as (
  delete from x_job_steps s using turned t
   where s.run_id = t.run_id and s.name = '${NEXT_RUN_STEP}'
)
update x_jobs
   set state = 'ready',
       run_at = case when state = 'running' then greatest(visible_at, now()) else now() end,
       visible_at = null, claimed_by = null, expires_at = null,
       debounced_id = coalesce(debounced_id, id),
       last_error = coalesce(${reason}::text, last_error), updated_at = now()
 where ${fence} and run_id in (select run_id from turned)
returning ${columns}
`.trim();

/**
 * A run the three above left alone: whether it still lives, and whether it is already undoing itself.
 * One undoing a FAILURE, which no cancel turned round, is told of this one on its own mark
 * (`stopping`): the edit that waited on it is stopped, and what is enqueued from here on is no
 * duplicate of it. A cancel repeated — its answer was lost — says nothing new, and drops nothing: what
 * waits by then was accepted since, under an id of its own.
 */
export const cancelAgain = (fence: string): string =>
  `
with run as (
  select run_id, ${unwinding('x_jobs')} as undoing, ${stopping('x_jobs')} as told
    from x_jobs
   where ${fence} and state in ('ready', 'delayed', 'running', 'suspended')
), marked as (
  update x_job_steps s set output = coalesce(s.output, '{}') || '{"stopped": true}'
    from run r
   where r.undoing and not r.told and s.run_id = r.run_id and s.name = '${UNWINDING_STEP}'
), dropped as (
  delete from x_job_steps s using run r
   where r.undoing and not r.told and s.run_id = r.run_id and s.name = '${NEXT_RUN_STEP}'
)
select undoing from run
`.trim();

export interface CancelStatements {
  readonly hold: string;
  /** Ends a waiting row that owes nothing, and answers it. */
  readonly end: string;
  readonly undo: string;
  readonly again: string;
}

/**
 * The cancelled row, ended or turned round; `undefined` when nothing moved — a finished row, no row,
 * or one already undoing itself — and the caller reads which. A row claimed between two statements is
 * live and neither: it is asked again, and one claimed three times over is a queue that finishes it
 * first. Answering it as already stopping left the job running under a cancel that said nothing.
 */
export async function pgCancel<R>(
  exec: () => PgExecutor,
  statements: CancelStatements,
  fence: readonly unknown[],
  reason: string | undefined,
): Promise<R | undefined> {
  for (let tries = 0; tries < 3; tries += 1) {
    await exec().query(statements.hold, fence);
    const [ended] = await exec().query<R>(statements.end, [...fence, reason ?? null]);
    if (ended !== undefined) return ended;
    const [turned] = await exec().query<R>(statements.undo, [...fence, reason ?? null]);
    if (turned !== undefined) return turned;
    const [left] = await exec().query<{ undoing: boolean }>(statements.again, fence);
    if (left === undefined || left.undoing) return undefined;
  }
  return undefined;
}

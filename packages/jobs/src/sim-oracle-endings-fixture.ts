// The judge's second half: what must be true once a simulated run has gone quiet. Every row ended,
// every edit ran, every compensating run finished or undone, every hook told, every commit published.

import { COMPENSATE_PREFIX } from './errors-saga';
import type { SimHistory } from './sim-history-fixture';
import type { RowModel, SimModel } from './sim-oracle-fixture';
import { COMPENSATION } from './sim-oracle-fixture';

const TOLD: ReadonlyMap<string, readonly string[]> = new Map([
  ['done', ['completed']],
  ['dead', ['dead-lettered']],
  ['failed', ['dropped', 'refused']],
]);

export function judgeEndings(model: SimModel, history: SimHistory): void {
  const { rows, program, broke } = model;
  const last = history.events.at(-1)?.at ?? 0;
  for (const failure of history.unexpected) broke('unexpected', last, failure);
  if (history.stuck !== undefined) broke('never-ended', last, history.stuck);

  for (const { id, state: stored, attempt } of history.endings) {
    const row = rows.get(id);
    if (row === undefined) continue;
    if (stored === undefined) broke('never-ended', last, `${id} is gone from the store`);
    else if (row.state !== 'ended') {
      broke(
        'never-ended',
        last,
        `${id} is still ${stored} on attempt ${attempt}, nothing moves it`,
      );
    } else if (row.ending !== stored) {
      broke('ended-twice', last, `${id} ended ${row.ending}, and the store says ${stored}`);
    }
  }
  for (const edit of model.owed) {
    const newer = [...rows.values()].some(
      (row) => row.job === edit.job && row.key === edit.key && row.v > edit.v,
    );
    if (!newer) broke('edit-lost', last, `v${edit.v} waited on a run that ended, and never ran`);
  }
  for (const row of rows.values()) {
    judgeFailure(model, row, last);
    judgeSaga(model, row, last);
    if (program.jobs[row.job]?.hookMs !== undefined) judgeHook(model, history, row, last);
  }
  judgeOutbox(model, history, last);
}

/** A row that failed for good had spent its attempts, or met a code no retry can fix. */
function judgeFailure({ program, runs, broke }: SimModel, row: RowModel, at: number): void {
  if (row.buried || (row.ending !== 'dead' && row.ending !== 'failed')) return;
  const attempts = program.jobs[row.job]?.attempts ?? 0;
  const why = row.error ?? '';
  const terminal = /X_NOT_IMPLEMENTED|X_JOB_KEY_BUSY|X_STEP_OUTCOME_UNKNOWN|X_JOB_COMPENSATION/;
  // Retried by an operator, a run that turned round goes on undoing: its attempts were spent before.
  if (runs.get(row.run ?? '')?.unwindingSince !== undefined) return;
  if (row.attempt >= attempts || terminal.test(why)) return;
  broke(
    'failed-early',
    at,
    `${row.id} is ${row.ending} on attempt ${row.attempt} of ${attempts}: ${why}`,
  );
}

/** Every run that completed a step with a compensator finished or undid it, a cancelled one too. */
function judgeSaga({ runs, program, broke }: SimModel, row: RowModel, at: number): void {
  const spec = program.jobs[row.job];
  if (spec?.compensates !== true) return;
  for (const run of runs.values()) {
    if (run.row !== row.id) continue;
    // A body that answered under the claim that ended the row was known to it, recorded or not.
    const known = [...run.returned].flatMap(([step, by]) =>
      by !== undefined && by === row.endedBy ? [step] : [],
    );
    const owed = [...new Set([...run.completed, ...known])].filter((step) => {
      const undo = step.startsWith('s') ? spec.steps[Number(step.slice(1))]?.undo : undefined;
      return undo !== undefined && !run.completed.includes(`${COMPENSATE_PREFIX}${step}`);
    });
    const undone = run.completed.filter((step) => step.startsWith(COMPENSATE_PREFIX));
    // Steps started together have no order to undo them in.
    if (!spec.together) judgeOrder(broke, run.completed, undone, run.runId, at);
    if (owed.length === 0) continue;
    const replaced = row.run !== run.runId;
    // Buried after the unwind's own lapses, or stopped by a compensator that failed.
    const excused = row.buried || row.ending === 'done';
    // Named, it is an operator's to fix and `x jobs retry` its way on.
    const why = row.error ?? '';
    const failed = COMPENSATION.test(why) && /step "s\d"/.test(why);
    if (!replaced && (excused || failed || row.state !== 'ended')) continue;
    const how = replaced ? `${row.id} moved on to ${row.run}` : `${row.id} is ${row.ending}`;
    broke('saga-unfinished', at, `${owed.join(', ')} of ${run.runId} never undone: ${how}`);
  }
}

function judgeOrder(
  broke: SimModel['broke'],
  completed: readonly string[],
  undone: readonly string[],
  runId: string,
  at: number,
): void {
  const ranks = undone.map((name) => completed.indexOf(name.slice(COMPENSATE_PREFIX.length)));
  if (ranks.some((rank, index) => index > 0 && rank > (ranks[index - 1] ?? rank))) {
    broke(
      'undone-out-of-order',
      at,
      `${runId} undid ${undone.join(', ')} after ${completed.join(', ')}`,
    );
  }
}

function judgeHook({ broke }: SimModel, history: SimHistory, row: RowModel, at: number): void {
  const told = history.events.flatMap((event) =>
    event.is === 'told' && event.id === row.id ? [event.outcome] : [],
  );
  const right = TOLD.get(row.ending ?? '') ?? [];
  // An operator's retry drops the debt of the ending before it: only the last one is still owed.
  const retried = history.events.findLastIndex(
    (event) => event.is === 'retried' && event.id === row.id,
  );
  const since = history.events
    .slice(retried + 1)
    .some((event) => event.is === 'told' && event.id === row.id && right.includes(event.outcome));
  if (right.length > 0 && !since) {
    broke('hook-untold', at, `${row.id} ended ${row.ending}, and its onSettled never ran`);
  }
  const earned = row.endings.flatMap((ending) => TOLD.get(ending) ?? []);
  const wrong = told.filter((outcome) => !earned.includes(outcome));
  if (wrong.length > 0) {
    broke(
      'hook-told-wrongly',
      at,
      `${row.id} ended ${row.endings.join(', ')}, its hook was told ${wrong.join(', ')}`,
    );
  }
}

function judgeOutbox({ rows, broke }: SimModel, history: SimHistory, at: number): void {
  if (history.unpublished > 0) {
    broke('never-published', at, `${history.unpublished} committed rows wait in the outbox`);
  }
  const published = new Set(
    history.events.flatMap((event) => (event.is === 'enqueued' ? [event.v] : [])),
  );
  for (const event of history.events) {
    if (event.is !== 'staged') continue;
    if (event.committed && !published.has(event.v)) {
      broke('never-published', event.at, `v${event.v} committed, and no enqueue followed`);
    }
    if (!event.committed && (published.has(event.v) || rows.has(event.id))) {
      broke('published-a-rollback', event.at, `v${event.v} was rolled back, and was queued`);
    }
  }
}

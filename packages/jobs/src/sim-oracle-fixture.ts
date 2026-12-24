// The judge: a small model of what the docs say a row, a run and a step may do, replayed over what a
// simulated run did. Written from the promises (`sim-rules-fixture.ts`) and never from a driver, so
// a mistake all three drivers share is still a violation.

import { JOB_EXPIRED } from './driver';
import { COMPENSATE_PREFIX, UNWINDING_STEP } from './errors-saga';
import type { SimEventOf, SimHistory, SimRecorded } from './sim-history-fixture';
import { followCaps } from './sim-oracle-caps-fixture';
import { judgeEndings } from './sim-oracle-endings-fixture';
import type { SimProgram } from './sim-program-fixture';
import type { SimRuleName, SimViolation } from './sim-rules-fixture';
import { SIM_EPOCH_MS } from './sim-time-fixture';

/** A compensator failed, or the body never came back to a step it owes an undo for. */
export const COMPENSATION = /X_JOB_COMPENSATION_FAILED/;

export interface RunModel {
  readonly runId: string;
  readonly row: string;
  /** The input version its first claim carried. */
  readonly v: number;
  /** A body of it started, or may have: its claim's lease lapsed with nobody to say. */
  entered: boolean;
  /** The claim under which it was turned round to undo its steps. */
  unwindingSince: number | undefined;
  /** Steps recorded `completed`, in the order they landed. */
  readonly completed: string[];
  /**
   * Steps whose body answered, recorded or not, by the claim it did under: `undefined` for one that
   * ignored its signal and answered after the run turned round, when nothing could undo it any more.
   */
  readonly returned: Map<string, number | undefined>;
  readonly performed: Map<string, number>;
}

export interface RowModel {
  readonly id: string;
  readonly job: number;
  readonly key: string;
  v: number;
  runAt: number;
  expiresAt: number | undefined;
  /** `promised`: answered with an id of its own, to start once the cancelled run before it ended. */
  state: 'promised' | 'waiting' | 'running' | 'suspended' | 'ended';
  claims: number;
  /** When the latest claim's lease lapses. */
  until: number;
  attempt: number;
  run: string | undefined;
  /** `done`, `dead`, `failed`, `cancelled`, once it ended. */
  ending: string | undefined;
  buried: boolean;
  /** Every ending it had: an operator's retry earns it another. */
  readonly endings: string[];
  error: string | undefined;
  /** The claim whose settle ended it. */
  endedBy: number | undefined;
  /** The newest edit it ever took or held back: an older one is superseded, however late it lands. */
  newest: number;
  /** The edit a compensating run holds back until it has ended. */
  next: Edit | undefined;
  /** The row promised to whoever enqueued after a cancel that is still being undone. */
  after: RowModel | undefined;
  /** Cancelled while it owed an undo: it lives on to undo its steps, and ends `cancelled`. */
  turned: boolean;
  /** The cancel that turned it round was answered: `cancelled` is the only ending left to it. */
  stops: boolean;
  /** A cancel of it was cut short: whether it still runs is nobody's to say until its next claim. */
  unsure: boolean;
}

export interface Edit {
  readonly job: number;
  readonly key: string;
  readonly v: number;
  readonly expiresAt: number | undefined;
}

export interface SimModel {
  readonly program: SimProgram;
  readonly rows: Map<string, RowModel>;
  readonly runs: Map<string, RunModel>;
  /** Edits whose holder has ended, and no claim or burial has shown running yet. */
  readonly owed: Edit[];
  broke(rule: SimRuleName, at: number, detail: string): void;
}

export function judgeSimHistory(program: SimProgram, history: SimHistory): readonly SimViolation[] {
  const violations: SimViolation[] = [];
  const model: SimModel = {
    program,
    rows: new Map(),
    runs: new Map(),
    owed: [],
    broke: (rule, at, detail) => violations.push({ rule, at: at - SIM_EPOCH_MS, detail }),
  };
  const follow = [followRows(model), followSteps(model), followCaps(model)];
  for (const event of history.events) for (const one of follow) one(event);
  judgeEndings(model, history);
  return violations;
}

const jobOf = ({ program }: SimModel, index: number) => program.jobs[index];

function followRows(model: SimModel): (event: SimRecorded) => void {
  const { rows, runs, owed, broke } = model;
  /** Edits that may have been held back, by a row nobody can say was still running. */
  const perhaps: Edit[] = [];
  /** The id each staged enqueue was given: its publish, repeated, answers that row whatever it runs. */
  const staged = new Map<number, string>();

  const insert = (id: string, edit: Edit, runAt: number): RowModel => {
    const row: RowModel = {
      id,
      ...edit,
      runAt,
      state: 'waiting',
      claims: 0,
      until: 0,
      attempt: 0,
      run: undefined,
      ending: undefined,
      buried: false,
      endings: [],
      error: undefined,
      endedBy: undefined,
      newest: edit.v,
      next: undefined,
      after: undefined,
      turned: false,
      stops: false,
      unsure: false,
    };
    rows.set(id, row);
    return row;
  };

  /** A row nothing enqueued by name: the run an ending write started for the edit it held back. */
  const startedNext = (
    id: string,
    at: number,
    is: (edit: Edit) => boolean,
  ): RowModel | undefined => {
    for (const edits of [owed, perhaps]) {
      const index = edits.findIndex(is);
      const [edit] = index < 0 ? [] : edits.splice(index, 1);
      if (edit !== undefined) return insert(id, edit, at);
    }
    return undefined;
  };
  const handedOut = (id: string, v: number, at: number): RowModel | undefined => {
    const row = rows.get(id) ?? startedNext(id, at, (edit) => edit.v === v);
    if (row === undefined) broke('unexpected', at, `${id} holds v${v}, and nothing enqueued it`);
    return row;
  };

  const live = (job: number, key: string): RowModel | undefined =>
    [...rows.values()].find(
      (row) =>
        row.job === job && row.key === key && row.state !== 'ended' && row.state !== 'promised',
    );

  const end = (row: RowModel, ending: string, at: number, error?: string): void => {
    if (row.state === 'ended') {
      broke('ended-twice', at, `${row.id} was ${row.ending}, and is now ${ending}`);
      return;
    }
    row.state = 'ended';
    row.ending = ending;
    row.endings.push(ending);
    row.error = error;
    // Stopped short only by a compensator that failed, or by the lapses that buried its unwind.
    if (row.stops && ending !== 'cancelled' && !row.buried && !COMPENSATION.test(error ?? '')) {
      broke(
        'cancel-forgotten',
        at,
        `${row.id} was cancelled with an undo owed, and ended ${ending}`,
      );
    }
    row.stops = false;
    // A cancel ends the run and the edit waiting on it. One sent since the cancel still runs.
    if (row.next !== undefined && (ending !== 'cancelled' || row.turned)) owed.push(row.next);
    row.next = undefined;
    if (row.after?.state === 'promised') row.after.state = 'waiting';
    row.after = undefined;
    row.turned = false;
  };

  const enqueued = (event: SimEventOf<'enqueued'>): void => {
    const { id, job, key, v, at } = event;
    const edit: Edit = { job, key, v, expiresAt: event.expiresAt };
    if (!event.deduped) {
      const holder = live(job, key);
      const row = insert(id, edit, event.runAt);
      if (holder?.turned === true && holder.after === undefined) {
        row.state = 'promised';
        holder.after = row;
      } else if (holder !== undefined) {
        broke('two-live-rows', at, `${id} beside ${holder.id} (${key})`);
      }
      return;
    }
    // A dedupe may be the first to name the row a held-back edit was started under.
    const row = rows.get(id) ?? startedNext(id, at, (one) => one.job === job && one.key === key);
    // The outbox publishing one row again, or a debounce no newer than what the key already ran.
    if (row === undefined || staged.get(v) === id || (event.replace && row.newest >= v)) return;
    if (row.state === 'ended') {
      broke('enqueue-dropped', at, `v${v} deduped onto ${id}, already ${row.ending}`);
      return;
    }
    if (!event.replace) return;
    const newest = v > row.newest;
    const started = row.claims > 0;
    if (jobOf(model, job)?.compensates === true && (row.next !== undefined || started)) {
      if (newest && (row.next !== undefined || row.state === 'waiting')) {
        row.next = edit;
        row.newest = v;
      } else if (newest && row.unsure) {
        perhaps.push(edit);
      }
      return;
    }
    if ((row.state !== 'waiting' && row.state !== 'promised') || !newest) return;
    if (row.run !== undefined && runs.get(row.run)?.unwindingSince !== undefined) return;
    row.v = v;
    row.newest = v;
    row.runAt = event.runAt;
    row.expiresAt = event.expiresAt;
    row.attempt = 0;
    if (started) row.run = undefined;
  };

  const claimed = (event: SimEventOf<'claimed'>): void => {
    const { at, runId, v } = event;
    const row = handedOut(event.id, v, at);
    if (row === undefined) return;
    if (row.state === 'ended') {
      broke('ran-after-ending', at, `${row.id} was ${row.ending}, and ${event.worker} claimed it`);
    }
    if (row.state === 'promised') {
      broke('two-live-rows', at, `${row.id} started before the cancelled run it waits on ended`);
    }
    if (row.claims === 0 && at < row.runAt) {
      broke('started-early', at, `${row.id} claimed ${row.runAt - at} ms before its runAt`);
    }
    if (v !== row.v) broke('wrong-input', at, `${row.id} claimed with v${v}, it holds v${row.v}`);
    const run = runs.get(runId);
    if (run !== undefined && run.v !== v) {
      broke('old-input-replayed', at, `${runId} ran v${run.v}, and is claimed again with v${v}`);
    }
    if (row.state === 'waiting' && row.expiresAt !== undefined && at >= row.expiresAt) {
      if (run?.entered !== true) {
        broke(
          'expired-run-started',
          at,
          `${row.id} claimed ${at - row.expiresAt} ms after expiresAt`,
        );
      }
    }
    if (run === undefined) {
      runs.set(runId, {
        runId,
        row: row.id,
        v,
        entered: false,
        unwindingSince: undefined,
        completed: [],
        returned: new Map(),
        performed: new Map(),
      });
    }
    // Handed out while still running: the lease lapsed, and only its lost holder knew if it began.
    const lapsed = row.state === 'running';
    const now = runs.get(runId);
    if (lapsed && now !== undefined) now.entered = true;
    row.state = 'running';
    row.unsure = false;
    row.until = event.until;
    row.claims = event.claim;
    row.attempt = event.attempt;
    row.run = runId;
  };

  return (event) => {
    if (event.is === 'enqueued') return enqueued(event);
    if (event.is === 'claimed') return claimed(event);
    if (event.is === 'staged') staged.set(event.v, event.id);
    if (event.is === 'cut') {
      const row = rows.get(event.id);
      if (row !== undefined) row.unsure = true;
    }
    if (event.is === 'renewed') {
      const row = rows.get(event.id);
      if (row?.claims === event.claim) row.until = event.until;
    }
    if (event.is === 'buried') {
      const row = handedOut(event.id, event.v, event.at);
      if (row === undefined) return;
      const expired = event.error === JOB_EXPIRED;
      if (expired && runs.get(event.runId)?.entered === true) {
        broke('started-run-expired', event.at, `${event.runId} had started, ${row.id} was expired`);
      }
      if (expired && (row.expiresAt === undefined || event.at < row.expiresAt)) {
        broke('never-ended', event.at, `${row.id} was expired, and nothing says it had`);
      }
      row.buried = true;
      return end(row, event.state, event.at, event.error);
    }
    if (event.is === 'settled') {
      const row = rows.get(event.id);
      if (row === undefined || !event.landed) return;
      if (event.claim !== row.claims) {
        broke(
          'stale-claim-wrote',
          event.at,
          `claim ${event.claim} settled ${row.id}, held by ${row.claims}`,
        );
      }
      if (event.state === 'suspended' || event.state === 'ready') {
        if (row.state !== 'running') {
          return broke(
            'ended-twice',
            event.at,
            `${row.id} was ${row.ending ?? row.state}, and is ${event.state}`,
          );
        }
        row.state = event.state === 'ready' ? 'waiting' : 'suspended';
        return;
      }
      row.endedBy = event.claim;
      return end(row, event.state, event.at, event.error);
    }
    if (event.is === 'retried') {
      const row = rows.get(event.id);
      if (row === undefined) return;
      const holder = live(row.job, row.key);
      if (holder !== undefined) broke('two-live-rows', event.at, `${row.id} beside ${holder.id}`);
      Object.assign(row, { state: 'waiting', ending: undefined, buried: false, error: undefined });
      Object.assign(row, { expiresAt: undefined, attempt: 0, runAt: event.at });
      return;
    }
    if (event.is === 'cancelled') {
      const row = rows.get(event.id);
      if (row === undefined || row.state === 'ended') return;
      if (event.state === 'cancelled') return end(row, 'cancelled', event.at);
      // Owed an undo, a cancelled run is turned round instead, and ends once it has undone its steps.
      if (row.turned || (event.state !== 'ready' && event.state !== 'running')) return;
      row.next = undefined;
      row.turned = true;
      const run = runs.get(row.run ?? '');
      // Undoing a failure already, it is left to finish, and ends as that failure.
      if (run === undefined || run.unwindingSince !== undefined) return;
      run.unwindingSince = row.claims;
      row.state = 'waiting';
      row.stops = true;
      return;
    }
    if (event.is === 'entered') {
      const run = runs.get(event.runId);
      if (run !== undefined) run.entered = true;
      // Past the policy's own only to unwind: a `compensates` row carries that margin.
      const allowed = jobOf(model, event.job)?.attempts ?? 0;
      if (event.attempt > allowed && jobOf(model, event.job)?.compensates !== true) {
        broke(
          'too-many-attempts',
          event.at,
          `${event.id} is on attempt ${event.attempt} of ${allowed}`,
        );
      }
    }
  };
}

function followSteps(model: SimModel): (event: SimRecorded) => void {
  const { rows, runs, broke } = model;
  /** Which run each body belongs to. */
  const bodyRun = new Map<number, string>();
  /** Whether `claim` is the one the row carries: the only one whose run this is. */
  const current = (run: RunModel, claim: number | undefined): boolean => {
    const row = rows.get(run.row);
    return row?.claims === claim && row?.run === run.runId;
  };
  return (event) => {
    if (event.is === 'step') {
      const run = runs.get(event.runId);
      if (run === undefined || !event.landed) return;
      const row = rows.get(run.row);
      if (event.claim !== undefined && (!current(run, event.claim) || row?.state !== 'running')) {
        broke(
          'stale-claim-wrote',
          event.at,
          `claim ${event.claim} wrote ${event.name} of ${run.runId}`,
        );
      }
      if (event.name === UNWINDING_STEP) run.unwindingSince ??= event.claim ?? row?.claims ?? 0;
      if (event.status === 'completed') run.completed.push(event.name);
      return;
    }
    if (event.is === 'returned') {
      const run = runs.get(event.runId);
      const intime = run?.unwindingSince === undefined;
      run?.returned.set(event.step, intime ? event.claim : undefined);
      return;
    }
    if (event.is === 'performed' || event.is === 'undone') {
      const run = runs.get(event.runId);
      if (run === undefined) return;
      const forward = event.is === 'performed';
      const name = forward ? event.step : `${COMPENSATE_PREFIX}${event.step}`;
      const times = (run.performed.get(name) ?? 0) + 1;
      run.performed.set(name, times);
      const spec = jobOf(model, rows.get(run.row)?.job ?? -1);
      const kind = spec?.steps[Number(event.step.slice(1))]?.kind;
      if (forward && kind === 'once' && times > 1) {
        broke(
          'once-ran-twice',
          event.at,
          `${event.step} of ${run.runId} was called ${times} times`,
        );
      }
      // A stalled worker that lost its row may still be inside its body: only the row's own claim
      // is held to "once".
      if (!current(run, event.claim)) return;
      if (run.completed.includes(name)) {
        broke(
          'step-ran-again',
          event.at,
          `${name} of ${run.runId} had completed, and was called again`,
        );
      }
      // Steps started together finish as they were: only a LATER claim knows the run turned round.
      if (forward && run.unwindingSince !== undefined && run.unwindingSince < event.claim) {
        broke('forward-while-unwinding', event.at, `${name} of ${run.runId} was called`);
      }
      if (!forward) judgeUndo(model, run, event.step, event.at);
      return;
    }
    if (event.is === 'replayed') {
      const run = runs.get(bodyRun.get(event.body) ?? '');
      if (run !== undefined && run.v !== event.v) {
        broke(
          'old-input-replayed',
          event.at,
          `${event.step} answered v${event.v} to a run of v${run.v}`,
        );
      }
      return;
    }
    if (event.is === 'entered') bodyRun.set(event.body, event.runId);
  };
}

/** A compensator is called for a step whose body answered, and only once the run unwinds. */
function judgeUndo({ rows, broke }: SimModel, run: RunModel, step: string, at: number): void {
  const row = rows.get(run.row);
  if (run.unwindingSince === undefined || row?.ending === 'done') {
    broke(
      'undone-wrongly',
      at,
      `${step} of ${run.runId} undone, and the run had not failed for good`,
    );
  }
  if (!run.completed.includes(step) && !run.returned.has(step)) {
    broke('undone-wrongly', at, `${step} of ${run.runId} undone, and it had never completed`);
  }
}

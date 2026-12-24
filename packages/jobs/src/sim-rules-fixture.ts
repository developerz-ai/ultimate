// What a simulated run is held to: each rule beside the sentence that promises it and the file that
// sentence is in. `sim-rules.test.ts` reads every quote back, so a promise reworded or withdrawn is
// a rule to look at again, never one held against a document that no longer says it.

export interface SimRule {
  readonly file: string;
  readonly promise: string;
}

const WIKI = 'wiki/Jobs-And-Workflows.md';
const README = 'packages/jobs/README.md';
const INTERNALS = 'docs/architecture/08-jobs-internals.md';

export const SIM_RULES = {
  /** An accepted enqueue is answered by an ending, however many processes died on the way. */
  'never-ended': { file: WIKI, promise: 'Committed → durably queued.' },
  /** A plain enqueue may be absorbed by a LIVE row only. */
  'enqueue-dropped': { file: WIKI, promise: 'the same key enqueues a new job at once' },
  'two-live-rows': { file: WIKI, promise: 'while a row holding the key is **live**' },
  /** One ending per row: a settle, a burial or a cancel, and nothing after it. */
  'ended-twice': {
    file: INTERNALS,
    promise: 'is refused (`X_JOB_NOT_CANCELLABLE`), never rewritten',
  },
  'ran-after-ending': {
    file: 'packages/jobs/src/driver.ts',
    promise: 'the queue never hands a cancelled row out again',
  },
  'started-run-expired': {
    file: README,
    promise: 'a run whose body ever started never expires, however it came back to the queue',
  },
  'expired-run-started': {
    file: WIKI,
    promise: 'never running the body; `onSettled` hears `dropped`',
  },
  'started-early': {
    file: 'packages/jobs/src/driver.ts',
    promise: 'the job is invisible until then',
  },
  'step-ran-again': { file: WIKI, promise: 'executes `fn` once ever' },
  'once-ran-twice': { file: WIKI, promise: 'at most once, ever' },
  'stale-claim-wrote': {
    file: WIKI,
    promise: 'a body whose lease lapsed cannot settle, renew or report on the run that replaced it',
  },
  'old-input-replayed': {
    file: README,
    promise: "so no step replays the old input's result",
  },
  'wrong-input': {
    file: README,
    promise: 'takes the new `input` and `runAt` in one statement per driver',
  },
  'edit-lost': {
    file: 'packages/jobs/src/driver-enqueue.ts',
    promise: 'finds the edit recorded or running and never neither',
  },
  'over-cap': { file: WIKI, promise: 'max simultaneous runs **sharing one key**' },
  'over-limiter': {
    file: 'packages/jobs/src/limiter.ts',
    promise: 'At most this many runs holding the limiter at once, fleet-wide.',
  },
  'saga-unfinished': {
    file: 'packages/jobs/src/driver-enqueue.ts',
    promise: 'a run of it is owed an ending: finished, or undone',
  },
  'cancel-forgotten': { file: README, promise: 'ends `cancelled` when the last undo has run' },
  'undone-wrongly': {
    file: README,
    promise: 'Never a retry, a drain or a suspension: those go on',
  },
  'undone-out-of-order': {
    file: WIKI,
    promise: 'last-in first-out, each as step `compensate:<name>`',
  },
  'forward-while-unwinding': {
    file: WIKI,
    promise: 'the body replays only to re-register its compensators and the run unwinds',
  },
  'failed-early': {
    file: WIKI,
    promise: 'once the run will not finish: attempts spent, a terminal code',
  },
  'too-many-attempts': {
    file: WIKI,
    promise: 'It reaches the dead-letter queue after `retry.attempts` claims',
  },
  'hook-untold': { file: WIKI, promise: '**at least once** per ending a worker settles' },
  'hook-told-wrongly': {
    file: WIKI,
    promise: 'a row cancelled or removed by a caller, a settle that did not land',
  },
  'never-published': { file: WIKI, promise: 'Committed → durably queued.' },
  'published-a-rollback': { file: WIKI, promise: 'Rolled back → the job never existed.' },
  /** Not a promise of the queue's: the run itself went wrong in a way no fault explains. */
  unexpected: { file: README, promise: 'Durable background work.' },
} as const satisfies Record<string, SimRule>;

export type SimRuleName = keyof typeof SIM_RULES;

export interface SimViolation {
  readonly rule: SimRuleName;
  /** Milliseconds into the run. */
  readonly at: number;
  readonly detail: string;
}

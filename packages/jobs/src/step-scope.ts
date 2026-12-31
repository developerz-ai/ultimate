// Which job run, and which durable step of it, is running here — ambient across awaits. Read by an
// observer that tells an effect made INSIDE a step (rerun when the step did not complete) from one
// made between steps (rerun on every replay), as `@ultimat3/testing`'s crash proof does; and by what
// is held around the steps, a limiter's place or a lock, to be let go when the job lets go of them.

import { asyncContext } from '@ultimat3/core';
import { JobTimeoutError } from './errors';
import { isStepSuspension } from './steps-suspension';
import { loopTurn } from './watched-wait';

interface JobScope {
  /** `undefined` between steps. */
  readonly step: string | undefined;
  /** What ends the work running here: the attempt, then each step it is inside. */
  readonly ends: readonly AbortSignal[];
  /** Aborted once the attempt is over, a completed one too, whose own end above never is. */
  readonly over: AbortSignal | undefined;
  /** `StepRunner.answered` of the attempt. */
  readonly answered: (() => Promise<void>) | undefined;
  /** Whoever holds something for the steps started here. */
  readonly holders: readonly Holder[];
  /** What `jobBatch` reaches of the run (`BatchSeams`); opaque here, or this file would import it. */
  readonly seams: unknown;
}

interface Holder {
  /** Its steps still running. */
  readonly steps: Set<Promise<void>>;
  /** What it was called for is over, and what it held went back: a branch may still go on. */
  over: boolean;
}

const scope = asyncContext<JobScope>('a job run');

const ends = (): readonly AbortSignal[] => scope.get()?.ends ?? [];

/** Run a job's body under its attempt's own end. `execute.ts` is the one caller. */
export const inJobRun = <T>(
  end: AbortSignal,
  body: () => T,
  { over, answered, seams }: Partial<Pick<JobScope, 'over' | 'answered' | 'seams'>> = {},
): T => scope.run({ step: undefined, ends: [end], over, answered, holders: [], seams }, body);

/** What `executeJob` handed to the run this is called in; `undefined` outside one. */
export const jobRunSeams = <T>(): T | undefined => scope.get()?.seams as T | undefined;

/** Run one step body with its name in flight, under its ceiling. `steps-write.ts` is the one caller. */
export const inStep = <T>(name: string, ceiling: AbortSignal, body: () => T): T => {
  const at = scope.get();
  const { over, answered, holders = [], seams } = at ?? {};
  const within = { over, answered, holders, seams };
  return scope.run({ ...within, step: name, ends: [...ends(), ceiling] }, body);
};

/** One attempt's wait at its own `job({ limiter })`: whose body, and whether it was let in. */
interface Admission {
  readonly job: string;
  readonly runId: string;
  entered: boolean;
}

/** By the attempt's own end. An attempt with no limiter has none, and reads as entered. */
const admissions = new WeakMap<AbortSignal, Admission>();

/**
 * A job's limiter starts asking for its budget: until the returned function is called, the attempt's
 * body has not been entered. Only the first of an attempt is recorded — a body may run another job's
 * handle, or its own again, and by then it has started.
 */
export function awaitBody(job: string, runId: string): () => void {
  const [attempt] = ends();
  const asked: Admission = { job, runId, entered: false };
  if (attempt !== undefined && !admissions.has(attempt)) admissions.set(attempt, asked);
  return () => {
    asked.entered = true;
  };
}

/**
 * Whether the attempt `end` belongs to was kept from its body by its own limiter: refused, failed by
 * the store, or out of time while it asked. Recorded and not read off what was thrown — a deadline
 * looks the same on either side of the body. Anything not recorded reads as started: a late run is the
 * cheap mistake, and one buried after it charged a card is not.
 */
export const keptFromBody = (end: AbortSignal, job: string, runId: string): boolean => {
  const asked = admissions.get(end);
  return asked?.entered === false && asked.job === job && asked.runId === runId;
};

/** By the attempt's own end: what its body came to, once it has. An attempt outside a job has none. */
const bodies = new WeakMap<AbortSignal, Promise<unknown> | undefined>();
/** Of those, the ones that failed. A park throws too, and is no failure. */
const failures = new WeakSet<AbortSignal>();

/**
 * Run the function an app declared. `job.ts` is the one caller. Only the first of an attempt is
 * recorded: a body may run another job's handle, and goes on when that one returns.
 */
export function inBody<T>(body: () => Promise<T>): Promise<T> {
  const [attempt] = ends();
  // As it is, a synchronous throw included: a handle run by hand, or inside another's body.
  if (attempt === undefined || bodies.has(attempt)) return body();
  bodies.set(attempt, undefined);
  const running = (async () => body())();
  const over = (): void => void bodies.set(attempt, running);
  running.then(over, (error: unknown) => {
    if (!isStepSuspension(error)) failures.add(attempt);
    over();
  });
  return running;
}

/** How the body of the attempt `end` belongs to ended, once it has: its value, or what it threw. */
export const bodyOutcome = (end: AbortSignal): Promise<unknown> | undefined => bodies.get(end);

/** Whether the body of the attempt running here is over, though its limiter may still be letting go. */
export const bodyReturned = (): boolean => {
  const [attempt] = ends();
  return attempt !== undefined && bodyOutcome(attempt) !== undefined;
};

/**
 * Whether that body failed: from that instant on no branch of it starts anything. Beside a park one
 * goes on, while the attempt waits for the steps still running.
 */
export const bodyFailed = (): boolean => {
  const [attempt] = ends();
  return attempt !== undefined && failures.has(attempt);
};

/**
 * Whether something held around this branch has gone back, the call it was held for being over: a step
 * started now would run beside the next holder's.
 */
export const heldNoMore = (): boolean =>
  scope.get()?.holders.some((holder) => holder.over) === true;

/** Run one durable step, known until it settles to whoever holds something around it. */
export async function asStep<T>(work: () => Promise<T>): Promise<T> {
  const holders = scope.get()?.holders ?? [];
  if (holders.length === 0) return work();
  const { promise: ended, resolve: over } = Promise.withResolvers<void>();
  for (const { steps } of holders) steps.add(ended);
  try {
    return await work();
  } finally {
    for (const { steps } of holders) steps.delete(ended);
    over();
  }
}

/**
 * Ask for something held around steps, a lock or a limiter's place. A refusal comes after the answers
 * the run already has, as a step's own failure does (`steps-in-flight.ts`): at once, it beat the one a
 * race was decided by on the attempt before. Inside a step it is that step's to wait. A park that comes
 * out of what was held has waited as parks do, and never as long as a refusal may.
 */
export async function askingAround<T>(ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    const at = scope.get();
    if (at?.step === undefined && !isStepSuspension(error)) await at?.answered?.();
    throw error;
  }
}

/**
 * Run `body` holding something for it, given back by `letGo`, which may be called twice and never
 * rejects. A `Promise.all` rejects with the steps beside the failed or parked one still on the wire:
 * then it is kept until they have ended, or the attempt has. Given back at once, a limiter's one place
 * let a second call out beside the first. A body that ANSWERED lets go at once, a race's loser still
 * running, and that branch starts nothing more. Not so for what is held around the body of the job
 * itself: what a completed one left behind still runs.
 *
 * `body` is given `close`, to be called before what it holds is anybody else's while it still runs: a
 * step it came to after that began beside the next holder's.
 */
export async function holdingForSteps<T>(
  body: (close: () => void) => Promise<T>,
  letGo: () => Promise<void>,
): Promise<T> {
  const at = scope.get();
  const holder: Holder = { steps: new Set(), over: false };
  const { steps } = holder;
  const close = (): void => {
    holder.over = true;
  };
  const inside = at?.ends[0] !== undefined && bodies.has(at.ends[0]);
  let kept = false;
  try {
    const answer = await (at === undefined
      ? body(close)
      : scope.run({ ...at, holders: [...at.holders, holder] }, () => body(close)));
    if (inside) close();
    return answer;
  } catch (error) {
    kept = steps.size > 0;
    if (!kept) close();
    if (kept) {
      // A step that never ends would keep it for the life of the process: with the attempt, or with the
      // step around this call, the job waits for it no longer. `over` as well: nothing aborts the own end
      // of an attempt that completed, its body having caught the failure.
      const bounds = [...(at?.ends ?? []), at?.over];
      const release = (): void => {
        for (const end of bounds) end?.removeEventListener('abort', release);
        close();
        void letGo();
      };
      void (async () => {
        // A branch that goes on to its next step does so within the turn.
        for (; steps.size > 0; await loopTurn()) await Promise.all(steps);
        release();
      })();
      for (const end of bounds) {
        end?.addEventListener('abort', release, { once: true });
        if (end?.aborted === true) release();
      }
    }
    throw error;
  } finally {
    if (!kept) await letGo();
  }
}

/** The name of the step whose body is running here, or `undefined` outside every step body. */
export const currentStep = (): string | undefined => scope.get()?.step;

/**
 * Call `letGo` as soon as the job stops WAITING for the work running here: its `timeout` or its
 * step's `stepTimeout` passed — and again should the other pass too, so a repeat must do nothing.
 * Never on any other end — a drain, a lost lease and a failed sibling cancel `ctx.signal` too, and
 * leave a call that is still on the wire. At once when it already has.
 * Returns the unsubscribe; outside a job it never calls.
 */
export function onGivenUp(letGo: () => void): () => void {
  const all = ends();
  const heard = (): void => {
    if (all.some((end) => end.aborted && end.reason instanceof JobTimeoutError)) letGo();
  };
  for (const end of all) end.addEventListener('abort', heard, { once: true });
  heard();
  return () => {
    for (const end of all) end.removeEventListener('abort', heard);
  };
}

/** Throw what ended the attempt or the step running here: work not started yet is the retry's. */
export function refuseIfOver(): void {
  for (const end of ends()) end.throwIfAborted();
}

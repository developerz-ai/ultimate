// Which job run, and which durable step of it, is running here — ambient across awaits. Read by an
// observer that must tell an effect made INSIDE a step (rerun when the step did not complete) from
// one made between steps (rerun on every replay): `@ultimat3/testing`'s crash proof names the step
// it ran in. And by a limiter, which must let go of a body at the moment the job does.

import { asyncContext } from '@ultimat3/core';
import { JobTimeoutError } from './errors';

interface JobScope {
  /** `undefined` between steps. */
  readonly step: string | undefined;
  /** What ends the work running here: the attempt, then each step it is inside. */
  readonly ends: readonly AbortSignal[];
}

const scope = asyncContext<JobScope>('a job run');

const ends = (): readonly AbortSignal[] => scope.get()?.ends ?? [];

/** Run a job's body under its attempt's own end. `execute.ts` is the one caller. */
export const inJobRun = <T>(end: AbortSignal, body: () => T): T =>
  scope.run({ step: undefined, ends: [end] }, body);

/** Run one step body with its name in flight, under its ceiling. `steps-write.ts` is the one caller. */
export const inStep = <T>(name: string, ceiling: AbortSignal, body: () => T): T =>
  scope.run({ step: name, ends: [...ends(), ceiling] }, body);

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
  running.then(over, over);
  return running;
}

/** How the body of the attempt `end` belongs to ended, once it has: its value, or what it threw. */
export const bodyOutcome = (end: AbortSignal): Promise<unknown> | undefined => bodies.get(end);

/** Whether the body of the attempt running here is over, though its limiter may still be letting go. */
export const bodyReturned = (): boolean => {
  const [attempt] = ends();
  return attempt !== undefined && bodyOutcome(attempt) !== undefined;
};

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

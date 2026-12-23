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

/** Run one step body with its name in flight, under its ceiling. `steps.ts` is the one caller. */
export const inStep = <T>(name: string, ceiling: AbortSignal, body: () => T): T =>
  scope.run({ step: name, ends: [...ends(), ceiling] }, body);

/** The name of the step whose body is running here, or `undefined` outside every step body. */
export const currentStep = (): string | undefined => scope.get()?.step;

/**
 * Call `letGo` once the job stops WAITING for the work running here: its `timeout` or its step's
 * `stepTimeout` passed. Never on any other end — a drain, a lost lease and a failed sibling cancel
 * `ctx.signal` too, and leave a call that is still on the wire. At once when it already has.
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

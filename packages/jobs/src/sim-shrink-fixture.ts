// A failing program made small: drop a command, a job, a step, a fault, an option, and keep whatever
// still breaks the same promise. A smaller program draws another schedule, so each candidate is
// tried under a few seeds before it is called fixed.

import type { SimJob, SimProgram, SimStep } from './sim-program-fixture';

/** Schedules a candidate is tried under, and what one shrink may spend: a failure, not a hunt. */
const SCHEDULES = 6;
const MAX_RUNS = 1_500;
/** On a real store a run takes a tenth of a second: the report must come before the test's timeout. */
const MAX_MS = 20_000;

const without = <T>(list: readonly T[], at: number): readonly T[] =>
  list.filter((_, index) => index !== at);

const withAt = <T>(list: readonly T[], at: number, value: T): readonly T[] =>
  list.map((one, index) => (index === at ? value : one));

/** The same value without `key`: an option not declared, never one declared `undefined`. */
const omit = <T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> => {
  const { [key]: _dropped, ...rest } = value;
  return rest;
};

function* smallerSteps(step: SimStep): Generator<SimStep> {
  if (step.kind === 'once') yield { ...step, kind: 'run' };
  for (const [at] of step.script.entries()) yield { ...step, script: without(step.script, at) };
  if (step.gapMs > 0) yield { ...step, gapMs: 0 };
  if (step.workMs > 0 && step.kind !== 'sleep') yield { ...step, workMs: 0 };
  if (step.undo !== undefined) yield omit(step, 'undo') as SimStep;
  for (const [at] of (step.undo ?? []).entries()) {
    yield { ...step, undo: without(step.undo ?? [], at) };
  }
}

function* smallerJobs(job: SimJob): Generator<SimJob> {
  if (job.steps.length > 1) {
    for (const [at] of job.steps.entries()) yield { ...job, steps: without(job.steps, at) };
  }
  // Without its step's ceiling a hung body hangs for good: another failure, and not the queue's.
  const hangs = job.steps.some(({ script, undo }) => [...script, ...(undo ?? [])].includes('hang'));
  for (const key of ['cap', 'hookMs', 'timeoutMs', 'stepTimeoutMs'] as const) {
    if (job[key] === undefined || (key === 'stepTimeoutMs' && hangs)) continue;
    yield omit(job, key) as SimJob;
  }
  if (job.limited) yield { ...job, limited: false };
  if (job.together) yield { ...job, together: false };
  if (!job.deadLetter) yield { ...job, deadLetter: true };
  if (job.compensates) {
    const steps = job.steps.map((step) => omit(step, 'undo') as SimStep);
    yield { ...job, compensates: false, steps };
  }
  if (job.attempts > 1) yield { ...job, attempts: job.attempts - 1 };
  if (job.backoffMs > 0) yield { ...job, backoffMs: 0 };
  for (const [at, step] of job.steps.entries()) {
    for (const smaller of smallerSteps(step)) {
      yield { ...job, steps: withAt(job.steps, at, smaller) };
    }
  }
}

/** Every program one edit smaller, the largest edits first. */
export function* smallerPrograms(program: SimProgram): Generator<SimProgram> {
  for (const [at] of program.commands.entries()) {
    yield { ...program, commands: without(program.commands, at) };
  }
  if (program.jobs.length > 1) {
    for (const [at] of program.jobs.entries()) {
      const commands = program.commands
        .filter((one) => one.job !== at)
        .map((one) => ({ ...one, job: one.job > at ? one.job - 1 : one.job }));
      yield { ...program, jobs: without(program.jobs, at), commands };
    }
  }
  for (const [at] of program.faults.entries()) {
    yield { ...program, faults: without(program.faults, at) };
  }
  if (program.maxFaults > 1) yield { ...program, maxFaults: program.maxFaults - 1 };
  if (program.workers.length > 1) yield { ...program, workers: without(program.workers, 0) };
  if (program.workers.some((skew) => skew !== 0)) {
    yield { ...program, workers: program.workers.map(() => 0) };
  }
  if (program.slots > 1) yield { ...program, slots: 1 };
  for (const [at, job] of program.jobs.entries()) {
    for (const smaller of smallerJobs(job)) {
      yield { ...program, jobs: withAt(program.jobs, at, smaller) };
    }
  }
  for (const [at, command] of program.commands.entries()) {
    const swap = (smaller: typeof command): SimProgram => ({
      ...program,
      commands: withAt(program.commands, at, smaller),
    });
    if (command.upon !== undefined) yield swap(omit(command, 'upon') as typeof command);
    if (command.do === 'many' && command.keys.length > 1) {
      yield swap({ ...command, keys: command.keys.slice(1) });
    }
    if (command.do !== 'enqueue') continue;
    if (command.replace) yield swap({ ...command, replace: false });
    if (command.delayMs > 0) yield swap({ ...command, delayMs: 0 });
    if (command.expiresMs !== undefined) yield swap(omit(command, 'expiresMs') as typeof command);
    if (command.via !== 'direct') yield swap({ ...command, via: 'direct' });
  }
}

/** The smallest program found that `breaks` still answers true for, itself included. */
export async function shrinkSimProgram(
  program: SimProgram,
  breaks: (candidate: SimProgram) => Promise<boolean>,
): Promise<SimProgram> {
  let smallest = program;
  let runs = 0;
  const until = performance.now() + MAX_MS;
  const left = (): boolean => runs < MAX_RUNS && performance.now() < until;
  const reproduced = async (candidate: SimProgram): Promise<SimProgram | undefined> => {
    for (let schedule = 0; schedule < SCHEDULES && left(); schedule += 1) {
      runs += 1;
      const seeded = { ...candidate, seed: candidate.seed + schedule };
      if (await breaks(seeded)) return seeded;
    }
    return undefined;
  };
  for (let found = true; found && left(); ) {
    found = false;
    for (const candidate of smallerPrograms(smallest)) {
      const still = await reproduced(candidate);
      if (still === undefined) continue;
      smallest = still;
      found = true;
      break;
    }
  }
  return smallest;
}

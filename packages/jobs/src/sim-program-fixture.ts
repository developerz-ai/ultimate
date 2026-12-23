// What one simulated run is: the jobs it declares, what is asked of the queue and when, and which
// faults may land. Plain data, so a failure prints it, the shrinker edits it, and a pasted copy
// replays it. `simProgram(seed)` draws one from every option the queue takes.

import { type SimRandom, simRandom } from './sim-random-fixture';

/** What one execution of a step's body does. Past the end of a script, `ok`. */
export type SimOutcome = 'ok' | 'throw' | 'terminal' | 'limited' | 'hang';

export interface SimStep {
  readonly kind: 'run' | 'once' | 'sleep';
  /** The nth entry is the nth execution of this step within one run. */
  readonly script: readonly SimOutcome[];
  /** Time spent between the step before and this one, outside any step. */
  readonly gapMs: number;
  /** Time spent inside the body; for a `sleep`, how long the run suspends. */
  readonly workMs: number;
  /** A `compensates` job's compensator for this step, scripted the same way. */
  readonly undo?: readonly SimOutcome[];
}

export interface SimJob {
  readonly attempts: number;
  readonly backoffMs: number;
  readonly deadLetter: boolean;
  readonly compensates: boolean;
  /** How long the job's `onSettled` hook takes. Absent: it declares none. */
  readonly hookMs?: number;
  readonly cap?: { readonly limit: number; readonly keyed: boolean; readonly fail: boolean };
  /** Spends the program's one named `limiter()`, whose concurrency is `vendorLimit`. */
  readonly limited: boolean;
  readonly timeoutMs?: number;
  readonly stepTimeoutMs?: number;
  /** The steps are started together, under one `Promise.all`, and not one after another. */
  readonly together: boolean;
  readonly steps: readonly SimStep[];
}

/**
 * What the row this command is about must be doing first: running, or handed back and waiting. The
 * races are there, and a clock alone seldom lands on one. Not met in time, the command goes anyway.
 */
export type SimMoment = 'running' | 'waiting';
/** How long a command waits for its moment. */
export const SIM_PATIENCE_MS = 45_000;

export type SimCommand =
  | {
      readonly do: 'enqueue';
      readonly at: number;
      readonly upon?: SimMoment;
      readonly job: number;
      readonly key: string;
      readonly replace: boolean;
      readonly delayMs: number;
      readonly expiresMs?: number;
      /** Straight to the queue, or staged in a transaction that commits, or that rolls back. */
      readonly via: 'direct' | 'commit' | 'rollback';
    }
  /** Several keys of one job in one batch, which neither replaces nor expires. */
  | {
      readonly do: 'many';
      readonly at: number;
      readonly upon?: SimMoment;
      readonly job: number;
      readonly keys: readonly string[];
    }
  /**
   * Aimed at the row the last enqueue of this job and key was answered with: a tenant's own cancel,
   * or an operator's `x jobs retry` — which a store with no operator surface is never asked for.
   */
  | {
      readonly do: 'cancel' | 'retry';
      readonly at: number;
      readonly upon?: SimMoment;
      readonly job: number;
      readonly key: string;
    };

export const SIM_FAULTS = [
  /** The process dies as the call is made: before it is sent, or after it landed. */
  'crash',
  /** The process dies with the call on the wire: it lands later, answered to nobody. */
  'orphan',
  /** The call lands and its answer is lost. */
  'lost-answer',
  /** The call is refused and lands nothing. */
  'refused',
  /** One process stops for longer than its lease, the rest go on. */
  'stall',
  /** Time moves for everyone at once, every timer late. */
  'jump',
  /** A deploy: one worker stops claiming and its bodies are told `X_DRAINING`. */
  'drain',
] as const;

export type SimFault = (typeof SIM_FAULTS)[number];

export interface SimProgram {
  /** Seeds the schedule: which call goes next, and where each fault lands. */
  readonly seed: number;
  /** One entry per worker: how far its clock is from the store's. */
  readonly workers: readonly number[];
  readonly slots: number;
  readonly vendorLimit: number;
  readonly jobs: readonly SimJob[];
  readonly commands: readonly SimCommand[];
  readonly faults: readonly SimFault[];
  readonly faultRate: number;
  readonly maxFaults: number;
  /** A client's call of several statements is cut between them: others move, or it is lost there. */
  readonly split?: boolean;
}

/** The lease every simulated worker claims with, and how often it renews. */
export const SIM_VISIBILITY_MS = 30_000;
export const SIM_HEARTBEAT_MS = 10_000;

/**
 * How likely each option is, drawn once per program and not once per use: a program that leans on
 * three options meets their combinations, where an even draw of twelve rarely sees two together.
 */
interface Leaning {
  readonly failing: number;
  readonly slow: number;
  readonly replace: number;
  readonly expires: number;
  readonly capped: number;
  readonly limited: number;
  readonly compensates: number;
  readonly timed: number;
  readonly operator: number;
  readonly staged: number;
  /** How closely the commands follow one another. */
  readonly within: number;
}

const leaning = (random: SimRandom): Leaning => {
  const lean = (): number => random.pick([0, 0.15, 0.4, 0.85]);
  return {
    failing: random.pick([0, 0.4, 0.4, 0.7]),
    slow: lean(),
    replace: lean(),
    expires: lean(),
    capped: lean(),
    limited: random.pick([0, 0, 0.2, 0.7]),
    compensates: lean(),
    timed: random.pick([0, 0, 0.3, 0.6]),
    operator: random.pick([0, 0.1, 0.3]),
    staged: lean(),
    within: random.pick([12_000, 40_000, 70_000]),
  };
};

const script = (random: SimRandom, failing: number, hangs: boolean): readonly SimOutcome[] => {
  const outcomes: SimOutcome[] = [];
  while (outcomes.length < 4 && random.chance(failing)) {
    const outcome = random.pick(['throw', 'throw', 'throw', 'limited', 'terminal', 'hang']);
    // With no ceiling nothing ends a hung body, and a run that hangs for good is not the queue's.
    outcomes.push(outcome === 'hang' && !hangs ? 'throw' : outcome);
  }
  return outcomes;
};

const simStep = (random: SimRandom, lean: Leaning, undoes: boolean, hangs: boolean): SimStep => {
  const kind = random.pick(['run', 'run', 'run', 'run', 'once', 'sleep']);
  const sleeps = kind === 'sleep';
  const slow = random.chance(lean.slow);
  return {
    kind,
    script: sleeps ? [] : script(random, lean.failing, hangs),
    gapMs: slow ? random.pick([0, 4_000, 26_000]) : 0,
    workMs: sleeps ? random.pick([5_000, 90_000]) : slow ? random.pick([0, 3_000, 24_000]) : 0,
    ...(undoes && !sleeps && random.chance(0.8)
      ? { undo: script(random, lean.failing / 2, hangs) }
      : {}),
  };
};

const simJob = (random: SimRandom, lean: Leaning): SimJob => {
  const compensates = random.chance(lean.compensates);
  const stepTimeoutMs = random.chance(lean.timed) ? random.pick([2_000, 12_000]) : undefined;
  const timeoutMs = random.chance(lean.timed) ? random.pick([9_000, 35_000]) : undefined;
  const steps: SimStep[] = [];
  const length = 1 + random.int(3);
  // A job's own ceiling ends a hung step; a hung compensator has only its step's.
  const hangs = stepTimeoutMs !== undefined;
  while (steps.length < length) steps.push(simStep(random, lean, compensates, hangs));
  return {
    attempts: 1 + random.int(3),
    backoffMs: random.pick([0, 1_000, 15_000]),
    deadLetter: random.chance(0.8),
    compensates,
    ...(random.chance(0.3) ? { hookMs: random.pick([0, 0, 12_000]) } : {}),
    ...(random.chance(lean.capped)
      ? { cap: { limit: 1 + random.int(2), keyed: random.chance(0.4), fail: random.chance(0.2) } }
      : {}),
    limited: random.chance(lean.limited),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(stepTimeoutMs === undefined ? {} : { stepTimeoutMs }),
    together: random.chance(0.15),
    steps,
  };
};

const simCommand = (random: SimRandom, lean: Leaning, jobs: number): SimCommand => {
  const at = random.int(lean.within);
  const job = random.int(jobs);
  const key = random.pick(['a', 'a', 'a', 'a', 'b']);
  const moment = random.pick([undefined, 'waiting', 'waiting', 'running'] as const);
  const upon = moment === undefined ? {} : { upon: moment };
  if (random.chance(lean.operator)) {
    return { do: random.pick(['cancel', 'retry']), at, ...upon, job, key };
  }
  if (random.chance(0.08)) return { do: 'many', at, job, keys: ['a', 'b', 'c'] };
  return {
    do: 'enqueue',
    at,
    ...upon,
    job,
    key,
    replace: random.chance(lean.replace),
    delayMs: random.pick([0, 0, 0, 2_500, 40_000]),
    ...(random.chance(lean.expires) ? { expiresMs: random.pick([1_500, 8_000, 45_000]) } : {}),
    via: random.chance(lean.staged) ? random.pick(['commit', 'commit', 'rollback']) : 'direct',
  };
};

export function simProgram(seed: number): SimProgram {
  const random = simRandom(seed, 'program');
  const lean = leaning(random);
  const jobs = Array.from({ length: random.pick([1, 1, 1, 2]) }, () => simJob(random, lean));
  const commands = Array.from({ length: 2 + random.int(7) }, () =>
    simCommand(random, lean, jobs.length),
  );
  const skewed = random.chance(0.3);
  return {
    seed,
    workers: Array.from({ length: 1 + random.int(3) }, () =>
      skewed ? random.pick([0, -20_000, 20_000]) : 0,
    ),
    slots: 1 + random.int(3),
    vendorLimit: 1,
    jobs,
    commands: commands.sort((a, b) => a.at - b.at),
    faults: SIM_FAULTS.filter(() => random.chance(0.5)),
    faultRate: random.pick([0, 0.02, 0.06, 0.12]),
    maxFaults: 1 + random.int(5),
  };
}

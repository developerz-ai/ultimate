// A gate step's deadline as a number: the declared one per step class, the `x.verify.json`
// override, and both stretched to this machine's measured pace (`verify-pace.ts`). The guard that
// enforces it — the tag, the kill, the race — is `verify-deadline.ts`.

import { TEST_TYPES } from '@ultimat3/testing';
import type { VerifyStepName } from './verify-step';
import type { SuiteDeadline } from './verify-suite-deadline';

/** The `x.verify.json` key: `{ "stepTimeoutMs": { "unit": 900000 } }`. */
export const STEP_TIMEOUT_FIELD = 'stepTimeoutMs';

/** The `x.verify.json` key for a step's idle limit: `{ "idleTimeoutMs": { "unit": 300000 } }`. */
export const IDLE_TIMEOUT_FIELD = 'idleTimeoutMs';

/**
 * How long a step's children may print nothing and burn no CPU before the step is stopped as
 * stalled (`verify-stalled-idle.ts`), whatever is left of its deadline: a hung suite never holds
 * the whole 45 minutes. Not stretched by pace — a busy child on a slow box still burns CPU.
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 120_000;

/** The idle limit a step runs under: `x.verify.json`'s `idleTimeoutMs`, else the default. */
export const stepIdleMs = (step: VerifyStepName, table: StepTimeouts | undefined): number =>
  table?.[step] ?? DEFAULT_IDLE_TIMEOUT_MS;

/**
 * A check step — the compiler, biome, an in-process scan. Five minutes at a 4-core CI runner's
 * pace; a slower machine runs it under this times its own (`stepDeadline`, `verify-pace.ts`).
 */
export const CHECK_STEP_TIMEOUT_MS = 300_000;

/**
 * A test suite. Eight minutes: under the ten a CI job is commonly given, so the step names itself
 * before the runner cancels the job — the framework's own `unit` step is ~3 on a 4-core runner.
 * Stretched on a slower machine the same way as the check number.
 */
export const SUITE_STEP_TIMEOUT_MS = 480_000;

/**
 * The most a suite's own number may reach (`verify-suite-deadline.ts` sizes it by the suite): past
 * 45 minutes a CI job is gone, and a hang is the likelier reading than a suite that large.
 */
export const SUITE_DEADLINE_CEILING_MS = 45 * 60_000;

const SUITE_STEPS: readonly string[] = TEST_TYPES;

export const defaultStepTimeoutMs = (step: string): number =>
  SUITE_STEPS.includes(step) ? SUITE_STEP_TIMEOUT_MS : CHECK_STEP_TIMEOUT_MS;

export type StepTimeouts = Readonly<Partial<Record<VerifyStepName, number>>>;

/**
 * The deadline a step runs under, and the numbers it came from so the finding past it can say
 * which: `declaredMs` as written (the step class's, or `x.verify.json`'s), `pace` when that was
 * stretched to this machine (`verify-pace.ts`), `capped` when the result passed `MAX_DEADLINE_MS` (a
 * suite sized by its files: `SUITE_DEADLINE_CEILING_MS`), `within` when the run had less time left
 * than that: all it was given, in milliseconds.
 */
export type StepDeadline = {
  readonly ms: number;
  readonly declaredMs: number;
  readonly pace?: number;
  readonly capped?: true;
  readonly within?: number;
};

/**
 * The longest delay a timer holds: past 2^31 - 1 ms a `setTimeout` fires at once. Whatever the
 * pace, a deadline stays a finite timer that can fire, never one that expires the step at start.
 */
export const MAX_DEADLINE_MS = 2 ** 31 - 1;

/**
 * The most a measured pace may stretch a step. A cold probe right after `tsc -b --clean` can read
 * tens of times a warmed one; at that factor a 25-minute unit deadline stretches to hours. A factor
 * above roughly 1,432 would push it past `MAX_DEADLINE_MS`, leaving a verdict days away. Real CI
 * runners are only a handful of times slower than the reference (`verify-pace.ts`); anything past
 * this is a measurement artifact, so it is clamped here. The declared number is still carried in
 * the finding.
 */
export const MAX_PACE_FACTOR = 10;

/**
 * The caller's override, then the floor file's, then the step class's declared number — whichever
 * answers, at this machine's pace `factor`. A repo's number is measured where its gate runs at pace
 * 1, as the declared ones are: on a box twice as slow, taken as written, the same honest unit run
 * was killed at it and its interrupted files read as the failures (#1416).
 */
export const stepDeadline = (
  step: VerifyStepName,
  overrides: readonly (StepTimeouts | undefined)[],
  factor: number,
  suite?: SuiteDeadline,
): StepDeadline => {
  const named = overrides.find((table) => table !== undefined && Object.hasOwn(table, step));
  // A suite sized by its own files (`verify-suite-deadline.ts`) replaces the class number; a
  // number someone wrote still wins. Timings measured HERE are this machine's pace already.
  const sized = named === undefined && SUITE_STEPS.includes(step) ? suite : undefined;
  const declaredMs = named?.[step] ?? sized?.ms ?? defaultStepTimeoutMs(step);
  const measured = Number.isFinite(factor) && factor > 1 && sized?.measured !== true ? factor : 1;
  const pace = Math.min(measured, MAX_PACE_FACTOR);
  const paced = pace === 1 ? declaredMs : Math.round(declaredMs * pace);
  const ceiling = sized === undefined ? MAX_DEADLINE_MS : SUITE_DEADLINE_CEILING_MS;
  return {
    ms: Math.min(paced, ceiling),
    declaredMs,
    ...(pace === 1 ? {} : { pace }),
    ...(paced > ceiling ? { capped: true as const } : {}),
  };
};

/**
 * `deadline`, but never past the end of the run itself (`VerifyContext.withinMs`). After the pace, on
 * purpose: a slower machine needs longer, and the CI job it runs in ends when it ends.
 */
export const withinRun = (
  deadline: StepDeadline,
  withinMs: number | undefined,
  goneMs: number,
): StepDeadline => {
  if (withinMs === undefined || withinMs - goneMs >= deadline.ms) return deadline;
  return { ...deadline, ms: Math.max(1, Math.round(withinMs - goneMs)), within: withinMs };
};

/**
 * `stepTimeoutMs` (or `field`: `idleTimeoutMs`) out of `x.verify.json`, or the reasons it is not
 * one. A value that is not a positive whole number is refused, never read as "no deadline": a typo
 * that removed the deadline is the hang this file exists to end.
 */
export function readStepTimeouts(
  payload: Record<string, unknown> | undefined,
  declared: readonly string[],
  field: string = STEP_TIMEOUT_FIELD,
): { timeouts?: StepTimeouts; problems: readonly string[] } {
  const raw = payload?.[field];
  if (raw === undefined) return { problems: [] };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { problems: [`"${field}" is not an object of { "<step>": milliseconds }`] };
  }
  const problems: string[] = [];
  const timeouts = new Map<string, number>();
  for (const [step, ms] of Object.entries(raw)) {
    if (!declared.includes(step)) {
      problems.push(`"${field}" names ${step}, which x verify does not run`);
    } else if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms <= 0) {
      problems.push(
        `"${field}" gives ${step} ${JSON.stringify(ms)}, which is not a positive whole number of milliseconds`,
      );
    } else timeouts.set(step, ms);
  }
  return {
    ...(timeouts.size === 0 ? {} : { timeouts: Object.fromEntries(timeouts) as StepTimeouts }),
    problems,
  };
}

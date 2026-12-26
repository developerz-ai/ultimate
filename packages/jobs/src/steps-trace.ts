// The names the body of one attempt gives its steps: each once, the one a `sleep('1h')` derives, and the
// trace of them for `x jobs show`, a window on a long run and never its record. They are the replay key,
// so the same calls must mint the same names.

import { StepDuplicateError } from './errors';
import { isReservedStepName, StepNameReservedError } from './errors-saga';

/**
 * What one attempt's trace keeps. The trace is a diagnostic `x jobs show` renders, never the
 * run's record — `driver.steps.list(runId)` is that — and a `backfill()` over a million rows
 * claims 20,000 names in a single attempt, all of them carried to the end of the run.
 */
export const MAX_TRACE_NAMES = 200;

/** Most recent first out: the tail of a long run is the half an operator is reading. */
export function trace(into: string[], name: string): void {
  into.push(name);
  if (into.length > MAX_TRACE_NAMES) into.shift();
}

export interface StepNames {
  /** Refuses a reserved name and a second use of one. */
  claim(name: string): void;
  /** The name of a `step.sleep('1h')` that was given none. */
  derivedSleep(duration: string): string;
  /** The trace: a window on a long run. */
  used(): readonly string[];
}

export function stepNames(jobName: string): StepNames {
  /** Every name this attempt has claimed. Membership only — the trace is `used`. */
  const claimed = new Set<string>();
  const used: string[] = [];
  const sleepOrdinals = new Map<string, number>();

  return {
    claim(name) {
      // Refused for EVERY job, so one that gains `compensates` later cannot meet a step it wrote.
      if (isReservedStepName(name)) throw new StepNameReservedError({ job: jobName, step: name });
      // The Set decides, the array only reports. `Array.includes` made a long run quadratic —
      // `backfill({ batch: 50 })` over a million rows is 20,000 steps and ~200M string compares.
      if (claimed.has(name)) throw new StepDuplicateError({ job: jobName, step: name });
      claimed.add(name);
      trace(used, name);
    },
    /**
     * The one-argument `sleep('1h')` derives its step name from the duration, so a poll loop —
     * `for (…) { await step.sleep('1h') }`, the form the docs show — minted `sleep:1h` twice and
     * died with `X_STEP_DUPLICATE` on iteration 2. The occurrence ORDINAL disambiguates them, the
     * way `backfill()`'s `batch:<index>` does: the body re-runs from the top on every replay, so
     * the same sequence of calls mints the same sequence of names.
     *
     * The FIRST occurrence keeps the bare `sleep:1h`, so a run already suspended on one resumes
     * across this change instead of re-sleeping under a new key.
     */
    derivedSleep(duration) {
      const base = `sleep:${duration}`;
      const occurrence = (sleepOrdinals.get(base) ?? 0) + 1;
      sleepOrdinals.set(base, occurrence);
      return occurrence === 1 ? base : `${base}#${occurrence}`;
    },
    used: () => [...used],
  };
}

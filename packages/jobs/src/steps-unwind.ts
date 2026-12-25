// Durable compensation: the stack a replay rebuilds, and the unwind that runs it. No closure is
// stored — the body replays from the top, so each `step.run` re-registers its own — and every
// compensator runs as an ordinary step `compensate:<name>`, so a replay skips what already ran.

import { ambientClock, renderThrowable } from '@ultimat3/core';
import { systemClock } from '@ultimat3/core/adapter';
import { COMPENSATE_PREFIX, JobCompensationFailedError, UNWINDING_STEP } from './errors-saga';
import type { RunnerCore } from './steps-core';
import { owedUndos, unwindingRecord, unwindMark } from './steps-owed';
import type { StepRecord } from './steps-store';
import type { StepWrites } from './steps-write';

/**
 * How long the unwind waits for what the body left behind: a step in flight, whose effect may land
 * yet, or a branch of a `Promise.all` still replaying. A body that hears its signal is done in
 * milliseconds; past this, one that does not is not waited for.
 */
export const UNWIND_SETTLE_MS = 5_000;

/** Turns of the event loop what is waited for gets on a clock whose own time takes none. */
const SETTLE_TURNS = 1_000;

interface Compensation {
  readonly step: string;
  /** Absent for a `once` step whose outcome is unknown: there is no output to undo from. */
  readonly undo?: (signal: AbortSignal) => unknown;
}

export interface UnwindOptions {
  /**
   * What cancels the compensators: the worker's drain, a lost lease. Never the body's deadline —
   * it has passed, and an undo that read it was refused before it began.
   */
  readonly signal?: AbortSignal;
  /** Why the body stopped where it did, for a step it never got back to. Default the failure. */
  readonly stopped?: string;
}

export interface CompensationStack {
  /** A completed step with a compensator, in the order it completed. */
  done(step: string, undo: (signal: AbortSignal) => unknown): void;
  /** A `once` step with a compensator whose outcome nobody knows. */
  unknown(step: string): void;
  /** `work` is a step of the body's: an unwind waits for it before it decides what is owed. */
  track<T>(work: () => Promise<T>): Promise<T>;
  /** A step of the body's is in flight, or one an earlier attempt completed is owed and not reached. */
  pending(): boolean;
  /**
   * Until nothing is `pending`, or `limitMs` has passed. All the waits of one attempt together never
   * pass `UNWIND_SETTLE_MS`.
   */
  settled(limitMs?: number): Promise<void>;
  /**
   * Write `unwinding` (once, before the first compensator), then run every registered compensator
   * last-in first-out. Answers the failure the run is unwinding FROM: the one `unwinding` already
   * holds, or `failure` when this call wrote it. A compensator that throws, an unknown `once` step,
   * or a completed step the replay never got back to, is `X_JOB_COMPENSATION_FAILED`.
   */
  unwind(failure: string, options?: UnwindOptions): Promise<string>;
}

const NEVER_ABORTED = new AbortController().signal;

export function compensationStack(
  core: RunnerCore,
  writes: StepWrites,
  recorded: () => readonly StepRecord[],
): CompensationStack {
  const entries: Compensation[] = [];
  let inFlight = 0;
  let changed = (): void => undefined;

  const register = (entry: Compensation): void => {
    entries.push(entry);
    changed();
  };
  /** Owed, and not registered by this attempt: nothing here knows how to undo it. */
  const unreached = (): readonly string[] => {
    const known = new Set(entries.map((entry) => entry.step));
    return owedUndos(recorded()).filter((step) => !known.has(step));
  };

  const pending = (): boolean => inFlight > 0 || unreached().length > 0;

  let patienceMs = UNWIND_SETTLE_MS;

  const settled = async (limitMs = patienceMs): Promise<void> => {
    // The bound is the `clock` port's, never a timer of its own, which a simulation could not move
    // (`steps-write.ts`). An installed clock sleeps by moving its instant, so the bound would be over
    // before one step in flight had answered: those get real turns first.
    const clock = ambientClock();
    for (let turns = 0; clock !== systemClock && turns < SETTLE_TURNS && pending(); turns += 1) {
      await new Promise<void>((next) => setImmediate(next));
    }
    const boundMs = Math.min(limitMs, patienceMs);
    if (!pending() || boundMs <= 0) return;
    let expired = false;
    const deadline = new AbortController();
    clock.sleep(boundMs, deadline.signal).then(
      () => {
        expired = true;
        patienceMs -= boundMs;
        changed();
      },
      () => undefined,
    );
    try {
      while (!expired && pending()) {
        await new Promise<void>((resolve) => {
          changed = resolve;
        });
      }
    } finally {
      deadline.abort();
      changed = () => undefined;
    }
  };

  return {
    done: (step, undo) => register({ step, undo }),
    unknown: (step) => register({ step }),
    async track(work) {
      inFlight += 1;
      try {
        return await work();
      } finally {
        inFlight -= 1;
        changed();
      }
    },
    pending,
    settled,
    async unwind(failure, options = {}) {
      writes.unwindUnder(options.signal ?? NEVER_ABORTED);
      const mark = unwindMark(await core.load(UNWINDING_STEP));
      const original = mark?.error ?? failure;
      if (mark === undefined) {
        await writes.put(unwindingRecord(core.runId, core.now(), { error: original }), 'unwind');
      }
      await settled();
      writes.seal();
      // Last in, first out, or not at all: an undo may rest on a later one having run, so a step
      // nothing here can undo stops the ones before it. The next try replays, and may reach it.
      const [missing] = [...unreached()].reverse();
      if (missing !== undefined) {
        throw new JobCompensationFailedError({
          job: core.jobName,
          step: missing,
          outcome: 'unreached',
          reason: options.stopped ?? failure,
        });
      }
      for (const entry of [...entries].reverse()) {
        const { step, undo } = entry;
        if (undo === undefined) {
          throw new JobCompensationFailedError({
            job: core.jobName,
            step,
            outcome: 'unknown',
            reason: 'X_STEP_OUTCOME_UNKNOWN',
          });
        }
        const name = `${COMPENSATE_PREFIX}${step}`;
        const existing = await core.load(name);
        if (existing?.status === 'completed') {
          core.replayed(name);
          continue;
        }
        try {
          await writes.execute(name, existing, undo, { by: 'unwind' });
        } catch (error) {
          throw new JobCompensationFailedError({
            job: core.jobName,
            step,
            outcome: 'failed',
            reason: renderThrowable(error),
            raised: error,
          });
        }
      }
      return original;
    },
  };
}

// Durable compensation: the stack a replay rebuilds, and the unwind that runs it. No closure is
// stored — the body replays from the top, so each `step.run` re-registers its own — and every
// compensator runs as an ordinary step `compensate:<name>`, so a replay skips what already ran.

import { renderThrowable } from '@ultimat3/core';
import { COMPENSATE_PREFIX, JobCompensationFailedError, UNWINDING_STEP } from './errors-saga';
import type { RunnerCore } from './steps-core';
import { owedUndos, unwindingRecord, unwindMark } from './steps-owed';
import type { StepRecord } from './steps-store';
import type { StepWrites } from './steps-write';
import { watchedWait } from './watched-wait';

/**
 * How long the unwind waits for what the body left behind: a step in flight, whose effect may land
 * yet, or a branch of a `Promise.all` still replaying. A body that hears its signal is done in
 * milliseconds; past this, one that does not is not waited for.
 */
export const UNWIND_SETTLE_MS = 5_000;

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
  /**
   * Called as soon as `unwinding` is on record, or may be: behind the wait for what the body left, a deploy
   * came in between, and the attempt that finds it there knows nothing of the failure any more. Not where a
   * `once` step nobody knows the outcome of stops the undo, as far as is known by then: that is the failure
   * to tell, and it is thrown.
   */
  readonly begins?: () => void;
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
  const wait = watchedWait();

  const register = (entry: Compensation): void => {
    entries.push(entry);
    wait.changed();
  };
  /** Owed, and not registered by this attempt: nothing here knows how to undo it. */
  const unreached = (): readonly string[] => {
    const known = new Set(entries.map((entry) => entry.step));
    return owedUndos(recorded()).filter((step) => !known.has(step));
  };

  const pending = (): boolean => inFlight > 0 || unreached().length > 0;

  let patienceMs = UNWIND_SETTLE_MS;

  const settled = async (limitMs = patienceMs): Promise<void> => {
    const boundMs = Math.max(0, Math.min(limitMs, patienceMs));
    if (!(await wait.until(() => !pending(), boundMs))) patienceMs -= boundMs;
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
        wait.changed();
      }
    },
    pending,
    settled,
    async unwind(failure, options = {}) {
      writes.unwindUnder(options.signal ?? NEVER_ABORTED);
      const mark = unwindMark(await core.load(UNWINDING_STEP));
      const original = mark?.error ?? failure;
      const begins = (): void => {
        if (entries.every((entry) => entry.undo !== undefined)) options.begins?.();
      };
      if (mark === undefined) {
        const begun = unwindingRecord(core.runId, core.starts(), { error: original });
        let mayStand = false;
        const unsure = (): void => {
          mayStand = true;
        };
        await writes.put(begun, 'unwind', unsure).catch((error: unknown) => {
          if (mayStand) begins();
          throw error;
        });
      }
      begins();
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

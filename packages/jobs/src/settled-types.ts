// What `onSettled` is handed: how one run ended, as the hook reads it, and what its caller knows
// of the ending before the run's identity is added. Split off `settled.ts`, which runs the hook;
// re-exported from it unchanged.

import type { Ctx } from '@ultimat3/core';
import type { JsonValue } from '@ultimat3/schema';
import type { StepOutput } from './steps-output';

interface JobSettledBase {
  /** The attempt that was the last. A refused run reports the attempts its body had had: 0. */
  readonly attempt: number;
  readonly jobId: string;
  readonly runId: string;
  /** The context the hook runs under: the job's declared tenant on its actor. */
  readonly ctx: Ctx;
}

/** The body returned and the ack landed: what both tellings of a completion share. */
interface JobCompletedBase<I> extends JobSettledBase {
  readonly outcome: 'completed';
  readonly input: I;
}

/** Told by the worker whose ack landed: `result` is the value the body returned, on THIS attempt. */
export interface JobCompletedLive<I, R> extends JobCompletedBase<I> {
  readonly result: R;
  readonly redriven?: undefined;
  readonly reason?: undefined;
}

/**
 * Told again by the scheduler leader (`reason: 'lost'`): the worker whose ack landed died before
 * its hook returned. The result was stored with the debt as JSON (`SettleBy.settleResult`), so
 * what arrives is its JSON form — a `Date` is its ISO string — or `undefined` when nothing was
 * stored: the body returned `undefined`, or a value JSON cannot hold (a cycle, a `bigint`).
 */
export interface JobCompletedRedriven<I, R> extends JobCompletedBase<I> {
  readonly result: StepOutput<R> | undefined;
  readonly redriven: true;
  readonly reason: 'lost';
}

/**
 * A completion, told at least once. Narrow on `redriven` before reading `result` as `R`: only the
 * live telling holds the value itself.
 */
export type JobCompleted<I, R> = JobCompletedLive<I, R> | JobCompletedRedriven<I, R>;

/**
 * The run ended without completing, for good. `dead-lettered`: parked in the dead-letter queue.
 * `dropped`: failed for good on a job declaring `retry.deadLetter: false`. `refused`:
 * `whenBusy: 'fail'` over a busy concurrency key — the body never ran.
 */
export interface JobFailed<I> extends JobSettledBase {
  readonly outcome: 'dead-lettered' | 'dropped' | 'refused';
  /** The payload — `undefined` when the stored one no longer parses, which is why it died. */
  readonly input: I | undefined;
  /** The failure the row records as `lastError`, fix included. */
  readonly error: string;
  /** Its `X_*` code, when what was thrown carried one. Never invented for a throw that had none. */
  readonly code: string | undefined;
  /** `true` when the scheduler leader re-drives a hook a dead worker owed (`reason: 'lost'`). */
  readonly redriven?: true;
  readonly reason?: 'lost';
}

export type JobSettled<I, R = unknown> = JobCompleted<I, R> | JobFailed<I>;

/** What the caller knows about the ending; the run's identity and scope are added here. */
export type Settlement =
  | { readonly outcome: 'completed'; readonly result: unknown; readonly redriven?: undefined }
  | {
      readonly outcome: 'completed';
      readonly result: JsonValue | undefined;
      readonly redriven: true;
    }
  | {
      readonly outcome: JobFailed<unknown>['outcome'];
      readonly error: string;
      readonly code: string | undefined;
      readonly redriven?: true;
    };

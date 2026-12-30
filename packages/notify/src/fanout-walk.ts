// The state one fan-out run carries, in its own module so `fanout.ts` and `fanout-digest.ts` can
// both name it without importing each other. Nothing here decides anything — it is the shape the
// two halves of the walk agree on.

import type { Ctx } from '@ultimat3/core';
import type { StepApi } from '@ultimat3/jobs';
import type { NotifyEvent, Recipient } from './notification';
import type { NotifyPlan } from './plan';

/** Mutated in place by every branch, so one run has one set of counters rather than a merge. */
export interface Tally {
  delivered: number;
  suppressed: number;
  skipped: number;
  replayed: number;
  digested: number;
}

export interface Walk<Params> {
  readonly plan: NotifyPlan<Params>;
  readonly event: NotifyEvent<Params>;
  readonly audience: readonly Recipient[];
  readonly ctx: Ctx;
  /** The org this run's rows are kept for (`tenant-key.ts`); absent for `tenant: 'none'`. */
  readonly tenant: string | undefined;
  /**
   * 33.4 or older began this run. Only then may a claim that named no org have been its own, and its text
   * out under a key without one (`orglessKey`): a run begun since met another org's, or another run's.
   */
  readonly begunBefore: boolean;
  /** The job run's id, which every retry of it keeps — what names this run's digest appends. */
  readonly runId: string;
  readonly step: StepApi;
  readonly tally: Tally;
}

/** One entry of the agenda a run walks in time order: a channel's delivery, or a digest's flush. */
export interface Turn {
  /** Epoch ms it is due at. */
  readonly at: number;
  /** The step that sleeps until then. A run parked under a name wakes under it: never renamed. */
  readonly sleep: string;
  /** Closes windows this run opened, which hold other runs' events and nobody else flushes. */
  readonly flush?: true;
  run(): Promise<Turn | undefined>;
}

/**
 * What one durable delivery step answers: everyone it covered, accounted for. `skipped` and
 * `suppressed` are absent on a step an earlier version checkpointed, which decided both outside it.
 */
export interface StepCounts {
  readonly delivered: number;
  readonly replayed: number;
  readonly skipped?: number;
  readonly suppressed?: number;
}

export const NOBODY: StepCounts = { delivered: 0, replayed: 0 };

export const countStep = (tally: Tally, counts: StepCounts): void => {
  tally.delivered += counts.delivered;
  tally.replayed += counts.replayed;
  tally.skipped += counts.skipped ?? 0;
  tally.suppressed += counts.suppressed ?? 0;
};

/** One send's `attemptDelivery` answer as counts: sent now, or already `sent` in the ledger. */
export const sendCounts = (sent: boolean): StepCounts => ({
  delivered: sent ? 1 : 0,
  replayed: sent ? 0 : 1,
});

/**
 * Recipients per preference read and per delivery step. 10k recipients was 20k+ preference round
 * trips and 10k `x_job_steps` rows for two channels; chunked, it is 20 reads and 20 rows a channel.
 * 500 is `DEFAULT_MAX_RECIPIENTS`: a default notifier is one chunk, exactly one read and one step.
 */
export const NOTIFY_CHUNK_SIZE = 500;

/** `items` in `NOTIFY_CHUNK_SIZE` slices, in order — for the audience, the order `open` checkpointed. */
export function* chunksOf<T>(items: readonly T[]): Generator<readonly T[]> {
  for (let start = 0; start < items.length; start += NOTIFY_CHUNK_SIZE) {
    yield items.slice(start, start + NOTIFY_CHUNK_SIZE);
  }
}

/**
 * Recipients of ONE chunk in flight at once — ledger claim, provider call, settle. Serial, a 10k
 * audience was 20k database round trips and 10k provider calls back to back (a 50 ms provider:
 * 100 recipients took 5 s). 16 stays under a default connection pool and a provider's burst limit;
 * the chunk is still ONE step, so at-least-once is what it was.
 */
export const NOTIFY_DELIVERY_WIDTH = 16;

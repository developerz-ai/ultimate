// What an enqueue ASKS of a driver and what it is answered: the request, the policy for a key a live
// row already holds, and where an edit waits while a run it may not interrupt is still owed its
// ending. Split off `driver.ts` at its size ceiling; its types are re-exported from there unchanged.

import { COMPENSATE_PREFIX } from './errors-saga';
import type { StepFence, StepRecord } from './steps-store';

/**
 * The step record a holder's NEXT run waits in (`EnqueueRequest.compensates`), under the holder's own
 * run: durable where the run is, gone when it is. Never a body's step nor a compensator's: a step may
 * not be NAMED with the prefix (`isReservedStepName`), so no compensator's name repeats it. No driver
 * lists it: it is the queue's record, and a run is never handed the input that follows it.
 */
export const NEXT_RUN_STEP = `${COMPENSATE_PREFIX}${COMPENSATE_PREFIX}next`;

/**
 * What an enqueue does when a LIVE row holds its key. `'replace'` is debounce: a `ready`/`delayed`
 * holder takes this request's `input` and `runAt`, in the same statement; a `running`/`suspended`
 * one is past replacing and the answer is `deduped`, as `'dedupe'` gives.
 *
 * The last input wins WHOLE. A waiting holder that was ever claimed — a retry in its backoff, a
 * run a drain handed back — has steps memoised from the input it is losing, so it starts a NEW run:
 * another `runId`, attempt 0, the same row `id`. Every step runs for the new input; none replays
 * the old one's result, and the old run's records stay under its own id. Not so for a job that
 * undoes its steps: `EnqueueRequest.compensates`.
 */
export type ConflictPolicy = 'dedupe' | 'error' | 'replace';

export interface EnqueueRequest {
  /**
   * The row's id, when the caller already allocated one. The outbox does, at STAGE time, so the
   * enqueue that staged it can name the job before it exists — and so a row published twice
   * meets the job its first publish made (`deduped: true`), live or finished, instead of
   * inserting a second one. So does a scheduled fire whose watermark is in another store
   * (`fireJobId`). Omit it everywhere else: the driver mints one.
   */
  readonly id?: string;
  readonly name: string;
  readonly queue: string;
  readonly input: unknown;
  readonly idempotencyKey: string;
  readonly maxAttempts: number;
  /** Epoch ms. Omit for "now". */
  readonly runAt?: number;
  /**
   * Which of several requests with one `runAt` a worker is given first: from 0, in the order they are
   * enqueued. For a driver that would tell them apart by `id`, where the ids say nothing of the order
   * — a scheduled fire's (`fireJobId`). A row keeps none of it, and `enqueueMany` reads none.
   */
  readonly place?: number;
  readonly tenantId?: string;
  /**
   * The run's id — the key its steps, its events and its prompts hang off. Allocated by the
   * outbox at stage time or named by the caller (`EnqueueOptions.runId`); minted here otherwise.
   *
   * The run of a job this request CREATES. One that starts a run in the place of another, or behind
   * one — a debounce onto a retry, an enqueue after a cancel — runs under its own `id` instead,
   * whatever it names: an app may name one id on every edit, and any run that ever had it left its
   * steps there to be replayed, a cancelled run's undo included. No run was ever under a request's
   * own id, so nothing has to be looked up. The outbox stages the two as one where the caller names
   * none, which keeps the id it answered true whatever its publish meets.
   */
  readonly runId?: string;
  readonly onConflict?: ConflictPolicy;
  /**
   * The job declares `compensates: true`, so a run of it is owed an ending: finished, or undone.
   * Read with `onConflict: 'replace'`, and only onto a waiting holder ever claimed. That run is then
   * left alone — its input, its steps, its retries — and this request is recorded on it as the NEXT
   * run (`NEXT_RUN_STEP`), started under this request's own ids by the write that ends the holder:
   * an ack, an ending nack, the claim's burial. So the two never run beside each other, a crash
   * finds the edit recorded or running and never neither, and a newer edit takes the place of one
   * still waiting. A cancel ends both. Answered `deduped` with the holder's ids, as any debounce.
   */
  readonly compensates?: boolean;
  /**
   * Epoch ms past which this row is worthless: a claim that finds it `ready`/`delayed` after then
   * settles it `failed` with `lastError` `JOB_EXPIRED` instead of running it (reported through
   * `ClaimOptions.onExhausted`, as a burial is). A START-BY time: a run whose body ever started is
   * never expired, however it came back to the queue (`NackOptions.unstarted`).
   */
  readonly expiresAt?: number;
  /** W3C `traceparent` of the enqueuing request. The facade stamps it; callers rarely set it. */
  readonly traceparent?: string;
  /**
   * Who asked for this work — an actor id, ATTRIBUTION AND NOT AUTHORITY.
   *
   * The framework picks one answer to "whose permissions does a job run with" and this is it: a
   * job body runs with SYSTEM authority and this column is an audit trail. The alternative —
   * resolving the enqueuer at claim time and impersonating them — is worse in exactly the case
   * that matters: a job that sleeps three days, or dead-letters and is retried next quarter, would
   * act as somebody whose role, org membership or employment has since changed. `02-primitives.md`
   * already calls a job server-authoritative work; this makes the row say so too. A job that must
   * act for a user takes that user's id in its INPUT and re-authorises it in the body, where the
   * check is visible.
   */
  readonly enqueuedBy?: string;
}

export interface EnqueueResult {
  readonly id: string;
  readonly runId: string;
  /** True when an in-flight job already held this idempotency key. */
  readonly deduped: boolean;
}

/** A step put by the write that enqueues a batch: `JobDriver.enqueueMany`. */
export interface StepAlong {
  /** On record already: what is put is its output. */
  readonly step: StepRecord;
  /** The sender's claim, which all of that write is made under. */
  readonly by: StepFence;
  /** Called by the driver once it is there with the rows. Never called, it is the caller's to put. */
  readonly recorded: () => void;
}

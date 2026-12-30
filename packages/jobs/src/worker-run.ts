// One claimed job, wired: its lease heartbeat, the fleet slot it holds, the signal the run is
// cancelled by, and the span it is executed under — all started together and handed back in one
// `finally`. Apart from `worker.ts` because that file's job is the claim loop and the drain; this
// one is everything that has to be true for the duration of a single run.

import type { Clock, Ctx } from '@ultimat3/core';
import { instrument, parseTraceparent, SEMCONV, subscribed, withSpan } from '@ultimat3/core';
import type { ClaimedJob, JobDriver } from './driver';
import { claimOf } from './driver';
import { JobSlotLostError } from './errors';
import { executeJob } from './execute';
import type { JobExecution } from './execute-result';
import { startLeaseHeartbeat } from './heartbeat';
import { getJob } from './job';
import { messagingAttributes } from './job-instrument';
import { jobLease, withLease } from './job-lease';
import type { IntervalScheduler } from './renewal-timer';
import type { RunSignal } from './run-signal';
import { createRunSignal } from './run-signal';
import type { EventLookup } from './steps';
import type { FleetSlots } from './worker-fleet-slots';
import { handBack } from './worker-hand-back';
import { takenOverSteps } from './worker-takeover';
import { stoppedUnder } from './worker-tally';

export interface RunClaimedOptions {
  readonly driver: JobDriver;
  readonly claimed: ClaimedJob;
  /** When the claim was asked, on `clock`: the lease's window starts there (`heartbeat.ts`). */
  readonly claimedAt?: number;
  /** Supplies the ambient Ctx for this run; the app wires ALS + tenant here. */
  readonly context: () => Ctx;
  readonly fleetSlots: FleetSlots;
  readonly workerId: string;
  readonly visibilityTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  /** How soon a run whose wiring threw before its body started is claimable again — a shed's. */
  readonly pollIntervalMs: number;
  readonly clock?: Clock;
  /** What every renewal runs on (`renewal-timer.ts`). Default: a real, unrefed interval. */
  readonly schedule?: IntervalScheduler;
  readonly events?: EventLookup;
  /**
   * The worker's drain, composed into every run it starts: aborted with a `JobDrainedError` at
   * the drain's cut-off — near the deadline, never at SIGTERM (`worker-drain-cutoff.ts`) — so a
   * body still running then hears it on `ctx.signal`, the one seam it already reads.
   */
  readonly drain?: AbortSignal;
  /** Why this run may not start — handed to `executeJob`, which fails the attempt with it. */
  readonly refusal?: unknown;
}

/** A name this deploy does not know, parked rather than failed — almost always a deploy skew. */
function unknownJob(claimed: ClaimedJob): JobExecution {
  return {
    outcome: 'suspended',
    jobId: claimed.id,
    job: claimed.name,
    attempt: claimed.attempt,
    durationMs: 0,
    error: `no job registered as "${claimed.name}"`,
    steps: [],
    replayed: [],
  };
}

/**
 * The driver `executeJob` settles through, with the lease's heartbeat stopped the moment a settle
 * is SENT. `ack` / `nack` move the row out of `running`, and `executeJob` still has work after
 * them — the `onSettled` hook (an app's settle sink, seconds of its own writes) and the step
 * listing — before the `finally` below stops the heartbeat. A renewal in that window matched no
 * row and was reported as a lease lost under a job that had finished: `jobs.lease.lost` at error,
 * `job_leases_lost_total` counted, and the hook's `ctx.signal` aborted under it. Stopped before the
 * statement, a renewal already on the wire still lands on `heartbeat.ts`'s stopped flag. A settle
 * that rejects leaves the lease to lapse — what `execute.ts` already says it wants then.
 */
function settlingStops(driver: JobDriver, stop: () => void): JobDriver {
  return {
    ...driver,
    ack: (jobId, by) => {
      stop();
      return driver.ack(jobId, by);
    },
    nack: (jobId, nackOptions) => {
      stop();
      return driver.nack(jobId, nackOptions);
    },
  };
}

/** The outcomes that failed the attempt — `suspended` and `interrupted` are not the body's fault. */
const FAILED_OUTCOMES: ReadonlySet<JobExecution['outcome']> = new Set([
  'retried',
  'dead-lettered',
  'dropped',
  'refused',
]);

const failureOf = (execution: JobExecution): { readonly error: unknown } | undefined =>
  FAILED_OUTCOMES.has(execution.outcome) && !stoppedUnder(execution)
    ? { error: execution.error ?? execution.outcome }
    : undefined;

/** `job.perform` on the bus: every attempt that ran, sampled or not, failed or not. */
function performed(
  claimed: ClaimedJob,
  startedAt: number,
  failure: { readonly error: unknown } | undefined,
): void {
  if (!subscribed('job.perform')) return;
  instrument('job.perform', {
    job: claimed.name,
    queue: claimed.queue,
    id: claimed.id,
    attempt: claimed.attempt,
    durationMs: performance.now() - startedAt,
    ...failure,
  });
}

/** Run one claimed job under its lease, its slot and its span, and settle it with the driver. */
export async function runClaimedJob(options: RunClaimedOptions): Promise<JobExecution> {
  const { claimed, driver, fleetSlots, workerId, visibilityTimeoutMs } = options;
  const handle = getJob(claimed.name);
  if (handle === undefined) {
    // Park it, do not burn attempts: the job may well be registered by the pod next to this one.
    // A genuine park — no worker in this deploy can run it — so it leaves the ready bucket, unlike
    // a limiter shed, which is a job this fleet will pick up on its next pass.
    await driver.nack(claimed.id, {
      ...claimOf(claimed),
      delayMs: 30_000,
      error: `no job registered as "${claimed.name}"`,
      countsAsAttempt: false,
      unstarted: true,
      park: true,
    });
    return unknownJob(claimed);
  }

  // A throw from the wiring below means the body never started, so the row goes BACK exactly as a
  // shed returns one — uncounted, no `lastError` — before the throw reaches the round. Rethrowing
  // alone left it `running` until the lease lapsed, an attempt spent on nothing; on the final
  // attempt the claim then dead-letters a job whose body never ran. Once `executeJob` is entered
  // the attempt is real and settles itself, so `started` is set at that door and nowhere else.
  let started = false;
  const handedBack = async (error: unknown): Promise<never> => {
    if (!started) {
      await handBack(driver, [claimed], {
        delayMs: options.pollIntervalMs,
        workerId,
        unstarted: true,
      });
    }
    throw error;
  };

  // Read BEFORE the timers start. `context()` is the app's own function and it can throw; started
  // first, a heartbeat interval and a slot renewal were left running for a job that never ran,
  // with nothing left holding a reference to stop them.
  let base: Ctx;
  try {
    base = options.context();
  } catch (error) {
    return handedBack(error);
  }

  // The lease, kept alive and NOT kept quiet: a renewal that stops landing means the queue hands
  // this job to another worker while this one is still running it, and `.catch(() => undefined)`
  // made that — the one failure a queue cannot recover from on its own — indistinguishable from a
  // healthy run.
  const heartbeat = startLeaseHeartbeat({
    driver,
    claimed,
    visibilityTimeoutMs,
    intervalMs: options.heartbeatIntervalMs,
    workerId,
    ...(options.claimedAt === undefined ? {} : { claimedAt: options.claimedAt }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
  });

  // Everything from here on is INSIDE the `finally`, because the heartbeat is now running.
  // `createRunSignal` and `fleetSlots.startRenewal` are ordinary calls — the second is an injected
  // seam whose production implementation reaches a lease store — and a throw from either used to
  // land outside the `try`, leaving an interval renewing the lease of a job that never ran with
  // nothing holding a reference to stop it. The same defect `context()` was moved ABOVE the
  // heartbeat for; the acquisitions after it need the `finally` rather than a reordering, since
  // each one depends on the last. `undefined` is "never taken", and both handbacks are idempotent.
  let runSignal: RunSignal | undefined;
  let stopSlotRenewal: (() => void) | undefined;
  let startedAt = 0;
  let reported = false;

  try {
    // The caller's context plus this lease's cancellation, so a job cancelled from outside — or
    // one this worker lost the lease on — stops at the next renewal. `steps.ts` refuses every write
    // past the signal, which is what unwinds a body that never reads it. Composed through a
    // controller this worker owns rather than `AbortSignal.any`, for two reasons: it is handed BACK
    // when the run settles (an app whose `context()` carries a process-lifetime signal was
    // accumulating one composite per job), and the worker can abort it itself — which is the only
    // way a fleet slot taken by somebody else reaches the body running under it. The worker's
    // drain is the third source: its cut-off reaches the body through the same signal, with the
    // `X_DRAINING` reason `executeJob` reads to hand the attempt back uncounted.
    runSignal = createRunSignal([base.signal, heartbeat.signal, options.drain]);
    const signal = runSignal;
    const ctx: Ctx = { ...base, signal: signal.signal };

    // The fleet slot this job already holds, kept alive for as long as the lease is and stopped in
    // the same `finally`: one clock for "this worker still owns the job" and "this worker still
    // owns the slot" is one fewer way for them to disagree. A renewal answering "not yours" means
    // another worker is already running this job under a cap of one, so it CANCELS — discarding
    // that boolean made `job.concurrency` a number the framework prints and does not hold.
    stopSlotRenewal = fleetSlots.startRenewal(claimed.id, (slot) => {
      signal.abort(new JobSlotLostError({ job: claimed.name, jobId: claimed.id, slot: slot.slot }));
    });

    // The job's CONSUMER span is a child of the enqueue's producer span (itself a child of the
    // request that queued it) when the row carries a trace. That link is what `04-jobs.md`
    // promised: without it a checkout's `chargeCard` opens a fresh root two seconds later.
    const parent = parseTraceparent(claimed.traceparent);
    const run =
      claimed.steps === undefined
        ? {
            ...claimed,
            steps: await takenOverSteps(driver, claimed, {
              patienceMs: visibilityTimeoutMs,
              signal: signal.signal,
            }),
          }
        : claimed;
    // Admitted after its whole window: the queue may have handed the row on, so the body never
    // starts here — thrown before `started`, the row goes back if it is still this claim's.
    if (heartbeat.lost()) throw heartbeat.signal.reason;

    const execution = await withSpan(
      `job.${handle.name}`,
      () => {
        started = true;
        startedAt = performance.now();
        return executeJob({
          driver: settlingStops(driver, heartbeat.stop),
          claimed: run,
          // `args.lease` is this heartbeat: a body that outruns its renewal timer renews by hand.
          handle: withLease(handle, jobLease(heartbeat)),
          ctx,
          ...(options.clock === undefined ? {} : { clock: options.clock }),
          ...(options.events === undefined ? {} : { events: options.events }),
          ...(options.refusal === undefined ? {} : { refusal: options.refusal }),
        });
      },
      {
        kind: 'consumer',
        ...(parent === undefined ? {} : { parent }),
        attributes: {
          ...messagingAttributes('process', claimed.queue, handle.name),
          [SEMCONV.messagingMessageId]: claimed.id,
          'ultimate.job.attempt': claimed.attempt,
          ...(claimed.enqueuedBy === undefined
            ? {}
            : { 'ultimate.job.enqueued_by': claimed.enqueuedBy }),
        },
      },
    );
    // Marked BEFORE the emit: a strict subscriber's throw lands in the `catch`, which must not
    // report the same attempt twice.
    reported = true;
    performed(claimed, startedAt, failureOf(execution));
    return execution;
  } catch (error) {
    // An attempt whose body started and then threw past `executeJob` is still an attempt.
    if (started && !reported) performed(claimed, startedAt, { error });
    // Stopped BEFORE the row goes back, never after: a renewal landing on a handed-back row
    // answers "not yours", which `heartbeat.ts` reports as a lease lost under a running job.
    // Both are idempotent, so the `finally` repeating them costs nothing.
    stopSlotRenewal?.();
    heartbeat.stop();
    return await handedBack(error);
  } finally {
    stopSlotRenewal?.();
    heartbeat.stop();
    // Nothing of the caller's is held past the run: `dispose` is what makes the composition above
    // reversible, and it is the whole reason this is not `AbortSignal.any`.
    runSignal?.dispose();
  }
}

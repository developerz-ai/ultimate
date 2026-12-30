// In-process driver for `x dev` and tests: same semantics as pg (visibility timeout,
// idempotency dedupe, dead-letter) with zero infrastructure, so a test suite exercises the
// real claim/ack/nack paths rather than a mock that always succeeds.

import type { Clock } from '@ultimat3/core';
import { finiteCount, liveClock } from '@ultimat3/core';
import type { BackfillLedger } from './backfill-ledger';
import { memoryBackfillLedger } from './backfill-ledger';
import { memoryCancel } from './cancel-memory';
import { nowMs } from './clock';
import { nackOutcome, talliedMs } from './counters';
import type {
  AckOptions,
  ClaimedJob,
  ClaimIdentity,
  ClaimOptions,
  EnqueueRequest,
  EnqueueResult,
  HeartbeatOptions,
  JobDriver,
  JobRecord,
  NackOptions,
  QueueDemand,
  QueueStats,
} from './driver';
import {
  assertClaimBounds,
  assertClaimQueues,
  assertEnqueueMany,
  claimDueIn,
  JOB_EXPIRED,
  LEASE_LAPSED_FINAL_ATTEMPT,
  LIVE_STATES,
  nackState,
  nackUnstarted,
  REQUEUEABLE_STATES,
  STATS_STATES,
} from './driver';
import { memoryEnqueue } from './driver-memory-enqueue';
import { memoryOperator } from './driver-memory-operator';
import { memorySettleDebt } from './driver-memory-settle';
import { signalEnqueued } from './enqueue-signal';
import { LeaseLostError } from './errors';
import { JobNotFoundError, JobNotRequeueableError, requeueKeyTaken } from './errors-requeue';
import { UNWINDING_STEP } from './errors-saga';
import type { JobIntrospection } from './introspection';
import { MAX_ERROR_STACK_LENGTH } from './introspection';
import { memoryTenantJobs } from './job-status-memory';
import { memoryTally } from './job-tally';
import type { LeaseStore } from './leases';
import { memoryLeaseStore } from './leases';
import { droppedOnRequeue } from './requeue-steps';
import { isFinalAttempt } from './retry';
import type { StepStore } from './steps';
import { memoryStepStore } from './steps-memory';

export interface MemoryJobDriverOptions {
  readonly clock?: Clock;
  readonly steps?: StepStore;
  /** Injectable for the same reason `steps` is: two drivers in one test sharing one ledger. */
  readonly backfills?: BackfillLedger;
  /** Injectable so two drivers in one test can share one set of fleet slots. */
  readonly leases?: LeaseStore;
}

/**
 * The in-memory driver's own type: `JobDriver` with `close` REQUIRED.
 *
 * `JobDriver.close` is optional because a driver may hold nothing to release. This one always
 * does — it clears the job map — and every wrapper in the test suite delegates through
 * `base.close()`. Declaring it here is what makes that delegation a CHECKED call: against a plain
 * `JobDriver` the only way to write it is `base.close?.()`, which a driver that quietly stopped
 * shipping a `close` would satisfy in silence.
 */
export type MemoryJobDriver = JobDriver & { close(): Promise<void> };

export function memoryJobDriver(options: MemoryJobDriverOptions = {}): MemoryJobDriver {
  const clock = options.clock ?? liveClock;
  const stepStore = options.steps ?? memoryStepStore();
  // `SQL_STEP_PUT`'s fence: a write made under a claim lands only while that claim holds the row.
  const steps: StepStore = {
    ...stepStore,
    put(record, by) {
      const row = by === undefined ? undefined : jobs.get(by.jobId);
      if (
        by !== undefined &&
        !(row?.state === 'running' && row.claimedBy === by.workerId && row.claim === by.claim)
      ) {
        return Promise.reject(new LeaseLostError({ job: by.job, jobId: by.jobId }));
      }
      return stepStore.put(record, by);
    },
  };
  const backfills = options.backfills ?? memoryBackfillLedger(clock);
  const leases = options.leases ?? memoryLeaseStore(options.clock === undefined ? {} : { clock });
  const jobs = new Map<string, JobRecord>();
  const settleDebt = memorySettleDebt(jobs, clock);

  // Keyed by NAME, TENANT and key, exactly as `x_jobs_name_tenant_idempotency_live_idx` is. A
  // global key namespace let two unrelated jobs that derived the same natural key dedupe against
  // each other: the second enqueue returned the first's id and its work never ran. A tenant-blind
  // one did the same ACROSS tenants, where the id handed back belongs to somebody else and is
  // valid on every id-addressed surface. `?? ''` mirrors the index's `coalesce`, so all tenantless
  // rows share one namespace rather than each becoming its own.
  const liveByKey = (name: string, key: string, tenantId?: string): JobRecord | undefined => {
    for (const record of jobs.values()) {
      if (
        record.name === name &&
        record.idempotencyKey === key &&
        (record.tenantId ?? '') === (tenantId ?? '') &&
        LIVE_STATES.has(record.state)
      ) {
        return record;
      }
    }
    return undefined;
  };

  const enqueuing = memoryEnqueue({ jobs, clock, liveByKey, steps });

  /**
   * Patch a row and stamp `updatedAt`, clearing the lease columns `SQL_ACK`/`SQL_NACK` set to `null`.
   *
   * A settlement RELEASES the claim, and a `Partial<JobRecord>` cannot say so: both fields are
   * optional, so `visibleAt: undefined` would keep the key and `{ ...existing }` keeps the value.
   * Left stamped, a `done` row still named the worker that finished it and carried that attempt's
   * lease deadline — which `x jobs show` prints, and which is the very pair the claim scan's
   * lease-expiry branch reads to decide a row was abandoned.
   */
  const settle = (id: string, patch: Partial<JobRecord>, drop?: 'stack'): void => {
    const existing = jobs.get(id);
    if (existing === undefined) return;
    const { visibleAt: _visibleAt, claimedBy: _claimedBy, ...released } = existing;
    // `drop: 'stack'` is `SQL_NACK`'s `case when $5 is null then last_error_stack else $7 end`
    // with no stack bound: a NEW failure replaces the old one's stack even with nothing — the key
    // is removed, never set to `undefined`, as a null column is absent from a pg record.
    const { lastErrorStack: _stack, ...unstacked } = released;
    jobs.set(id, {
      ...(drop === 'stack' ? unstacked : released),
      ...patch,
      updatedAt: nowMs(clock),
    });
    // An ended row is never claimed again, so its expiry has nothing left to decide.
    if (patch.state !== undefined && !LIVE_STATES.has(patch.state)) enqueuing.forget(id);
  };

  const liveHolder = (record: JobRecord): JobRecord | undefined => {
    const holder = liveByKey(record.name, record.idempotencyKey, record.tenantId);
    return holder === undefined || holder.id === record.id ? undefined : holder;
  };

  /**
   * `SQL_JOB_REQUEUE`'s write: due now, attempts over, the old run's debt and expiry forgotten, and
   * the steps a retry may not replay dropped. `false`, and nothing moved, when the row or its key was
   * taken while its steps were read: from that read to the last write is one turn.
   */
  const requeueRow = async ({ id, runId }: JobRecord, fromStep?: string): Promise<boolean> => {
    const recorded = await steps.list(runId);
    const record = jobs.get(id);
    if (record === undefined || !REQUEUEABLE_STATES.has(record.state)) return false;
    if (liveHolder(record) !== undefined) return false;
    const cancelled = record.state === 'cancelled';
    const dropped = droppedOnRequeue(recorded, { fromStep, cancelled });
    for (const name of dropped) void steps.del(runId, name);
    if (dropped.includes(UNWINDING_STEP)) enqueuing.resumed(id);
    settle(id, { state: 'ready', attempt: 0, runAt: nowMs(clock) });
    enqueuing.forget(id);
    settleDebt.forget(id);
    return true;
  };

  const operator = memoryOperator({
    jobs,
    steps,
    clock,
    requeue: requeueRow,
    liveHolder,
  });

  /** The row, when this worker still holds it `running` — the fence both settles share. */
  const heldBy = (jobId: string, by: ClaimIdentity): JobRecord | undefined => {
    const record = jobs.get(jobId);
    return record?.state === 'running' &&
      record.claimedBy === by.workerId &&
      record.claim === by.claim
      ? record
      : undefined;
  };

  /** The refusals `SQL_JOB_REQUEUE` and `SQL_JOB_LIVE_HOLDER` give, before anything moves. */
  const requeueable = (jobId: string): JobRecord => {
    const record = jobs.get(jobId);
    // The one answer both drivers give an id nobody queued — it was `X_INVARIANT` here.
    if (record === undefined) throw new JobNotFoundError({ jobId, driver: 'memory' });
    if (!REQUEUEABLE_STATES.has(record.state)) {
      throw new JobNotRequeueableError({ jobId, state: record.state });
    }
    const holder = liveHolder(record);
    if (holder !== undefined) throw requeueKeyTaken({ ...record, holderId: holder.id });
    return record;
  };

  const introspect: JobIntrospection = {
    job(jobId) {
      return Promise.resolve(jobs.get(jobId));
    },
    ...operator.members,
    async deadLetters(limit = 100) {
      const rows = [...jobs.values()]
        .filter((record) => record.state === 'dead')
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, finiteCount('the memory driver dead letters', 'limit', limit));
      return rows;
    },
    async requeue(jobId, requeueOptions) {
      const record = requeueable(jobId);
      // Not moved: taken in between, which the second look says — as the pg driver's does.
      if (!(await requeueRow(record, requeueOptions?.fromStep))) requeueable(jobId);
      signalEnqueued(record.queue);
      return jobs.get(jobId) ?? record;
    },
    // LIVE rows only, mirroring `SQL_CANCEL`: a finished one is how the job ended, and stays that. A
    // run that owes an undo is turned round first (`cancel-memory.ts`), and every branch of it is a
    // `settle`, which RELEASES the claim: left stamped, a cancelled row named the worker still
    // holding it and carried that attempt's lease deadline.
    cancel: (jobId, reason) =>
      memoryCancel(
        {
          row: (id) => jobs.get(id),
          settle,
          steps,
          now: () => nowMs(clock),
          stopping: enqueuing.stopping,
          ended: enqueuing.cancelled,
        },
        jobId,
        reason,
      ),
  };

  const driver: MemoryJobDriver = {
    name: 'memory',
    stored: false,
    steps,
    backfills,
    leases,
    settleDebt,
    introspect,
    tenantJobs: memoryTenantJobs(introspect),
    tally: (ids) => Promise.resolve(memoryTally((id) => jobs.get(id), ids)),
    wake(queue) {
      signalEnqueued(queue);
      return Promise.resolve();
    },

    // `driver-memory-enqueue.ts`: insert, dedupe, `'error'`, `'replace'` and each row's expiry.
    enqueue: enqueuing.enqueue,
    backlog: enqueuing.backlog,
    holds: (name, key, tenantId) => Promise.resolve(liveByKey(name, key, tenantId) !== undefined),
    holderIds: (requests) => Promise.resolve(requests.map((one) => enqueuing.holderId(one))),

    // A loop of this driver's own `enqueue`, which IS its semantics: in order, so a second request
    // under a key the first just took is `deduped`, as one `SQL_ENQUEUE_MANY` statement answers.
    async enqueueMany(requests: readonly EnqueueRequest[]): Promise<readonly EnqueueResult[]> {
      assertEnqueueMany('memory', requests);
      const results: EnqueueResult[] = [];
      for (const request of requests) results.push(await driver.enqueue(request));
      return results;
    },

    // `async`, so an empty queue list REJECTS here exactly as it does on the pg driver: a
    // synchronous throw out of a method typed `Promise<…>` is a different answer to the same
    // question, which is the class of divergence this pair is checked for.
    async claim(claimOptions: ClaimOptions): Promise<readonly ClaimedJob[]> {
      assertClaimQueues('memory', claimOptions);
      assertClaimBounds('memory', claimOptions);
      const at = nowMs(clock);
      const wanted = new Set(claimOptions.queues);
      const open = [...jobs.values()]
        .filter((record) => wanted.has(record.queue))
        // A paused queue is never claimed — `SQL_CLAIM`'s `not exists` over `x_job_pauses`.
        .filter((record) => !operator.isQueuePaused(record.queue));
      const claimable = open
        .filter((record) => {
          if (record.runAt > at) return false;
          if (record.state === 'ready' || record.state === 'delayed') return true;
          if (record.state === 'suspended') return true;
          // Lease expiry: a worker that died without ack releases its job here.
          return record.state === 'running' && (record.visibleAt ?? 0) <= at;
        })
        .sort((a, b) => a.runAt - b.runAt)
        .slice(0, claimOptions.limit);

      const out: ClaimedJob[] = [];
      const buried: JobRecord[] = [];
      // `$6` of the statement: a burial of a hooked job owes its `onSettled`, in the same write.
      const owes = (record: JobRecord) => ({
        owesSettle: claimOptions.settleOwed?.includes(record.name) === true,
      });
      for (const record of claimable) {
        // Past its `expiresAt`, a waiting row is worthless: settled `failed` and reported, never
        // run — `SQL_CLAIM`'s expiry arm, buried beside the exhausted rows below.
        if (enqueuing.expired(record, at)) {
          settle(record.id, { state: 'failed', lastError: JOB_EXPIRED }, 'stack');
          settleDebt.settled(record.id, owes(record), 'failed');
          enqueuing.startNext(record.id);
          operator.counters.add(record.name, 'failed', 0, at);
          const failed = jobs.get(record.id);
          if (failed !== undefined) buried.push(failed);
          continue;
        }
        // `SQL_CLAIM`'s second arm. A `running` row reaches this loop only with a lapsed lease, and
        // one that lapsed on its FINAL attempt has nothing left to be re-delivered for: handing
        // it out was an attempt past `maxAttempts`, every lease, forever — a job that kills its
        // worker took one per visibility timeout and never reached the dead-letter queue.
        if (
          record.state === 'running' &&
          isFinalAttempt({ attempts: record.maxAttempts }, record.attempt)
        ) {
          // `$5` of the statement: a job declaring `retry.deadLetter: false` is dropped.
          const state = claimOptions.dropExhausted?.includes(record.name) ? 'failed' : 'dead';
          settle(record.id, { state, lastError: LEASE_LAPSED_FINAL_ATTEMPT }, 'stack');
          settleDebt.settled(record.id, owes(record), state);
          enqueuing.startNext(record.id);
          operator.counters.add(record.name, state, 0, at);
          const dead = jobs.get(record.id);
          if (dead !== undefined) buried.push(dead);
          continue;
        }
        const claimed: ClaimedJob = {
          ...record,
          state: 'running',
          attempt: record.attempt + 1,
          claimedBy: claimOptions.workerId,
          claim: (record.claim ?? 0) + 1,
          claimedAt: at,
          visibleAt: at + claimOptions.visibilityTimeoutMs,
          updatedAt: at,
        };
        jobs.set(record.id, claimed);
        out.push(claimed);
      }
      if (buried.length > 0) claimOptions.onExhausted?.(buried);
      if (out.length + buried.length === 0) claimOptions.onEmpty?.(claimDueIn(open, at));
      // The run's steps ride the claim, as `SQL_CLAIM`'s lateral hands them over — read only once
      // every row above is taken: an await inside that loop let a concurrent claim take them too.
      return Promise.all(
        out.map(async (claimed) => ({ ...claimed, steps: await steps.list(claimed.runId) })),
      );
    },

    // Both settlements are FENCED on `running` AND on the claimer, as `SQL_ACK`/`SQL_NACK` are: an
    // ack from a worker whose job was cancelled — or whose lease lapsed and whose job another
    // worker re-claimed — would otherwise overwrite a row it no longer owns. The counter moves in
    // the same step as the row, so the two cannot disagree.
    ack(jobId: string, by: AckOptions): Promise<boolean> {
      const record = heldBy(jobId, by);
      if (record === undefined) return Promise.resolve(false);
      settle(jobId, { state: 'done' });
      settleDebt.settled(jobId, by, 'done');
      enqueuing.startNext(jobId);
      operator.counters.add(record.name, 'done', talliedMs(by.durationMs), nowMs(clock));
      return Promise.resolve(true);
    },

    nack(jobId: string, nackOptions: NackOptions): Promise<boolean> {
      const record = heldBy(jobId, nackOptions);
      if (record === undefined) return Promise.resolve(false);
      const at = nowMs(clock);
      const counts = nackOptions.countsAsAttempt !== false;
      const patch: Partial<JobRecord> = {
        // `park`, never `counts`: parking is what leaves the ready bucket, and burning an attempt
        // is a separate fact. A shed sets neither and stays `ready`, which is what it is.
        state: nackState(nackOptions),
        runAt: at + nackOptions.delayMs,
        // A suspension must not burn an attempt, or a 3-day sleep dead-letters the run. Floored
        // where `SQL_NACK` floors it (`greatest(attempt - 1, 0)`): the fence above is what keeps
        // the decrement paired with a claim today, so this is the guard that survives the fence
        // being read as the only one.
        attempt: counts ? record.attempt : Math.max(0, record.attempt - 1),
        ...(nackOptions.error === undefined ? {} : { lastError: nackOptions.error }),
        // The stack belongs to the ERROR beside it, as `SQL_NACK` binds it: no error, no stack.
        ...(nackOptions.error === undefined || nackOptions.stack === undefined
          ? {}
          : { lastErrorStack: nackOptions.stack.slice(0, MAX_ERROR_STACK_LENGTH) }),
      };
      settle(jobId, patch, nackOptions.error === undefined ? undefined : 'stack');
      // `SQL_NACK`'s `expires_at`: spent, unless this claim was given back before any body.
      if (!nackUnstarted(nackOptions)) enqueuing.forget(jobId);
      settleDebt.settled(jobId, nackOptions, nackState(nackOptions));
      if (!LIVE_STATES.has(nackState(nackOptions))) enqueuing.startNext(jobId);
      const outcome = nackOutcome(nackOptions);
      if (outcome !== undefined) {
        operator.counters.add(record.name, outcome, talliedMs(nackOptions.durationMs), at);
      }
      return Promise.resolve(true);
    },

    heartbeat(jobId: string, heartbeatOptions: HeartbeatOptions): Promise<boolean> {
      const record = jobs.get(jobId);
      // The same predicate `SQL_HEARTBEAT` carries. `false` is how an external cancel reaches a
      // job that is already running: the worker's next renewal misses and the attempt is aborted.
      if (
        record === undefined ||
        record.state !== 'running' ||
        (heartbeatOptions.workerId !== undefined &&
          record.claimedBy !== heartbeatOptions.workerId) ||
        (heartbeatOptions.claim !== undefined && record.claim !== heartbeatOptions.claim)
      ) {
        return Promise.resolve(false);
      }
      // The lease moves and nothing else: `SQL_HEARTBEAT` leaves `updated_at` alone (a renewal is
      // not a change, and the column write cost pg its HOT update), so `update` is not used here.
      jobs.set(jobId, {
        ...record,
        visibleAt: nowMs(clock) + heartbeatOptions.visibilityTimeoutMs,
      });
      return Promise.resolve(true);
    },

    stats(): Promise<readonly QueueStats[]> {
      const at = nowMs(clock);
      const byQueue = new Map<string, QueueStats>();
      for (const record of jobs.values()) {
        // A finished row counts toward no bucket, so it does not list its queue either — the
        // `where` `SQL_STATS` reads through `x_jobs_depth_idx`.
        if (!STATS_STATES.has(record.state)) continue;
        const current = byQueue.get(record.queue) ?? {
          queue: record.queue,
          ready: 0,
          delayed: 0,
          running: 0,
          suspended: 0,
          failed: 0,
          dead: 0,
          oldestReadyMs: 0,
        };
        const next = { ...current };
        // Due is due, whatever state the row was WRITTEN in: a job enqueued `delayed` stays
        // `delayed` once its `runAt` passes (the claim scan reads `runAt`, nothing rewrites the
        // state), and counted by state it never reached `ready` or `oldestReadyMs` — the backlog
        // the autoscaler reads. `SQL_STATS` makes the same split.
        const waiting = record.state === 'ready' || record.state === 'delayed';
        if (waiting && record.runAt <= at) {
          next.ready += 1;
          next.oldestReadyMs = Math.max(next.oldestReadyMs, at - record.runAt);
        } else if (waiting) next.delayed += 1;
        else if (record.state === 'running') next.running += 1;
        else if (record.state === 'suspended') next.suspended += 1;
        else if (record.state === 'failed') next.failed += 1;
        else if (record.state === 'dead') next.dead += 1;
        byQueue.set(record.queue, next);
      }
      // Code units, as `collate "C"` orders them in `SQL_STATS` — never `localeCompare`, which
      // answers by the runtime's locale and so differently from the database on the same names.
      return Promise.resolve(
        [...byQueue.values()].sort((a, b) => (a.queue < b.queue ? -1 : a.queue > b.queue ? 1 : 0)),
      );
    },

    // `SQL_QUEUE_DEMAND` over these rows. A `running` row is never "due": it counts on its claimer.
    demand(): Promise<readonly QueueDemand[]> {
      const at = nowMs(clock);
      const byQueue = new Map<string, number>();
      for (const record of jobs.values()) {
        // Out only while the draining claimer still holds the lease: one lapsed is handed back.
        const held =
          record.state === 'running' &&
          !(operator.isWorkerDraining(record.claimedBy ?? '') && (record.visibleAt ?? 0) > at);
        const due =
          (record.state === 'ready' ||
            record.state === 'delayed' ||
            record.state === 'suspended') &&
          record.runAt <= at &&
          !operator.isQueuePaused(record.queue);
        if (held || due) byQueue.set(record.queue, (byQueue.get(record.queue) ?? 0) + 1);
      }
      return Promise.resolve(
        [...byQueue]
          .map(([queue, demand]) => ({ queue, demand }))
          .sort((a, b) => (a.queue < b.queue ? -1 : a.queue > b.queue ? 1 : 0)),
      );
    },

    close(): Promise<void> {
      jobs.clear();
      return Promise.resolve();
    },
  };
  return driver;
}

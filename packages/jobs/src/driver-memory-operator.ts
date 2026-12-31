// The memory driver's operator surface: paging, bulk, pause, promote, the worker registry,
// progress and counters, over the SAME map the claim loop reads. Apart from `driver-memory.ts`
// because that file is the six-method queue; this is everything `JobIntrospection` added, written
// to answer exactly as the pg statements in `driver-pg-operator-sql.ts` do.

import type { Clock } from '@ultimat3/core';
import { assert, finiteOption } from '@ultimat3/core';
import { nowMs } from './clock';
import type { MemoryCounters } from './counters';
import { memoryCounters } from './counters';
import type { JobRecord } from './driver';
import { REQUEUEABLE_STATES } from './driver';
import { signalEnqueued } from './enqueue-signal';
import { JobNotRemovableError } from './errors-operator';
import type {
  BulkFilter,
  BulkResult,
  JobFilter,
  JobIntrospection,
  PausedName,
  TaskFire,
  WorkerRecord,
} from './introspection';
import {
  MAX_BULK_ROWS,
  MAX_TASK_FIRES,
  MAX_WORKER_IN_FLIGHT,
  PROMOTABLE_STATES,
  pageLimit,
  parseJobCursor,
} from './introspection';
import { assertResolvable, resolvedRecord } from './step-resolve';
import type { StepRecord, StepStore } from './steps';

export interface MemoryQueueState {
  readonly jobs: Map<string, JobRecord>;
  readonly steps: StepStore;
  readonly clock: Clock;
  /** The LIVE row holding this record's `(name, tenant, key)`, other than itself. */
  liveHolder(record: JobRecord): JobRecord | undefined;
  /**
   * Make a finished row `ready` again, its claim released, its old run's `onSettled` debt and expiry
   * forgotten and the steps it may not replay dropped — the driver's own requeue write, what
   * `SQL_JOB_REQUEUE` does. `false` when a live row holds its key, or it is finished no more.
   */
  requeue(record: JobRecord): Promise<boolean>;
}

export type MemoryOperatorMembers = Omit<
  JobIntrospection,
  'job' | 'deadLetters' | 'requeue' | 'cancel'
>;

export interface MemoryOperator {
  readonly members: MemoryOperatorMembers;
  readonly counters: MemoryCounters;
  /** The claim scan's question: is this queue held back? */
  isQueuePaused(queue: string): boolean;
  /** Does a live registry row say this worker drains? `SQL_QUEUE_DEMAND`'s `not exists`. */
  isWorkerDraining(workerId: string): boolean;
}

/** Newest first by `(createdAt, id)` — the keyset `SQL_JOB_LIST` orders and seeks by. */
const newestFirst = (a: JobRecord, b: JobRecord): number =>
  b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

const inBulk = (record: JobRecord, filter: BulkFilter): boolean =>
  record.state === filter.state &&
  (filter.queue === undefined || record.queue === filter.queue) &&
  (filter.name === undefined || record.name === filter.name) &&
  (filter.tenantId === undefined || record.tenantId === filter.tenantId);

type Keyset = Pick<JobRecord, 'createdAt' | 'id'>;

/** `a` strictly newer than `b` by `(createdAt, id)`, in the keyset's own order. */
const newerThan = (a: Keyset, b: Keyset): boolean =>
  a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.id > b.id);

const byName = (a: PausedName, b: PausedName): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

function pauseSet(clock: Clock): {
  pause(name: string): void;
  resume(name: string): void;
  has(name: string): boolean;
  list(): readonly PausedName[];
} {
  const paused = new Map<string, number>();
  return {
    // The FIRST pause is the one recorded, as `on conflict do nothing` keeps it in pg.
    pause: (name) => {
      if (!paused.has(name)) paused.set(name, nowMs(clock));
    },
    resume: (name) => {
      paused.delete(name);
    },
    has: (name) => paused.has(name),
    list: () => [...paused].map(([name, pausedAt]) => ({ name, pausedAt })).sort(byName),
  };
}

export function memoryOperator(state: MemoryQueueState): MemoryOperator {
  const { jobs, clock } = state;
  const counters = memoryCounters();
  const queues = pauseSet(clock);
  const tasks = pauseSet(clock);
  const workers = new Map<string, WorkerRecord & { readonly expiresAt: number }>();
  const fires = new Map<string, TaskFire>();

  // `eligible` is the verb's own predicate, applied BEFORE the bound as the pg statement's `where`
  // is applied before its `limit`: rows the verb would skip never spend the bound.
  const bulk = async (
    filter: BulkFilter,
    apply: (record: JobRecord) => Promise<boolean> | boolean,
    eligible: (record: JobRecord) => boolean = () => true,
  ): Promise<BulkResult> => {
    let affected = 0;
    const matching = [...jobs.values()].filter(
      (record) => inBulk(record, filter) && eligible(record),
    );
    for (const record of matching.sort(newestFirst).reverse().slice(0, MAX_BULK_ROWS)) {
      if (await apply(record)) affected += 1;
    }
    const remaining = [...jobs.values()].filter((record) => inBulk(record, filter)).length;
    return { affected, remaining };
  };

  const members: MemoryOperatorMembers = {
    // `async`, so a refused bound REJECTS here exactly as it does on the pg driver.
    async list(filter: JobFilter = {}) {
      const limit = pageLimit('the memory driver list', filter.limit);
      assert(
        filter.after === undefined || filter.before === undefined,
        'list was asked for a page both after and before a cursor',
        'pass one of after: jobCursor(lastRow) or before: jobCursor(firstRow)',
      );
      const after =
        filter.after === undefined
          ? undefined
          : parseJobCursor(filter.after, 'the memory driver list');
      const before =
        filter.before === undefined
          ? undefined
          : parseJobCursor(filter.before, 'the memory driver list', 'before');
      const { idPrefix, createdFrom, createdTo, tenantId } = filter;
      const matching = [...jobs.values()]
        .filter((record) => filter.queue === undefined || record.queue === filter.queue)
        .filter((record) => filter.name === undefined || record.name === filter.name)
        .filter((record) => filter.state === undefined || record.state === filter.state)
        .filter((record) => tenantId === undefined || record.tenantId === tenantId)
        .filter((record) => idPrefix === undefined || record.id.startsWith(idPrefix))
        .filter((record) => createdFrom === undefined || record.createdAt >= createdFrom)
        .filter((record) => createdTo === undefined || record.createdAt < createdTo)
        .filter((record) => after === undefined || newerThan(after, record))
        .filter((record) => before === undefined || newerThan(record, before))
        .sort(newestFirst);
      // Backwards: the rows NEAREST the cursor, which are the oldest of the newer ones.
      return before === undefined
        ? matching.slice(0, limit)
        : matching.slice(Math.max(0, matching.length - limit));
    },

    async resolveStep(jobId, step, resolution) {
      const before = jobs.get(jobId);
      const record = before === undefined ? undefined : await state.steps.get(before.runId, step);
      // Read again after the await, as `SQL_STEP_RESOLVE` reads the row it writes under: a claim
      // that landed in between makes the job a worker's.
      const job = jobs.get(jobId);
      assertResolvable('memory', jobId, step, job, record);
      const resolved = resolvedRecord(record as StepRecord, resolution, nowMs(clock));
      await state.steps.put(resolved);
      return resolved;
    },

    async remove(jobId) {
      const record = jobs.get(jobId);
      if (record === undefined) return undefined;
      if (record.state === 'running') throw new JobNotRemovableError({ jobId });
      jobs.delete(jobId);
      await state.steps.clear(record.runId);
      return record;
    },

    async requeueMany(filter) {
      assert(
        REQUEUEABLE_STATES.has(filter.state),
        `requeueMany was asked for ${filter.state} jobs, and only a finished job can be requeued`,
        "pass state: 'dead', 'failed', 'cancelled' or 'done' to requeueMany",
      );
      // A key a live job holds stays where it is — the single requeue's `X_JOB_DUPLICATE`,
      // answered as "not this one" so one conflict does not fail a thousand rows.
      const free = (record: JobRecord): boolean => state.liveHolder(record) === undefined;
      // `SQL_JOB_REQUEUE_MANY`'s candidates: no live holder, and ONE row per idempotency namespace
      // — the oldest — both decided BEFORE the bound. Decided inside `apply`, a held row spent a
      // slot of `MAX_BULK_ROWS` and was then skipped: a thousand held rows ahead of one free row
      // answered `affected: 0` here and `affected: 1` on Postgres.
      const oldest = new Map<string, JobRecord>();
      for (const record of jobs.values()) {
        if (!inBulk(record, filter) || !free(record)) continue;
        const key = JSON.stringify([record.name, record.tenantId ?? '', record.idempotencyKey]);
        const seen = oldest.get(key);
        if (seen === undefined || newerThan(seen, record)) oldest.set(key, record);
      }
      const candidates = new Set([...oldest.values()].map((record) => record.id));
      const result = await bulk(
        filter,
        (record) => state.requeue(record),
        (record) => candidates.has(record.id),
      );
      // The pg driver's `SQL_WAKE`, in-process: an operator's repair starts now.
      if (result.affected > 0) signalEnqueued(filter.queue);
      // What a second call could still move: rows of the filter whose key no live job holds. A
      // row requeued just now holds its key, so its dead siblings left with it.
      const remaining = [...jobs.values()].filter(
        (record) => inBulk(record, filter) && free(record),
      ).length;
      return { affected: result.affected, remaining };
    },

    async promoteMany(filter) {
      assert(
        PROMOTABLE_STATES.has(filter.state),
        `promoteMany was asked for ${filter.state} jobs, and only a job waiting on its run time can be promoted`,
        "pass state: 'delayed' or 'ready' to promoteMany",
      );
      const at = nowMs(clock);
      const result = await bulk(
        filter,
        (record) => {
          jobs.set(record.id, { ...record, state: 'ready', runAt: at, updatedAt: at });
          return true;
        },
        (record) => record.runAt > at,
      );
      if (result.affected > 0) signalEnqueued(filter.queue);
      // Rows of the filter still waiting — a due `ready` row has nothing left to promote.
      const waiting = [...jobs.values()].filter(
        (record) => inBulk(record, filter) && record.runAt > at,
      ).length;
      return { affected: result.affected, remaining: waiting };
    },

    async removeMany(filter) {
      if (filter.state === 'running') throw new JobNotRemovableError({});
      return bulk(filter, async (record) => {
        jobs.delete(record.id);
        await state.steps.clear(record.runId);
        return true;
      });
    },

    promote(jobId) {
      const record = jobs.get(jobId);
      const at = nowMs(clock);
      const waiting =
        record !== undefined &&
        (record.state === 'ready' || record.state === 'delayed') &&
        record.runAt > at;
      if (record === undefined || !waiting) return Promise.resolve(undefined);
      const next: JobRecord = { ...record, state: 'ready', runAt: at, updatedAt: at };
      jobs.set(jobId, next);
      signalEnqueued(next.queue);
      return Promise.resolve(next);
    },

    pauseQueue: (queue) => Promise.resolve(queues.pause(queue)),
    resumeQueue(queue) {
      queues.resume(queue);
      signalEnqueued(queue);
      return Promise.resolve();
    },
    pausedQueues: () => Promise.resolve(queues.list()),
    pauseTask: (task) => Promise.resolve(tasks.pause(task)),
    resumeTask: (task) => Promise.resolve(tasks.resume(task)),
    pausedTasks: () => Promise.resolve(tasks.list()),

    recordTaskFire({ task, occurrenceMs }) {
      fires.set(task, { task, occurrenceMs, firedAt: nowMs(clock) });
      return Promise.resolve();
    },
    taskFires: () =>
      Promise.resolve(
        [...fires.values()]
          // Code units, as `collate "C"` orders them in `SQL_TASK_FIRES`.
          .sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : 0))
          .slice(0, MAX_TASK_FIRES),
      ),

    announceWorker(worker, ttlMs) {
      const at = nowMs(clock);
      // The first draining announce stamps it; later ones keep it — `SQL_WORKER_ANNOUNCE`'s rule.
      const drainingAt =
        worker.draining === true ? (workers.get(worker.id)?.drainingAt ?? at) : undefined;
      const { draining: _draining, ...announced } = worker;
      workers.set(worker.id, {
        ...announced,
        ...(drainingAt === undefined ? {} : { drainingAt }),
        queues: [...worker.queues],
        inFlight: worker.inFlight.slice(0, MAX_WORKER_IN_FLIGHT),
        heartbeatAt: at,
        expiresAt: at + finiteOption('the memory worker registry', 'ttlMs', ttlMs),
      });
      return Promise.resolve();
    },
    renewWorker(workerId, ttlMs) {
      const at = nowMs(clock);
      const worker = workers.get(workerId);
      // `SQL_WORKER_RENEW`'s `expires_at > now()`: a lapsed row is not revived by a narrow beat.
      if (worker === undefined || worker.expiresAt <= at) return Promise.resolve(false);
      const expiresAt = at + finiteOption('the memory worker registry', 'ttlMs', ttlMs);
      workers.set(workerId, { ...worker, heartbeatAt: at, expiresAt });
      return Promise.resolve(true);
    },
    forgetWorker(workerId) {
      workers.delete(workerId);
      return Promise.resolve();
    },
    workers() {
      const at = nowMs(clock);
      // Expired by reading, never by cleanup: a killed worker announces nothing and is gone.
      for (const [id, worker] of workers) if (worker.expiresAt <= at) workers.delete(id);
      return Promise.resolve(
        [...workers.values()]
          .map(({ expiresAt: _expiresAt, ...worker }) => worker)
          .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1)),
      );
    },

    recordProgress(jobId, by, progress) {
      const record = jobs.get(jobId);
      // The settle's fence: progress from a claim the row no longer carries is dropped.
      if (
        record?.state === 'running' &&
        record.claimedBy === by.workerId &&
        record.claim === by.claim
      ) {
        jobs.set(jobId, { ...record, progress });
      }
      return Promise.resolve();
    },

    counters: (query) => Promise.resolve(counters.list(query)),
    countersMany: (query) => Promise.resolve(counters.listMany(query)),
    counterTotals: (sinceMs) => Promise.resolve(counters.totals(sinceMs)),
    rollupCounters: () => Promise.resolve(counters.rollup(nowMs(clock))),
  };

  return {
    members,
    counters,
    isQueuePaused: (queue) => queues.has(queue),
    isWorkerDraining: (workerId) => {
      const worker = workers.get(workerId);
      return worker?.drainingAt !== undefined && worker.expiresAt > nowMs(clock);
    },
  };
}

// The memory driver's enqueue half: insert, dedupe, `onConflict: 'error'` and `'replace'` (fenced
// by request order), each row's `expiresAt`, and the backlog count `maxPending` reads — the
// enqueue statements, the claim's expiry arm and `SQL_BACKLOG` over a `Map`.

import type { Clock } from '@ultimat3/core';
import { finiteCount, uuidV7 } from '@ultimat3/core';
import { nowMs } from './clock';
import type { EnqueueRequest, EnqueueResult, JobDriver, JobRecord } from './driver';
import { assertEnqueueMany, DEFAULT_QUEUE } from './driver';
import { signalEnqueued } from './enqueue-signal';
import { JobDuplicateError, LeaseLostError } from './errors';
import { UNWINDING_STEP } from './errors-saga';
import type { StepFence, StepStore } from './steps';

export interface MemoryEnqueueSeams {
  readonly jobs: Map<string, JobRecord>;
  readonly clock: Clock;
  readonly liveByKey: (name: string, key: string, tenantId?: string) => JobRecord | undefined;
  readonly steps: Pick<StepStore, 'get' | 'put'>;
  /** Whether that claim still has its row. */
  readonly held: (by: StepFence) => boolean;
}

export interface MemoryEnqueue {
  enqueue(request: EnqueueRequest): Promise<EnqueueResult>;
  enqueueMany: JobDriver['enqueueMany'];
  /** `JobDriver.holderIds`, for one request: past a run a cancel is undoing, what waits behind it. */
  holderId(request: EnqueueRequest): string | undefined;
  /** `JobDriver.behind`. */
  behind(name: string, ids: readonly string[]): readonly string[];
  /** True when the claim must settle `record` as expired rather than hand it out (and forgets it). */
  expired(record: JobRecord, at: number): boolean;
  /** Drop `id`'s expiry: the row ended, a body started it, or `x jobs retry` made it new work. */
  forget(id: string): void;
  /** A settle or a burial just ENDED `id`: start what waits on its run (`startNextRun`). */
  startNext(id: string): void;
  /**
   * A cancel met `id`'s run undoing itself, or turned it round: what waited on it is stopped, and an
   * enqueue of its key from here on runs after it (`SQL_ENQUEUE_AFTER_CANCEL`). Said again, nothing.
   */
  stopping(id: string): void;
  /** `id` just ended `cancelled`: only a run the cancel turned round starts what waited on it. */
  cancelled(id: string): void;
  /** `x jobs retry` dropped the mark the cancel left: the run stands for its key again. */
  resumed(id: string): void;
  backlog(queue: string, cap: number): Promise<number>;
}

/** The idempotency namespace `x_jobs_name_tenant_idempotency_live_idx` keys: name, tenant, key. */
const sameKey = (row: JobRecord, request: EnqueueRequest): boolean =>
  row.name === request.name &&
  row.idempotencyKey === request.idempotencyKey &&
  (row.tenantId ?? '') === (request.tenantId ?? '');

/** Through JSON, exactly as the pg driver binds it (`JSON.stringify(request.input ?? null)`). */
const stored = (input: unknown): unknown => JSON.parse(JSON.stringify(input ?? null)) as unknown;

/** A request recorded on a run it may not interrupt; `stamp` the newest request whose input it is. */
type Next = EnqueueRequest & {
  readonly id: string;
  readonly runId: string;
  readonly stamp: string;
};

/** Still waiting: the only holder a debounce may move, and the only row an expiry may bury. */
const waiting = (row: JobRecord): boolean => row.state === 'ready' || row.state === 'delayed';

export function memoryEnqueue(seams: MemoryEnqueueSeams): MemoryEnqueue {
  const { jobs, clock, liveByKey, steps } = seams;
  // A side table, as `expires_at` is a column no `JobRecord` reader needs: id → epoch ms.
  const expiries = new Map<string, number>();
  // `debounced_id`, the same way: row id → the id of the request whose input it holds.
  const stamps = new Map<string, string>();

  // `NEXT_RUN_STEP`: row id → the edit that runs once this row's run has ended.
  const nexts = new Map<string, Next>();
  // The rows whose run a cancel turned round: `unwinding`'s mark, read without a turn of the loop.
  const stops = new Set<string>();

  /** `x_jobs_debounced_idx`'s read: a row of `request`'s key holding input no older than `id`. */
  const newer = (request: EnqueueRequest, id: string): JobRecord | undefined => {
    let found: JobRecord | undefined;
    let best = '';
    for (const [rowId, stamp] of stamps) {
      const row = jobs.get(rowId);
      // A row the operator removed takes its stamp with it, as a deleted pg row takes its column.
      if (row === undefined) {
        stamps.delete(rowId);
        nexts.delete(rowId);
        stops.delete(rowId);
        continue;
      }
      if (stamp < id || stamp < best || !sameKey(row, request)) continue;
      // Two rows under one stamp: the run a next one was recorded on, and that next one — the later.
      if (stamp === best && found !== undefined && row.id < found.id) continue;
      found = row;
      best = stamp;
    }
    return found;
  };

  /** Expiry is the latest request's: set by one, cleared by one that names none. */
  const expireAt = (id: string, expiresAt: number | undefined): void => {
    if (expiresAt === undefined) expiries.delete(id);
    else expiries.set(id, expiresAt);
  };

  /** The waiting holder a debounce would start a new run on: only one ever claimed has steps. */
  const startedHolder = (request: EnqueueRequest): JobRecord | undefined => {
    if (request.onConflict !== 'replace' || request.compensates === true) return undefined;
    const holder = liveByKey(request.name, request.idempotencyKey, request.tenantId);
    return holder !== undefined && waiting(holder) && (holder.claim ?? 0) > 0 ? holder : undefined;
  };

  /**
   * `SQL_ENQUEUE_REPLACE`'s write: the last input wins WHOLE. A holder ever claimed starts a new
   * run with it, under the request's own `id` (`EnqueueRequest.runId`), since the old run's steps were
   * memoised from the input it is losing; one never claimed keeps the run id its first enqueue answered.
   */
  const replaced = (
    holder: JobRecord,
    { request, id }: { readonly request: EnqueueRequest; readonly id: string },
    runAt: number,
    at: number,
  ) => {
    const {
      lastError: _error,
      lastErrorStack: _stack,
      progress: _progress,
      ...kept
    }: JobRecord = holder;
    return {
      ...kept,
      runId: (holder.claim ?? 0) > 0 ? id : holder.runId,
      attempt: 0,
      input: stored(request.input),
      runAt,
      state: runAt > at ? 'delayed' : 'ready',
      updatedAt: at,
    } satisfies JobRecord;
  };

  const insert = (request: EnqueueRequest, id: string, stamp?: string): JobRecord => {
    const at = nowMs(clock);
    const runAt = request.runAt ?? at;
    const record: JobRecord = {
      id,
      name: request.name,
      queue: request.queue || DEFAULT_QUEUE,
      // A live reference kept a `Date`, an `undefined` member and a non-enumerable property the
      // queue in production never stores, so a job that read one passed here and failed there.
      input: stored(request.input),
      idempotencyKey: request.idempotencyKey,
      runId: request.runId ?? uuidV7(),
      attempt: 0,
      maxAttempts: request.maxAttempts,
      state: runAt > at ? 'delayed' : 'ready',
      runAt,
      createdAt: at,
      updatedAt: at,
      ...(request.tenantId === undefined ? {} : { tenantId: request.tenantId }),
      ...(request.traceparent === undefined ? {} : { traceparent: request.traceparent }),
      ...(request.enqueuedBy === undefined ? {} : { enqueuedBy: request.enqueuedBy }),
    };
    jobs.set(record.id, record);
    expireAt(record.id, request.expiresAt);
    if (stamp !== undefined || request.onConflict === 'replace') stamps.set(id, stamp ?? id);
    return record;
  };

  /** `REPLACE_AFTER`'s holder: owed its ending, so the edit is recorded on it and it stays as it is. */
  const waitsFor = (request: EnqueueRequest, holder: JobRecord): boolean =>
    request.compensates === true &&
    ((waiting(holder) && (holder.claim ?? 0) > 0) || nexts.has(holder.id));

  const duplicateOf = (request: EnqueueRequest, existingId: string) =>
    new JobDuplicateError({
      job: request.name,
      idempotencyKey: request.idempotencyKey,
      existingId,
    });

  /** `SQL_ENQUEUE_AFTER_CANCEL`: `request` runs once `holder`, which a cancel is undoing, has ended. */
  const afterCancel = (request: EnqueueRequest, id: string, holder: JobRecord): EnqueueResult => {
    const waits = nexts.get(holder.id);
    // Published again after the cancel that dropped it: that cancel stands.
    if (waits === undefined && stamps.get(holder.id) === id) {
      return { id: holder.id, runId: holder.runId, deduped: true };
    }
    if (waits !== undefined && request.onConflict !== 'replace') {
      if (request.onConflict === 'error' && waits.id !== id) throw duplicateOf(request, waits.id);
      return { id: waits.id, runId: waits.runId, deduped: true };
    }
    const next: Next = {
      ...request,
      id: waits?.id ?? id,
      runId: waits?.runId ?? id,
      stamp: id,
      runAt: request.runAt ?? nowMs(clock),
      input: stored(request.input),
    };
    nexts.set(holder.id, next);
    const stamp = stamps.get(holder.id);
    stamps.set(holder.id, stamp !== undefined && stamp > id ? stamp : id);
    return { id: next.id, runId: next.runId, deduped: next.id !== id };
  };

  const startNext = (id: string): void => {
    const next = nexts.get(id);
    if (next === undefined) return;
    nexts.delete(id);
    // `startNextRun`'s `not exists`: `id` was cancelled and retried, and newer input ran between.
    if (next.onConflict === 'replace') {
      const latest = newer(next, next.stamp);
      if (latest !== undefined && latest.id !== id && (stamps.get(latest.id) ?? '') > next.stamp) {
        return;
      }
    }
    signalEnqueued(insert(next, next.id, next.stamp).queue);
  };

  /**
   * An enqueue, in the turn it is called in: nothing is awaited between its first read and its write.
   * `unwinding`: the run a debounce may not touch, because it is undoing itself.
   */
  const land = (request: EnqueueRequest, id: string, unwinding?: string): EnqueueResult => {
    // A caller-allocated id that already names a row is that row's publish, repeated: the same
    // job, whatever state it has reached — `SQL_ENQUEUE`'s `not exists` is the pg half.
    const published = request.id === undefined ? undefined : jobs.get(request.id);
    if (published !== undefined) {
      return { id: published.id, runId: published.runId, deduped: true };
    }
    const replace = request.onConflict === 'replace';
    // `SQL_ENQUEUE_REPLACE`'s `newer`: this request's input, or a newer one, already landed.
    const superseded = replace ? newer(request, id) : undefined;
    if (superseded !== undefined) {
      return { id: superseded.id, runId: superseded.runId, deduped: true };
    }
    const at = nowMs(clock);
    const runAt = request.runAt ?? at;
    const existing = liveByKey(request.name, request.idempotencyKey, request.tenantId);
    if (existing !== undefined) {
      if (stops.has(existing.id)) return afterCancel(request, id, existing);
      if (request.onConflict === 'error') throw duplicateOf(request, existing.id);
      // Debounce: a holder still waiting takes the newer input, run time and expiry; a running
      // or suspended one is past replacing, and so is one unwinding or one holding a newer
      // request's input — `SQL_ENQUEUE_REPLACE`'s `do update ... where`.
      const newest = replace && (stamps.get(existing.id) ?? existing.id) < id;
      if (newest && waitsFor(request, existing)) {
        nexts.set(existing.id, {
          ...request,
          id,
          runId: id,
          stamp: id,
          runAt,
          input: stored(request.input),
        });
        stamps.set(existing.id, id);
      } else if (newest && waiting(existing) && existing.runId !== unwinding) {
        const next = replaced(existing, { request, id }, runAt, at);
        jobs.set(existing.id, next);
        stamps.set(existing.id, id);
        expireAt(existing.id, request.expiresAt);
        return { id: next.id, runId: next.runId, deduped: true };
      }
      return { id: existing.id, runId: existing.runId, deduped: true };
    }

    const record = insert(request, id);
    return { id: record.id, runId: record.runId, deduped: false };
  };

  const enqueuing: MemoryEnqueue = {
    holderId(request) {
      if (request.id !== undefined && jobs.has(request.id)) return request.id;
      const holder = liveByKey(request.name, request.idempotencyKey, request.tenantId);
      if (holder === undefined) return undefined;
      return stops.has(holder.id) ? nexts.get(holder.id)?.id : holder.id;
    },

    behind(name, ids) {
      const waits = new Set(
        [...nexts].flatMap(([row, next]) => (jobs.get(row)?.name === name ? [next.id] : [])),
      );
      return ids.filter((id) => waits.has(id));
    },

    // `async` so `onConflict: 'error'` REJECTS here exactly as the pg driver's does.
    async enqueue(request) {
      // Minted HERE, before any read, as the pg driver binds `$1`: the debounce fence's stamp.
      const id = request.id ?? uuidV7();
      // `SQL_ENQUEUE_REPLACE`'s step probe, and the one await of an enqueue: in front of everything `land`
      // reads, so no claim can take a holder already judged waiting. Every other enqueue never yields.
      const started = startedHolder(request);
      const unwinding =
        started !== undefined && (await steps.get(started.runId, UNWINDING_STEP)) !== undefined
          ? started.runId
          : undefined;
      return land(request, id, unwinding);
    },

    // One turn for the batch, as it is one statement or one script elsewhere: in order, so a second request
    // under a key the first just took is `deduped`. None of them debounces (`assertEnqueueMany`), so there
    // is no step to ask for. Awaited one by one, a claim that went in between left jobs without their step.
    async enqueueMany(requests, along) {
      assertEnqueueMany('memory', requests);
      if (requests.length === 0) return [];
      if (along !== undefined && !seams.held(along.by)) {
        throw new LeaseLostError({ job: along.by.job, jobId: along.by.jobId });
      }
      const results = requests.map((request) => land(request, request.id ?? uuidV7()));
      if (along !== undefined && results.every((result) => !result.deduped)) {
        // Not under the claim again: it held when the rows went in, and they are in.
        await steps.put(along.step);
        along.recorded();
      }
      return results;
    },

    expired(record, at) {
      const until = expiries.get(record.id);
      if (until === undefined || until > at) return false;
      // Never a run a body started (`SQL_CLAIM`): the nack that handed it back forgot the expiry.
      // No step probe here — that arm is for rows an older worker left, and this store has none.
      if (!waiting(record) || record.attempt !== 0) return false;
      expiries.delete(record.id);
      return true;
    },

    forget(id) {
      expiries.delete(id);
    },

    startNext,

    stopping(id) {
      if (stops.has(id)) return;
      stops.add(id);
      nexts.delete(id);
      expiries.delete(id);
    },

    cancelled(id) {
      if (stops.has(id)) startNext(id);
    },

    resumed(id) {
      stops.delete(id);
    },

    backlog(queue, cap) {
      const limit = finiteCount('the memory driver backlog', 'cap', cap);
      let count = 0;
      for (const record of jobs.values()) {
        if (count >= limit) break;
        if (record.queue === queue && waiting(record)) count += 1;
      }
      return Promise.resolve(count);
    },
  };
  return enqueuing;
}

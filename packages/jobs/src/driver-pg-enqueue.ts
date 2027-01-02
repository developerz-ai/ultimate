// The Postgres driver's `enqueue`: the insert, and who answers for a request it did not add. Split from
// `driver-pg.ts` at that file's size ceiling. Its statements: `driver-pg-enqueue-sql.ts`.

import type { Clock, PgExecutor } from '@ultimat3/core';
import { renderCauseValue, uuidV7 } from '@ultimat3/core';
import { nowMs } from './clock';
import type { EnqueueRequest, EnqueueResult } from './driver';
import { DEFAULT_QUEUE } from './driver';
import {
  SQL_ENQUEUE,
  SQL_ENQUEUE_AFTER,
  SQL_ENQUEUE_AFTER_CANCEL,
  SQL_ENQUEUE_AFTER_CANCEL_HELD,
  SQL_ENQUEUE_HELD,
  SQL_ENQUEUE_REPLACE,
} from './driver-pg-enqueue-sql';
import { SQL_FIND_LIVE_BY_KEY, SQL_OUTBOX_PUBLISHED_JOB } from './driver-pg-sql';
import { DriverUnavailableError, JobDuplicateError, LeaseLostError } from './errors';
import type { StepFence } from './steps-store';

/** How often `enqueue` sends its insert before it calls a refusal an index fault, not a race. */
const ENQUEUE_ATTEMPTS = 2;

const duplicate = (request: EnqueueRequest, existingId: string): JobDuplicateError =>
  new JobDuplicateError({
    job: request.name,
    idempotencyKey: request.idempotencyKey,
    existingId,
  });

/**
 * `by`: the sender of the batch `request` is one of. Every write is made under its claim, as the batch's
 * own statement is, and a claim that is gone is `X_JOB_LEASE_LOST` with nothing written.
 */
export function pgEnqueue(
  exec: () => PgExecutor,
  clock: Clock,
): (request: EnqueueRequest, by?: StepFence) => Promise<EnqueueResult> {
  return async (request, by) => {
    const runAt = request.runAt ?? nowMs(clock);
    const params = [
      request.id ?? uuidV7(),
      request.name,
      request.queue || DEFAULT_QUEUE,
      JSON.stringify(request.input ?? null),
      request.idempotencyKey,
      request.runId ?? uuidV7(),
      request.maxAttempts,
      runAt,
      request.tenantId ?? null,
      request.traceparent ?? null,
      request.enqueuedBy ?? null,
      request.expiresAt ?? null,
    ];
    // Debounce is its own statement (`driver-pg-enqueue-sql.ts` says why): one either way.
    const debounce = request.compensates === true ? SQL_ENQUEUE_AFTER : SQL_ENQUEUE_REPLACE;
    const plain = by === undefined ? SQL_ENQUEUE : SQL_ENQUEUE_HELD;
    const statement = request.onConflict === 'replace' ? debounce : plain;
    const sender = by === undefined ? [] : [by.jobId, by.workerId, by.claim];
    /** What a write answered. Under a claim that is gone: one row, with no id. */
    const written = <R extends { readonly id: string | null }>([row]: readonly R[]) => {
      if (by !== undefined && row?.id === null) {
        throw new LeaseLostError({ job: by.job, jobId: by.jobId });
      }
      return row;
    };
    // TWICE at most. The insert and the lookup below are two statements, and the live holder
    // of the key can settle between them: the insert met it, the lookup did not. That is a key
    // that just came free, so the insert is sent once more and lands. A second miss is not a
    // race any more — see the refusal.
    for (let attempt = 1; attempt <= ENQUEUE_ATTEMPTS; attempt += 1) {
      const inserted = written(
        await exec().query<{ id: string; run_id: string; replaced: boolean }>(statement, [
          ...params,
          ...sender,
        ]),
      );
      if (inserted !== undefined) {
        return { id: inserted.id, runId: inserted.run_id, deduped: inserted.replaced === true };
      }

      // Nothing inserted under an id the CALLER allocated: the outbox publishing one staged row
      // a second time. The job its first publish made is the answer, whatever state it reached.
      if (request.id !== undefined) {
        const published = await exec().query<{ id: string; run_id: string }>(
          SQL_OUTBOX_PUBLISHED_JOB,
          [request.id],
        );
        const made = published[0];
        if (made !== undefined) return { id: made.id, runId: made.run_id, deduped: true };
      }

      // `do nothing` fired: a live job OF THIS NAME, IN THIS TENANT, already owns this
      // idempotency key. Both are in the lookup because both are in the index — without the
      // name this returned whichever other job derived the same natural key; without the tenant
      // it returned another TENANT's row, so the caller's work silently never ran AND the caller
      // was handed an id it has no right to, on a surface (`cancel`) that takes an id with no
      // tenant predicate.
      const existing = await exec().query<{ id: string; run_id: string; stopping?: boolean }>(
        SQL_FIND_LIVE_BY_KEY,
        [request.name, request.idempotencyKey, request.tenantId ?? null],
      );
      const holder = existing[0];
      // A holder a cancel is undoing stands for the key no longer: this one runs after it.
      if (holder?.stopping === true) {
        const asked = [...params.slice(0, 5), request.onConflict === 'replace', ...params.slice(6)];
        const next = written(
          await exec().query<{ id: string; run_id: string; met: boolean }>(
            by === undefined ? SQL_ENQUEUE_AFTER_CANCEL : SQL_ENQUEUE_AFTER_CANCEL_HELD,
            [...asked, ...sender],
          ),
        );
        if (next === undefined) continue;
        if (next.id === params[0] || request.onConflict !== 'error') {
          return { id: next.id, runId: next.run_id, deduped: next.met };
        }
        throw duplicate(request, next.id);
      }
      if (holder === undefined) continue;
      if (request.onConflict === 'error') throw duplicate(request, holder.id);
      return { id: holder.id, runId: holder.run_id, deduped: true };
    }
    throw new DriverUnavailableError({
      driver: 'pg',
      cause: `enqueue of ${renderCauseValue(request.name)} was rejected ${ENQUEUE_ATTEMPTS} times running and no live row holds its idempotency key either time — one miss is a holder that settled between the insert and the lookup, and is retried; two is an index the lookup does not agree with, and x db migrate reapplies SQL_JOBS_TABLE, whose x_jobs_name_tenant_idempotency_live_idx is what the lookup reads`,
      fix: 'x db migrate',
    });
  };
}

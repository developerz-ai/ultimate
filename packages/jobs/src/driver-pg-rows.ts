// What Postgres hands back, and what the queue speaks in: the row shapes the driver's statements
// return and the one mapping from each onto its wire record. Apart from `driver-pg.ts` because
// decoding a row is not control flow — every number arrives as `number | string` (a bigint is a
// string in every client) and every absent column as `null`, and that translation is its own job.

import { BACKFILL_STATUSES, type BackfillRun, isBackfillStatus } from './backfill-ledger';
import { isJobState, JOB_STATES, type JobRecord, type JobState } from './driver';
import { JobRowStatusUnknownError } from './errors';
import type { JobProgress } from './introspection';
import type { JobStatusRow } from './job-status-port';
import { isStepStatus, STEP_STATUSES, type StepRecord, type StepStatus } from './steps';

export interface StepRow {
  readonly run_id: string;
  readonly name: string;
  readonly status: string;
  readonly output: unknown;
  readonly started_at: number | string;
  readonly completed_at: number | string | null;
  readonly wake_at: number | string | null;
  readonly event: string | null;
  readonly correlation_key: string | null;
  readonly attempts: number;
  readonly error: string | null;
}

export interface BackfillRow {
  readonly run_id: string;
  readonly name: string;
  readonly checksum: string;
  readonly status: string;
  readonly app_version: string;
  readonly rows_processed: number | string;
  readonly last_cursor: string | null;
  readonly started_at: number | string;
  readonly completed_at: number | string | null;
}

export interface JobRow {
  readonly id: string;
  readonly name: string;
  readonly queue: string;
  readonly input: unknown;
  readonly idempotency_key: string;
  readonly run_id: string;
  readonly attempt: number;
  readonly max_attempts: number;
  readonly state: string;
  readonly tenant_id: string | null;
  readonly last_error: string | null;
  readonly claimed_by: string | null;
  /** Absent from a row an older statement projected. */
  readonly claims?: number | string | null;
  readonly run_at: number | string;
  readonly visible_at: number | string | null;
  readonly created_at: number | string;
  readonly updated_at: number | string;
  readonly traceparent?: string | null;
  readonly enqueued_by?: string | null;
  /** `jsonb`: an object from a client with a type map, its text from one without. */
  readonly progress?: unknown;
  readonly last_error_stack?: string | null;
  /** Only `SQL_SETTLE_TAKE_LOST` projects it: the owed completion's result, as JSON text. */
  readonly settle_result?: string | null;
}

/**
 * The one narrowing for all three status columns. `as` is not a check, and these rows cross a
 * process boundary — a queue row was written by whatever build was deployed when the job was
 * enqueued, which on a rolling deploy is not this one. `isBackfillStatus`'s own doc already stated
 * the rule ("Never a cast — the list decides") and this file was the caller ignoring it.
 */
const statusIn = <T extends string>(
  known: readonly T[],
  is: (value: string) => value is T,
  input: { table: string; column: string; value: string },
): T => {
  if (is(input.value)) return input.value;
  throw new JobRowStatusUnknownError({ ...input, known });
};

export const num = (value: number | string | null | undefined): number =>
  value === null || value === undefined ? 0 : Number(value);

const optionalNum = (value: number | string | null | undefined): number | undefined =>
  value === null || value === undefined ? undefined : Number(value);

export function toJobRecord(row: JobRow): JobRecord {
  const visibleAt = optionalNum(row.visible_at);
  return {
    id: row.id,
    name: row.name,
    queue: row.queue,
    input: row.input,
    idempotencyKey: row.idempotency_key,
    runId: row.run_id,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    state: statusIn<JobState>(JOB_STATES, isJobState, {
      table: 'x_jobs',
      column: 'state',
      value: row.state,
    }),
    runAt: num(row.run_at),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
    ...(row.tenant_id === null ? {} : { tenantId: row.tenant_id }),
    ...(row.last_error === null ? {} : { lastError: row.last_error }),
    ...(row.claimed_by === null ? {} : { claimedBy: row.claimed_by }),
    ...(num(row.claims ?? 0) > 0 ? { claim: num(row.claims ?? 0) } : {}),
    ...(visibleAt === undefined ? {} : { visibleAt }),
    ...(row.traceparent === null || row.traceparent === undefined
      ? {}
      : { traceparent: row.traceparent }),
    ...(row.enqueued_by === null || row.enqueued_by === undefined
      ? {}
      : { enqueuedBy: row.enqueued_by }),
    ...(row.last_error_stack === null || row.last_error_stack === undefined
      ? {}
      : { lastErrorStack: row.last_error_stack }),
    ...(row.settle_result === null || row.settle_result === undefined
      ? {}
      : { settleResult: row.settle_result }),
    ...progressOf(row.progress),
  };
}

/** The columns a tenant fence reads (`job-status-pg.ts`) — `JobStatusRow`'s, and no others. */
export type JobStatusPgRow = Pick<
  JobRow,
  'id' | 'name' | 'attempt' | 'max_attempts' | 'state' | 'run_at' | 'created_at' | 'updated_at'
> & { readonly progress?: unknown };

export function toJobStatusRow(row: JobStatusPgRow): JobStatusRow {
  return {
    id: row.id,
    name: row.name,
    state: statusIn<JobState>(JOB_STATES, isJobState, {
      table: 'x_jobs',
      column: 'state',
      value: row.state,
    }),
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    runAt: num(row.run_at),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
    ...progressOf(row.progress),
  };
}

/**
 * The `progress` column, or nothing. Total: the value was written by `recordProgress` in whatever
 * build was deployed then, and a row that carries something else has no progress, not a throw.
 */
function progressOf(raw: unknown): { readonly progress?: JobProgress } {
  const value: unknown = typeof raw === 'string' ? parseJson(raw) : raw;
  if (typeof value !== 'object' || value === null) return {};
  const { done, total, note, at } = value as Readonly<Record<string, unknown>>;
  if (typeof done !== 'number' || typeof total !== 'number' || typeof at !== 'number') return {};
  return { progress: { done, total, at, ...(typeof note === 'string' ? { note } : {}) } };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function toStepRecord(row: StepRow): StepRecord {
  const completedAt = optionalNum(row.completed_at);
  const wakeAt = optionalNum(row.wake_at);
  return {
    runId: row.run_id,
    name: row.name,
    status: statusIn<StepStatus>(STEP_STATUSES, isStepStatus, {
      table: 'x_job_steps',
      column: 'status',
      value: row.status,
    }),
    output: row.output,
    startedAt: num(row.started_at),
    attempts: row.attempts,
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(wakeAt === undefined ? {} : { wakeAt }),
    ...(row.event === null ? {} : { event: row.event }),
    ...(row.correlation_key === null ? {} : { correlationKey: row.correlation_key }),
    ...(row.error === null ? {} : { error: row.error }),
  };
}

export function toBackfillRun(row: BackfillRow): BackfillRun {
  const completedAt = optionalNum(row.completed_at);
  return {
    runId: row.run_id,
    name: row.name,
    checksum: row.checksum,
    status: statusIn(BACKFILL_STATUSES, isBackfillStatus, {
      table: 'x_backfills',
      column: 'status',
      value: row.status,
    }),
    appVersion: row.app_version,
    // `rows_processed` is a bigint, which every Postgres client hands back as a string.
    rows: num(row.rows_processed),
    cursor: row.last_cursor,
    startedAt: num(row.started_at),
    ...(completedAt === undefined ? {} : { completedAt }),
  };
}

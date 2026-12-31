// What became of a set of jobs, read off their rows in one question: `JobDriver.tally`, which a batch
// asks until its last job has ended (`job-batch.ts`). The shape every driver answers, and the memory
// driver's answer; Postgres and Redis have theirs in `job-tally-pg.ts` and `job-tally-redis.ts`.

import type { JobRecord } from './driver';
import { LIVE_STATES } from './driver';

/** Most endings one tally names. The counts cover every id; this is what a report or a log reads. */
export const JOB_TALLY_ENDINGS = 50;
/** Most characters of a failure one ending carries: a batch keeps them on its own step record. */
export const JOB_TALLY_ERROR_CHARS = 500;

/** A job that ended without completing. */
export interface JobEnding {
  readonly id: string;
  /** Its `idempotencyKey`: which input it was, in the job's own words. */
  readonly key: string;
  /** `dead` and `failed` failed for good (`failed`: dropped, refused or expired); somebody stopped `cancelled`. */
  readonly state: 'dead' | 'failed' | 'cancelled';
  /** The row's `lastError`, cut at `JOB_TALLY_ERROR_CHARS`. */
  readonly error?: string;
}

export interface JobTally {
  /** Not over yet: waiting, running, parked, or undoing their steps. */
  readonly live: number;
  readonly done: number;
  /** `dead` and `failed` rows. */
  readonly failed: number;
  readonly cancelled: number;
  /** Those of `failed` and `cancelled`, in the order asked, `JOB_TALLY_ENDINGS` at most. */
  readonly endings: readonly JobEnding[];
  /** The ids no row has: not queued yet, or purged or deleted since. */
  readonly missing: readonly string[];
}

/** What a cut through a character leaves at the end, and `jsonb` refuses. */
const HALF_A_PAIR = /[\uD800-\uDBFF]$/;

const isEnding = (state: string): state is JobEnding['state'] =>
  state === 'dead' || state === 'failed' || state === 'cancelled';

/** One row as an ending; `undefined` for a state that is none. */
export function endingOfRow(row: {
  readonly id: string;
  readonly key: string;
  readonly state: string;
  readonly error?: string | null | undefined;
}): JobEnding | undefined {
  if (!isEnding(row.state)) return undefined;
  const { id, key, state, error } = row;
  const said = error === null || error === undefined || error === '' ? undefined : error;
  return {
    ...{ id, key, state },
    ...(said === undefined
      ? {}
      : { error: said.slice(0, JOB_TALLY_ERROR_CHARS).replace(HALF_A_PAIR, '') }),
  };
}

export function memoryTally(
  row: (id: string) => JobRecord | undefined,
  ids: readonly string[],
): JobTally {
  const counts = { live: 0, done: 0, failed: 0, cancelled: 0 };
  const endings: JobEnding[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const job = row(id);
    if (job === undefined) {
      missing.push(id);
      continue;
    }
    if (LIVE_STATES.has(job.state)) counts.live += 1;
    else if (job.state === 'done') counts.done += 1;
    else if (job.state === 'cancelled') counts.cancelled += 1;
    else counts.failed += 1;
    if (endings.length >= JOB_TALLY_ENDINGS) continue;
    const { idempotencyKey: key, state, lastError: error } = job;
    const ending = endingOfRow({ id, key, state, error });
    if (ending !== undefined) endings.push(ending);
  }
  return { ...counts, endings, missing };
}

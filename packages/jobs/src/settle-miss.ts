// A settle that matched no row, named for what it was. Two causes, and only one is worth waking
// anybody for: the row is another worker's now — this job may have run twice — or it was cancelled
// under the attempt, which is the designed way a stop reaches a running job. Told apart by one read
// on that rare branch, as `heartbeat.ts` tells a refused renewal.

import { logger } from '@ultimat3/core';
import { cancelledUnder } from './cancel-end';
import type { ClaimedJob, JobDriver, JobRecord } from './driver';

/** The longest a missed settle waits on the row read that names it. */
export const SETTLE_MISS_READ_MAX_MS = 5_000;

export interface SettleMiss {
  readonly driver: Pick<JobDriver, 'introspect'>;
  readonly claimed: ClaimedJob;
  /** What the settle would have written: `completed`, `retried`, `dead-lettered`, … */
  readonly settling: string;
  readonly maxWaitMs?: number;
}

/** The row, or `undefined` when no driver can read it, the read fails, or it outlasts `ms`. */
async function rowWithin(options: SettleMiss, ms: number): Promise<JobRecord | undefined> {
  const { introspect } = options.driver;
  if (introspect === undefined) return undefined;
  // Called inside the promise: a driver that throws before it answers one is a failed read too.
  const read = Promise.resolve().then(() => introspect.job(options.claimed.id));
  let bound: ReturnType<typeof setTimeout> | undefined;
  const outlasted = new Promise<undefined>((resolve) => {
    bound = setTimeout(resolve, ms, undefined);
  });
  try {
    return await Promise.race([read.catch((): undefined => undefined), outlasted]);
  } finally {
    clearTimeout(bound);
  }
}

/**
 * `jobs.settle.cancelled` at info when the row was cancelled under THIS claim; `jobs.settle.unowned`
 * at warn otherwise. The claim ordinal is the difference: a row whose lease lapsed, went to another
 * worker and was cancelled there reads `cancelled` too, and that attempt did run beside another. A
 * row nobody could read is not assumed cancelled. Never throws: theirs is the verdict.
 */
export async function reportSettleMiss(options: SettleMiss): Promise<void> {
  const { claimed, settling } = options;
  // Screened and not asserted: `setTimeout(fn, NaN)` fires at once, and this reports, never throws.
  const asked = options.maxWaitMs;
  const waitMs = asked !== undefined && Number.isFinite(asked) ? asked : SETTLE_MISS_READ_MAX_MS;
  const row = await rowWithin(options, waitMs);
  const line = {
    job: claimed.name,
    jobId: claimed.id,
    workerId: claimed.claimedBy,
    settling,
  };
  if (cancelledUnder(row, claimed)) {
    // info: a rare outcome — the job was cancelled while it ran, and this is what its body ended as.
    logger.info('jobs.settle.cancelled', line);
    return;
  }
  logger.warn('jobs.settle.unowned', {
    ...line,
    ...(row === undefined ? {} : { state: row.state }),
  });
}

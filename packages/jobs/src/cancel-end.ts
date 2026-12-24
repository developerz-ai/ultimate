// The end of a run that was CANCELLED with something to undo. The cancel could not end the row — its
// compensators had not run — so it turned the run round instead (`cancel-pg.ts`), and the attempt
// that undid the last of it cancels the row again: this time nothing is owed, and it ends.

import type { ClaimedJob, JobDriver, JobRecord } from './driver';

/**
 * Whether the row now reads `cancelled`. Unfenced on the claim, and safe so: every undo of this run
 * is recorded, so whoever holds the row since would end it the same way. The reason is the first
 * cancel's, already on the row.
 */
export async function endCancelled(driver: JobDriver, claimed: ClaimedJob): Promise<boolean> {
  if (driver.introspect?.cancel !== undefined) {
    return (await driver.introspect.cancel(claimed.id))?.state === 'cancelled';
  }
  // A driver with no operator surface was cancelled through the tenant's own (`cancelJobFor`).
  if (driver.tenantJobs === undefined || claimed.tenantId === undefined) return false;
  const query = { jobId: claimed.id, tenantId: claimed.tenantId };
  return (await driver.tenantJobs.cancel(query))?.state === 'cancelled';
}

/**
 * Whether `row` was cancelled under this claim, ended or turned round to undo its steps: back in the
 * queue with the claim's ordinal unmoved, which nothing but a cancel does to a row a worker holds.
 */
export const cancelledUnder = (
  row: Pick<JobRecord, 'state' | 'claim'> | undefined,
  claimed: Pick<ClaimedJob, 'claim'>,
): boolean =>
  row !== undefined &&
  row.claim === claimed.claim &&
  (row.state === 'cancelled' || row.state === 'ready');

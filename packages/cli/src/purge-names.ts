// The names of the retention sweep every boot declares for itself (`runtime-purge.ts`). Apart from
// it so the manifest projection can leave the pair out without loading the stores the sweep empties.

/** The durable queue key. Pinned, like every framework-owned job name — rows carry it. */
export const PURGE_JOB_NAME = 'x.purge';
/** The scheduler's key for the same sweep: `lastFiredAt` and the occurrence lock read it. */
export const PURGE_TASK_NAME = 'x.purge.hourly';

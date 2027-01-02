// What one pass of the ledger's and the inbox's retention sweep takes, for `purgeInBatches` of jobs. One
// delete of everything due holds its locks for as long as that takes, and on a table a window was only now
// set for that is past the worker's statement timeout: it rolled back every hour, and nothing was ever
// deleted.

/** Rows a statement deletes. */
export const PURGE_BATCH = 5_000;
/** Statements a pass sends: a million rows an hour. The next pass goes on where this one stopped. */
export const PURGE_MAX_BATCHES = 200;

export const PURGE_BOUNDS = { batch: PURGE_BATCH, rounds: PURGE_MAX_BATCHES } as const;

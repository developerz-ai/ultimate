// A retention sweep in batches. One delete of everything due holds its locks for as long as that takes,
// and on a table a window was only now set for that is past the worker's statement timeout: it rolled
// back every hour, and nothing was ever deleted.

/** Rows a statement deletes. */
export const PURGE_BATCH = 5_000;
/** Statements a pass sends: a million rows an hour. The next pass goes on where this one stopped. */
export const PURGE_MAX_BATCHES = 200;

/** `sweep` deletes at most `limit` rows and answers how many; run until one is not full. */
export async function purgeInBatches(sweep: (limit: number) => Promise<number>): Promise<number> {
  let removed = 0;
  for (let batch = 0; batch < PURGE_MAX_BATCHES; batch += 1) {
    const rows = await sweep(PURGE_BATCH);
    removed += rows;
    if (rows < PURGE_BATCH) break;
  }
  return removed;
}

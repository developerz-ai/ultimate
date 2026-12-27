// The receipt a `packages` shard leaves beside its parts: the units it ran, or that it ran none because
// the diff is prose. Imports nothing of this repository: a shard with prose alone writes its own before
// anything is installed, where a workspace import is not found. Read by `coverage-receipts.ts`.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';

const SHARD = /^(\d+)\/(\d+)$/;

/** Why a shard measured nothing. Every changed path is prose, which each shard asks for itself. */
export type Skipped = 'prose';

/**
 * What was measured and no more; whose it is, is in the file's name. Written red or green: a unit whose
 * suite failed RAN, and its shard says what was wrong with it. That a shard ended is GitHub's to say.
 */
export const writeReceipt = (
  dir: string,
  shard: string,
  ran: readonly string[],
  skipped?: Skipped,
): Promise<number> => {
  const [, index = '', total = ''] = SHARD.exec(shard.trim()) ?? [];
  const receipt = { ran, ...(skipped === undefined ? {} : { skipped }) };
  return Bun.write(join(dir, `shard-${index}-of-${total}.json`), JSON.stringify(receipt));
};

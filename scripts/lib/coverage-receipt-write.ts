// The receipt a `packages` shard leaves beside its parts: the units it ran, or that it ran none because
// the diff is prose. Imports nothing of this repository: a shard with prose alone writes its own before
// anything is installed, where a workspace import is not found. Read by `coverage-receipts.ts`.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';

const SHARD = /^(\d+)\/(\d+)$/;

/** Why a shard measured nothing. Every changed path is prose, which each shard asks for itself. */
export type Skipped = 'prose';

/**
 * Written red or green: a unit whose suite failed RAN, and its shard says what was wrong with it. A
 * shard that never came this far leaves none, and every unit of it is then on nobody's.
 */
export const writeReceipt = (
  dir: string,
  shard: string,
  ran: readonly string[],
  skipped?: Skipped,
): Promise<number> => {
  const [, index = '', total = ''] = SHARD.exec(shard.trim()) ?? [];
  const receipt = { shard, ran, ...(skipped === undefined ? {} : { skipped }) };
  return Bun.write(join(dir, `shard-${index}-of-${total}.json`), JSON.stringify(receipt));
};

// Which commits a read begun now would hold. The change stream tells of a commit as soon as it is
// written; other sessions see it once its backend has left the transaction, which behind a synchronous
// standby is only after the standby answered. Whoever reads because of a change asks this first.

import { ambientClient, sql, withStatementAttribution } from '@ultimat3/db';

/** Whether a read begun now holds what transaction `txid` committed, as the change stream spells it. */
export interface SeenCommits {
  (txid: string): boolean;
  /** Every transaction numbered before it is over. Absent where the database did not say. */
  readonly from?: bigint;
  /** None numbered from it on had begun. */
  readonly next?: bigint;
}

/**
 * Asks the database this process reads. `undefined` when it has none: then nobody can tell, and there
 * is nothing to wait for. Asked before the read, never in it: what one statement sees, every later
 * one on the primary sees too.
 */
export function commitReader(): (() => Promise<SeenCommits>) | undefined {
  const client = ambientClient();
  if (client === undefined) return undefined;
  return async () => {
    // Attributed, as a repository's statements are: a bare call would cost an app under row security
    // the check that lets its open reads go unframed (`row-secure-client.ts`).
    const row = await withStatementAttribution('commits', 'seen', () =>
      client.one<{ readonly snapshot: string }>(
        sql`select pg_current_snapshot()::text as snapshot`,
      ),
    );
    return seenIn(row?.snapshot ?? '');
  };
}

/** `xmin:xmax:running,…`: a commit is seen when it is below `xmax` and is not running any more. */
const SNAPSHOT = /^(\d+):(\d+):([\d,]*)$/;

/** Exported for its own test. A transaction id nobody can read is nothing to wait for. */
export function seenIn(snapshot: string): SeenCommits {
  const [, from, next, running = ''] = SNAPSHOT.exec(snapshot) ?? [];
  if (from === undefined || next === undefined) return () => true;
  const xmax = BigInt(next);
  const open = new Set(running.split(',').filter((id) => id !== ''));
  const seen = (txid: string): boolean => {
    if (!/^\d{1,20}$/.test(txid)) return true;
    const id = widened(BigInt(txid), xmax);
    return id < xmax && !open.has(String(id));
  };
  return Object.assign(seen, { from: BigInt(from), next: xmax });
}

const EPOCH = 2n ** 32n;

/** The stream carries 32 bits of an id that has 64: the one nearest to `xmax` is meant. */
function widened(txid: bigint, xmax: bigint): bigint {
  if (txid >= EPOCH) return txid;
  const near = xmax - (xmax % EPOCH) + txid;
  if (near - xmax > EPOCH / 2n) return near - EPOCH;
  return xmax - near > EPOCH / 2n ? near + EPOCH : near;
}

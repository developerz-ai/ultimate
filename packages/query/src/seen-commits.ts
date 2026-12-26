// Which commits a read begun now would hold. The change stream tells of a commit as soon as it is
// written; other sessions see it once its backend has left the transaction, which behind a synchronous
// standby is only after the standby answered. Whoever reads because of a change asks this first.

import { ambientClient, sql, withStatementAttribution } from '@ultimat3/db';

/** Whether a read begun now holds what transaction `txid` committed, as the change stream spells it. */
export interface SeenCommits {
  (txid: string): boolean;
  /** Whether every transaction numbered up to `txid` is over. */
  readonly over: (txid: string) => boolean;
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

/**
 * `xmin:xmax:running,…`: a commit is seen when it is below `xmax` and is not running any more. `xmax`
 * is one past the newest that is OVER, so one that runs may be numbered above it, and is not listed.
 */
const SNAPSHOT = /^(\d+):(\d+):([\d,]*)$/;

/** What a database that cannot say is taken to have said: then nothing is waited for. */
const EVERY_COMMIT: SeenCommits = Object.assign(() => true, { over: () => true });

/** Exported for its own test. A transaction id nobody can read is nothing to wait for. */
export function seenIn(snapshot: string): SeenCommits {
  const [, from, next, running = ''] = SNAPSHOT.exec(snapshot) ?? [];
  if (from === undefined || next === undefined) return EVERY_COMMIT;
  const xmax = BigInt(next);
  const open = new Set(running.split(',').filter((id) => id !== ''));
  const numbered = (txid: string, holds: (id: bigint) => boolean): boolean =>
    !/^\d{1,20}$/.test(txid) || holds(widened(BigInt(txid), xmax));
  const seen = (txid: string): boolean =>
    numbered(txid, (id) => id < xmax && !open.has(String(id)));
  const xmin = BigInt(from);
  return Object.assign(seen, { over: (txid: string) => numbered(txid, (id) => id < xmin) });
}

const EPOCH = 2n ** 32n;

/** The stream carries 32 bits of an id that has 64: the one nearest to `xmax` is meant. */
function widened(txid: bigint, xmax: bigint): bigint {
  if (txid >= EPOCH) return txid;
  const near = xmax - (xmax % EPOCH) + txid;
  if (near - xmax > EPOCH / 2n) return near - EPOCH;
  return xmax - near > EPOCH / 2n ? near + EPOCH : near;
}

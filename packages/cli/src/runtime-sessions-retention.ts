// Retention for expired `x_sessions` rows, as one `PurgeTarget` of the boot's sweep. The table ships an
// index on `absolute_expires_at` for a sweep nothing ran: production, 2026-12, held rows two months
// past their expiry, each with the `ip` and `user_agent` of a person who had signed in once.
//
// Here and not in `@ultimat3/auth`: a `PurgeTarget` is tier 3's type, and the table is applied by
// this package's boot whichever adapter the app signs in with — one that keeps its own leaves it empty.

import type { PgExecutor } from '@ultimat3/core';
import { finiteCount } from '@ultimat3/core';
import type { PurgeTarget } from '@ultimat3/jobs';

/**
 * How long a row outlives its own absolute expiry. The session is over at the expiry — nothing
 * extends that instant, and a request carrying it is refused with or without the row — so the week
 * is for the person asking "who was signed in", never for the session.
 */
export const SESSION_RETENTION_MS = 7 * 86_400_000;
/** Rows per DELETE, and DELETEs per pass: an hourly pass clears 50,000, a backlog drains over hours. */
const BATCH = 1_000;
const MAX_BATCHES = 50;

/**
 * The caller's clock (`$1`), never `now()`: `absolute_expires_at` was written from a process's. The
 * delete takes its batch as an ARRAY of ids, a primary-key probe each (`SQL_OUTBOX_RETENTION_BATCH`).
 */
export const SQL_SESSIONS_RETENTION_BATCH = `
with doomed as (
  select id from x_sessions
   where absolute_expires_at < to_timestamp(($1::bigint - $2::bigint) / 1000.0)
   order by absolute_expires_at
   limit $3
     for update skip locked
), gone as (
  delete from x_sessions where id = any(array(select id from doomed)) returning 1
)
select count(*)::int as removed from gone
`.trim();

export interface SessionsRetentionOptions {
  readonly executor: PgExecutor;
  /** Defaults to `SESSION_RETENTION_MS`. */
  readonly expiredRetentionMs?: number | undefined;
}

export function sessionsPurgeTarget(options: SessionsRetentionOptions): PurgeTarget {
  const window = finiteCount(
    'sessionsPurgeTarget',
    'expiredRetentionMs',
    options.expiredRetentionMs ?? SESSION_RETENTION_MS,
  );
  return {
    name: 'x_sessions',
    purgeExpired: async (nowMs: number): Promise<number> => {
      let removed = 0;
      for (let round = 0; round < MAX_BATCHES; round += 1) {
        const rows = await options.executor.query<{ readonly removed: number | string }>(
          SQL_SESSIONS_RETENTION_BATCH,
          [Math.trunc(nowMs), window, BATCH],
        );
        const count = Number(rows[0]?.removed ?? 0);
        removed += count;
        if (count < BATCH) break;
      }
      return removed;
    },
  };
}

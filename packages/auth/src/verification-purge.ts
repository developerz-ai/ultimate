// Single responsibility: the sweep of `x_verifications`, one batch at a time. A row holds the address
// of whoever asked for a link or was invited, an account behind it or not, and nothing deleted it.
// Structurally a `PurgeTarget` of `@ultimat3/jobs` (tier 3), which this package may not import.

import type { PgExecutor } from '@ultimat3/core';
import { finiteCount } from '@ultimat3/core';

const HOUR_MS = 3_600_000;
/**
 * How long a row outlives its expiry. The link is refused from the expiry on, with the row or
 * without it and in the same words (`verify.ts`), so the day is for servers whose clocks differ and
 * for whoever asks why a link did not open.
 */
export const VERIFICATION_RETENTION_MS = 24 * HOUR_MS;
/** Rows per DELETE, and DELETEs per pass: an hourly pass clears 50,000, a backlog drains over hours. */
const BATCH = 1_000;
const MAX_BATCHES = 50;

/**
 * `$1` the caller's clock, `$2` the retention, `$3` the batch. Never later than the database's own
 * clock: a server a week ahead would delete links that still open.
 *
 * NOT every old row is a spent link. `joined:…` is `member-invite-marks.ts`'s record that somebody
 * joined an org through an invite. It is written already expired and read years later: without it
 * `memberInvite.revoke` answers "was no member" and leaves them in. It goes once a revoke took it.
 * Told by its purpose too: an app's adapter may store the token's hash as a digest of its own.
 *
 * `skip locked` leaves a row somebody is issuing or redeeming to the next pass. No index, which
 * every link would pay for: a quiet pass reads the whole table once an hour, 0.1 s at 320,000 rows.
 * The limit is a table too large for one statement: 5 million marks (1 GB) on a small disk took
 * 7 s. A worker has 120 s for it, a deployment of web servers alone 10 s, and past that every pass
 * fails with `retention.sweep_failed` in the log. The answer there is an index on `(expires_at)`
 * WHERE the two `consumed_at` lines below: without them it holds every mark, and is not used.
 */
export const SQL_VERIFICATION_PURGE_BATCH = `
with doomed as (
  select id from x_verifications
   where expires_at < least(to_timestamp($1::bigint / 1000.0), statement_timestamp())
                      - $2::bigint * interval '1 millisecond'
     and (consumed_at is not null
          or (token_hash not like 'joined:%' and purpose not like '%:joined'))
   limit $3
     for update skip locked
), gone as (
  delete from x_verifications where id = any(array(select id from doomed)) returning 1
)
select count(*)::int as removed from gone
`.trim();

export interface VerificationsPurgeOptions {
  readonly executor: PgExecutor;
  /**
   * Kept this long past `expires_at`. Defaults to `VERIFICATION_RETENTION_MS`; under an hour counts
   * as an hour, so a revoke's mark is still there for an accept that was running when it was made.
   */
  readonly retentionMs?: number | undefined;
}

export interface VerificationsPurgeTarget {
  readonly name: 'x_verifications';
  /** Answers how many rows went. */
  purgeExpired(nowMs: number): Promise<number>;
}

export function verificationsPurgeTarget(
  options: VerificationsPurgeOptions,
): VerificationsPurgeTarget {
  const asked = finiteCount(
    'verificationsPurgeTarget',
    'retentionMs',
    options.retentionMs ?? VERIFICATION_RETENTION_MS,
  );
  return {
    name: 'x_verifications',
    async purgeExpired(nowMs) {
      const now = Math.trunc(nowMs);
      // At most back to 1970: "never" is written as a huge number, and Postgres has no such instant.
      const kept = Math.min(Math.max(asked, HOUR_MS), Math.max(now, HOUR_MS));
      let removed = 0;
      for (let round = 0; round < MAX_BATCHES; round += 1) {
        const rows = await options.executor.query<{ readonly removed: number | string }>(
          SQL_VERIFICATION_PURGE_BATCH,
          [now, kept, BATCH],
        );
        const count = Number(rows[0]?.removed ?? 0);
        removed += count;
        if (count < BATCH) break;
      }
      return removed;
    },
  };
}

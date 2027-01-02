// The shared replay guard: one Postgres table, so a TOTP code spent on one replica is spent on all
// of them. A claim is one `insert … on conflict do nothing`, because a read and a write are two
// round trips and two replicas fit between them; the primary key is what decides the race.
import type { PgExecutor } from '@ultimat3/core';
import { liveTxConnection, SQLSTATE, sqlState, withTransaction } from '@ultimat3/db';
import { TOTP_DRIFT_STEPS, TOTP_STEP_SECONDS, type TotpReplayGuard, totpStep } from './mfa';

/** `$1` subject, `$2` step, `$3` the caller's clock. A row back is the first use; none, a replay. */
export const SQL_TOTP_CLAIM = `
insert into x_totp_steps (subject, step, used_at)
values ($1, $2::bigint, $3::timestamptz)
on conflict (subject, step) do nothing
returning 1 as claimed
`;

/**
 * `$1` subject, `$2` and `$3` two steps, `$4` the caller's clock. The rows back are the steps spent before, and then
 * it writes neither; none, both are spent now. No `on conflict`: that would keep one of the two where somebody spends
 * the other meanwhile. Lowest first, so two of these never wait for each other.
 */
export const SQL_TOTP_CLAIM_BOTH = `
with spent as (
  select step from x_totp_steps where subject = $1::text and step in ($2::bigint, $3::bigint)
), claimed as (
  insert into x_totp_steps (subject, step, used_at)
  select $1::text, wanted.step, $4::timestamptz
    from unnest(array[$2::bigint, $3::bigint]) as wanted (step)
   where not exists (select 1 from spent)
   order by wanted.step
)
select step from spent
`;

/**
 * A minute past the drift window. `verifyTotp` reads its replica's own clock, so a replica running
 * behind the sweep's still offers a step the sweep's clock has written off; a row kept a little
 * longer costs nothing and a row taken early reopens a spent code.
 */
const SWEEP_SLACK_STEPS = 2;
const KEPT_STEPS = TOTP_DRIFT_STEPS + SWEEP_SLACK_STEPS;

/**
 * `$1` the lowest step the CALLER's clock still keeps. A row goes only when the database's clock has
 * written it off as well: a sweep from a replica minutes ahead reopened codes spent a moment ago.
 */
export const SQL_TOTP_PURGE = `
with dropped as (
  delete from x_totp_steps
   where step < least($1::bigint, floor(extract(epoch from statement_timestamp()) / ${TOTP_STEP_SECONDS})::bigint - ${KEPT_STEPS})
  returning 1
)
select count(*) as removed from dropped
`;

export interface PostgresTotpReplayGuardOptions {
  readonly executor: PgExecutor;
}

export interface PostgresTotpReplayGuard extends TotpReplayGuard {
  /**
   * Drop every step no replica can offer again, and answer how many rows went. The table takes one
   * row per second factor and does not bound itself; `@ultimat3/cli`'s hourly sweep calls this.
   */
  purgeExpired(nowMs: number): Promise<number>;
}

export function postgresTotpReplayGuard(
  options: PostgresTotpReplayGuardOptions,
): PostgresTotpReplayGuard {
  const exec = options.executor;
  return {
    // A rejection from the executor passes through on purpose: `completeMfa` reads it as no verdict.
    async claim(subject, step, at): Promise<boolean> {
      const rows = await exec.query(SQL_TOTP_CLAIM, [subject, step, at.toISOString()]);
      return rows.length > 0;
    },

    async claimBoth(subject, [one, other], at): Promise<readonly number[]> {
      const values = [subject, one, other, at.toISOString()];
      const question = async (): Promise<readonly number[]> =>
        (await exec.query<{ readonly step: number | string }>(SQL_TOTP_CLAIM_BOTH, values)).map(
          ({ step }) => Number(step),
        );
      // The refusal below aborts the transaction it is made in, which may be the caller's. On a savepoint it takes
      // back this statement and nothing of theirs, and the second question has somewhere to go.
      const ask = (): Promise<readonly number[]> =>
        liveTxConnection() === undefined ? question() : withTransaction(question);
      try {
        return await ask();
      } catch (error) {
        // One of them was spent while the statement ran, and it wrote neither. Asked again, it sees which.
        if (sqlState(error) !== SQLSTATE.uniqueViolation) throw error;
        return await ask();
      }
    },

    async purgeExpired(nowMs): Promise<number> {
      const floor = totpStep(new Date(nowMs)) - KEPT_STEPS;
      const rows = await exec.query<{ readonly removed: number | string }>(SQL_TOTP_PURGE, [floor]);
      return Number(rows[0]?.removed ?? 0);
    },
  };
}

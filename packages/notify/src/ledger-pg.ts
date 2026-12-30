// The shared delivery ledger: one Postgres table, `insert … on conflict` for the atomicity.
// Without it `replicas: 3` means a job replayed on another node sends a second copy of the same
// notification — the claim this replica took lives in its own heap and nowhere else.
//
// Statements are spelled out so an agent can run the exact one it saw in a log.

import type { PgExecutor } from '@ultimat3/core';
import { finiteCount, uuidV7 } from '@ultimat3/core';
import type { DeliveryClaim, DeliveryLedger, DeliveryRecord, DeliveryStatus } from './ledger';
import { DEFAULT_DELIVERY_RECLAIM_MS, isDeliveryStatus } from './ledger';
import { purgeInBatches } from './purge-batches';
import { isForeign, placeApart } from './tenant-key';

/**
 * Whose row it is: the org of the claim that holds it, and `null` once a pod of the release before has
 * claimed it since. That one moves `claim_id` and knows no org, so `tenant_id` alone still named the
 * org whose attempt had failed, and the delivery it then made was sent again by the next pod.
 */
const ownerOf = (row: string): string =>
  `(case when ${row}.tenant_claim_id = ${row}.claim_id then ${row}.tenant_id end)`;
const OWNER = ownerOf('x_notify_deliveries');

/**
 * Applied the way `SQL_JOBS_TABLE` and `SQL_IDEMPOTENCY_TABLE` are — by the boot, not by an app
 * migration. `create table if not exists` is a no-op against a database that already has it, so a
 * new column is added by `alter table … add column if not exists` and never by editing the
 * `create`.
 *
 * The unique key is an EXPRESSION index over `coalesce(recipient, '')` rather than a plain
 * four-column one. A bulk channel's claim covers the whole audience and so stores a NULL
 * recipient; NULLs are distinct in a unique index on every Postgres before 15, which would let
 * one bulk send be claimed an unbounded number of times. The stored value stays a true NULL —
 * only the index reads it as `''`.
 */
export const SQL_NOTIFY_DELIVERIES_TABLE = `
create table if not exists x_notify_deliveries (
  notifier   text        not null,
  key        text        not null,
  recipient  text,
  channel    text        not null,
  status     text        not null default 'sending',
  attempts   integer     not null default 1,
  at         timestamptz not null default now()
);

create unique index if not exists x_notify_deliveries_claim_idx
  on x_notify_deliveries (notifier, key, channel, coalesce(recipient, ''));

create index if not exists x_notify_deliveries_at_idx on x_notify_deliveries (at);

alter table x_notify_deliveries add column if not exists claim_id uuid;
alter table x_notify_deliveries add column if not exists tenant_id text;
alter table x_notify_deliveries add column if not exists tenant_claim_id uuid;
`;

const INSERT = `insert into x_notify_deliveries
  (notifier, key, recipient, channel, status, attempts, at, claim_id, tenant_id, tenant_claim_id)
select $1::text, $2::text, $3::text, $4::text, 'sending', 1, $5::timestamptz, $6::uuid, $8::text,
       $6::uuid`;
const TAKE_OVER = `on conflict (notifier, key, channel, coalesce(recipient, ''))
do update set attempts = x_notify_deliveries.attempts + 1, status = 'sending', at = excluded.at,
              claim_id = excluded.claim_id,
              tenant_id = coalesce(${OWNER}, excluded.tenant_id),
              tenant_claim_id = excluded.claim_id
where x_notify_deliveries.status <> 'sent'
  and (${OWNER} is null or excluded.tenant_id is null or ${OWNER} = excluded.tenant_id)
  and (x_notify_deliveries.status <> 'sending' or x_notify_deliveries.at < $7)
returning attempts`;

/**
 * The claim, atomic in one statement. The `do update` fires for a row that is not `sent` and not a
 * live claim, so a returned row always means this caller owns the delivery and must send. No row
 * back means it went out, or another attempt holds it: `SQL_NOTIFY_FIND` says which.
 *
 * `$7` is the job's clock minus the reclaim window, the rule `purgeExpired` states: `at` was written
 * by whichever process took the delivery, so `now()` here would measure two clocks' offset.
 *
 * `$8` is the run's org, and a row of ANOTHER org is no row of this claim: none is answered, and the
 * store claims again at a place of the org's own (`tenant-key.ts`). `$9` is that place's channel, its
 * key the empty one, and null where no org is: one kept apart before stays there, though the row that
 * sent it there has been swept since.
 */
export const SQL_NOTIFY_CLAIM = `
${INSERT}
where $9::text is null or not exists (
  select 1 from x_notify_deliveries apart
  where apart.notifier = $1::text and apart.key = '' and apart.channel = $9::text
    and coalesce(apart.recipient, '') = coalesce($3::text, '')
)
${TAKE_OVER}
`;

/**
 * The claim at the org's own place, `$2` and `$4`: only while another org has the plain one, `$9` and
 * `$10`, or where it was kept before. The lock keeps the sweep off the other org's row until this claim
 * is in, and so whoever finds the plain place free after finds this one too: without it, two attempts
 * of one org could hold a claim each, one in either place.
 */
export const SQL_NOTIFY_CLAIM_APART = `
with theirs as (
  select 1 from x_notify_deliveries
  where notifier = $1::text and key = $9::text and channel = $10::text
    and coalesce(recipient, '') = coalesce($3::text, '') and ${OWNER} <> $8::text
  for key share
)
${INSERT}
where exists (select 1 from theirs) or exists (
  select 1 from x_notify_deliveries kept
  where kept.notifier = $1::text and kept.key = $2::text and kept.channel = $4::text
    and coalesce(kept.recipient, '') = coalesce($3::text, '')
)
${TAKE_OVER}
`;

/**
 * `claim_id = $7 and status = 'sending'` is a FENCE, as on `SQL_IDEMPOTENCY_SETTLE`, and BOTH halves
 * for the same reason: the id alone lets an attempt overwrite its own settlement, the status alone
 * lets a straggler settle the row its reclaimer is sending. A row an older version left `sending`
 * has no id, so nothing but a fresh claim settles it. `returning key` makes the refusal observable.
 */
export const SQL_NOTIFY_SETTLE = `
update x_notify_deliveries set status = $5, at = $6
where notifier = $1 and key = $2 and channel = $4 and coalesce(recipient, '') = coalesce($3, '')
  and claim_id = $7::uuid and status = 'sending'
  and ($8::text is null or ${OWNER} is null or ${OWNER} = $8::text)
returning key
`;

export const SQL_NOTIFY_FIND = `
select notifier, key, recipient, channel, status, attempts, at, ${OWNER} as tenant_id
from x_notify_deliveries
where notifier = $1 and key = $2 and channel = $4 and coalesce(recipient, '') = coalesce($3, '')
`;

interface DeliveryRow {
  readonly notifier: string;
  readonly key: string;
  readonly recipient: string | null;
  readonly channel: string;
  readonly status: string;
  readonly attempts: number;
  readonly at: Date | string;
  /** `OWNER`: whose it is, where that is known. */
  readonly tenant_id?: string | null;
}

/** Positional in the order every statement above declares, so the four share one builder. */
const argsOf = (claim: DeliveryClaim): readonly unknown[] => [
  claim.notifier,
  claim.key,
  claim.recipient,
  claim.channel,
];

/**
 * Delete every claim older than the window, and answer how many. `at` is the claim's own
 * timestamp and `SQL_NOTIFY_SETTLE` moves it, so a row ages from its LAST attempt rather than its
 * first — a delivery still being retried is never swept out from under the retry.
 *
 * Unconditional on status, deliberately. A `sending` row past the window belonged to a process
 * that died and never came back; keeping it forever protects nothing, because a re-claim is
 * already allowed on it (see `DeliveryLedger.claim`).
 *
 * At most `$2` rows, by where they lie, for the table has no id. One claimed again meanwhile has moved
 * and is not there any more. `returning`, or a delete answers no rows through `PgExecutor` and the
 * sweep reports zero for ever.
 */
export const SQL_NOTIFY_DELIVERIES_PURGE = `
delete from x_notify_deliveries where at < $1 and ctid = any(array(
  select ctid from x_notify_deliveries where at < $1 order by at limit $2
))
returning 1
`;

export interface PostgresDeliveryLedgerOptions {
  readonly executor: PgExecutor;
  /**
   * How long a settled claim is kept. Defaults to `DEFAULT_DELIVERY_WINDOW_MS`.
   *
   * NEVER SHORTER THAN YOUR IDEMPOTENCY WINDOW, and this is the one dangerous direction: a job
   * replayed inside the idempotency window, against a delivery claim that has already been
   * purged, claims cleanly and sends the notification a second time. `postgresDeliveryLedger({
   * executor, windowMs: idempotency.windowMs })` makes that impossible by construction rather
   * than by two defaults that happen to agree.
   */
  readonly windowMs?: number | undefined;
  /** How long a `sending` row is held. Defaults to `DEFAULT_DELIVERY_RECLAIM_MS`; longer than your slowest send. */
  readonly reclaimAfterMs?: number | undefined;
}

/** 24 hours — the same default `postgresIdempotencyStore` carries, for the reason above. */
export const DEFAULT_DELIVERY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The Postgres ledger's own wider type. `purgeExpired` is HERE and not on `DeliveryLedger`
 * because a heap map bounded by process life has nothing to delete, and adding a method to the
 * seam every implementation must satisfy is a breaking change for an app that wrote its own.
 * Exactly the shape `PostgresIdempotencyStore` already has.
 */
export interface PostgresDeliveryLedger extends DeliveryLedger {
  readonly windowMs: number;
  purgeExpired(nowMs: number): Promise<number>;
}

export function postgresDeliveryLedger(
  options: PostgresDeliveryLedgerOptions,
): PostgresDeliveryLedger {
  const { executor } = options;
  const windowMs = finiteCount(
    'postgresDeliveryLedger',
    'windowMs',
    options.windowMs ?? DEFAULT_DELIVERY_WINDOW_MS,
    1,
  );
  const reclaimAfterMs = finiteCount(
    'postgresDeliveryLedger',
    'reclaimAfterMs',
    options.reclaimAfterMs ?? DEFAULT_DELIVERY_RECLAIM_MS,
    1,
  );
  const read = async (claim: DeliveryClaim): Promise<DeliveryRecord | undefined> => {
    const rows = await executor.query<DeliveryRow>(SQL_NOTIFY_FIND, argsOf(claim));
    const row = rows[0];
    return row === undefined ? undefined : toRecord(row);
  };
  /** The claim as it is kept when another org has its place. */
  const apartOf = (claim: DeliveryClaim): DeliveryClaim | undefined => {
    if (claim.tenant === undefined) return undefined;
    const at = placeApart(claim.tenant, { key: claim.key, name: claim.channel });
    return { ...claim, key: at.key, channel: at.name };
  };

  const find = async (claim: DeliveryClaim): Promise<DeliveryRecord | undefined> => {
    const apart = apartOf(claim);
    const kept = apart === undefined ? undefined : await read(apart);
    if (kept !== undefined) return { ...kept, key: claim.key, channel: claim.channel };
    const own = await read(claim);
    return own === undefined || isForeign(own, claim) ? undefined : own;
  };

  /** One claim at `place`, and the id it is held under if it was taken. */
  const claimAt = async (
    sql: string,
    place: DeliveryClaim,
    at: Date,
    beside: readonly unknown[],
  ): Promise<string | undefined> => {
    const claimId = uuidV7();
    const reclaimBefore = new Date(at.getTime() - reclaimAfterMs);
    const own = [...argsOf(place), at, claimId, reclaimBefore, place.tenant ?? null];
    const rows = await executor.query<{ attempts: number }>(sql, [...own, ...beside]);
    return rows.length > 0 ? claimId : undefined;
  };
  return {
    windowMs,
    async purgeExpired(nowMs) {
      // The JOB's clock, not the server's, and the same rule `x_rate_limit`'s target states: `at`
      // is written by whichever process took the delivery, so a cutoff computed from `now()` in
      // Postgres measures the offset between two clocks instead of the age of the row.
      const before = new Date(finiteCount('purgeExpired', 'nowMs', nowMs, 0) - windowMs);
      return purgeInBatches(
        async (limit) =>
          (await executor.query(SQL_NOTIFY_DELIVERIES_PURGE, [before, limit])).length,
      );
    },
    async claim(claim, at) {
      const apart = apartOf(claim);
      // Several statements, and safe as that: `sent` never moves, and any other answer only retries.
      // The second look is for a row a sweep took between two statements of the first.
      for (let look = 0; look < 2; look += 1) {
        const claimId = await claimAt(SQL_NOTIFY_CLAIM, claim, at, [apart?.channel ?? null]);
        if (claimId !== undefined) return { outcome: 'owned', claimId };
        let found = await read(claim);
        // Another org's delivery has the place, or had it when this one was put apart: a pod of the
        // release before may have claimed that row since, and then it names no org at all.
        if (
          apart !== undefined &&
          (found === undefined || isForeign(found, claim) || (await read(apart)) !== undefined)
        ) {
          const plain = [claim.key, claim.channel];
          const ownId = await claimAt(SQL_NOTIFY_CLAIM_APART, apart, at, plain);
          if (ownId !== undefined) return { outcome: 'owned', claimId: ownId };
          found = await read(apart);
        }
        if (found?.status === 'sent') return { outcome: 'sent' };
        if (found !== undefined) {
          const left = found.at.getTime() + reclaimAfterMs - at.getTime();
          return { outcome: 'held', retryAfterMs: Math.max(0, left) };
        }
      }
      return { outcome: 'held', retryAfterMs: reclaimAfterMs };
    },
    async settle(claim, status, at, claimId) {
      const settleAt = async (place: DeliveryClaim): Promise<boolean> => {
        const rows = await executor.query<{ key: string }>(SQL_NOTIFY_SETTLE, [
          ...argsOf(place),
          status,
          at,
          claimId,
          claim.tenant ?? null,
        ]);
        return rows.length > 0;
      };
      // The claim id names one row, wherever that is: at most one of the two lands.
      if (await settleAt(claim)) return true;
      const apart = apartOf(claim);
      return apart !== undefined && settleAt(apart);
    },
    find,
  };
}

/**
 * A status column this package did not write — a hand-edited row, or a column an older version
 * wrote — reads as `failed` rather than being cast through. Casting would let an unknown string
 * flow out as a `DeliveryStatus` the type says it cannot be; `failed` is the safe reading, because
 * only `sent` suppresses a resend and nothing else may be allowed to imply it.
 */
const toRecord = (row: DeliveryRow): DeliveryRecord => ({
  notifier: row.notifier,
  key: row.key,
  recipient: row.recipient,
  channel: row.channel,
  status: (isDeliveryStatus(row.status) ? row.status : 'failed') satisfies DeliveryStatus,
  attempts: row.attempts,
  at: row.at instanceof Date ? row.at : new Date(row.at),
  ...(typeof row.tenant_id === 'string' ? { tenant: row.tenant_id } : {}),
});
